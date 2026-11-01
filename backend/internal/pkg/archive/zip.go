// Package archive 提供 zip 压缩与解压能力。
// 解压时严格检查每个条目路径,防止 zip slip 攻击(通过 ../ 或绝对路径逃逸到目标目录外)。
package archive

import (
	"archive/zip"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
)

// 预定义错误。
var (
	// ErrZipSlip 解压时检测到 zip slip 攻击(条目路径逃逸出目标目录)。
	ErrZipSlip = errors.New("archive: zip slip detected, entry path escapes destination")
	// ErrEmptySource 压缩源路径列表为空。
	ErrEmptySource = errors.New("archive: source paths is empty")
)

// Zip 将多个文件/目录压缩为 zip 格式,写入 dst。
// srcPaths 中的路径如果是目录,会递归包含其下所有内容。
func Zip(dst io.Writer, srcPaths ...string) error {
	if len(srcPaths) == 0 {
		return ErrEmptySource
	}

	zw := zip.NewWriter(dst)
	defer zw.Close()

	for _, src := range srcPaths {
		if err := addToZip(zw, src, ""); err != nil {
			return fmt.Errorf("archive: zip %s: %w", src, err)
		}
	}

	return zw.Close()
}

// addToZip 将 src(文件或目录)添加到 zip writer 中。
// baseDir 用于记录相对路径前缀(递归时传递)。
func addToZip(zw *zip.Writer, src, baseDir string) error {
	info, err := os.Stat(src)
	if err != nil {
		return fmt.Errorf("stat %s: %w", src, err)
	}

	header, err := zip.FileInfoHeader(info)
	if err != nil {
		return fmt.Errorf("create header for %s: %w", src, err)
	}

	// 设置压缩方式
	header.Method = zip.Deflate

	// 计算在 zip 中的相对路径
	relPath := filepath.Join(baseDir, info.Name())
	if info.IsDir() {
		// 目录条目以 "/" 结尾
		header.Name = filepath.ToSlash(relPath) + "/"
		if _, err := zw.CreateHeader(header); err != nil {
			return fmt.Errorf("create dir entry %s: %w", header.Name, err)
		}
		// 递归添加子条目
		entries, err := os.ReadDir(src)
		if err != nil {
			return fmt.Errorf("readdir %s: %w", src, err)
		}
		for _, entry := range entries {
			childPath := filepath.Join(src, entry.Name())
			if err := addToZip(zw, childPath, relPath); err != nil {
				return err
			}
		}
		return nil
	}

	// 文件条目
	header.Name = filepath.ToSlash(relPath)
	zf, err := zw.CreateHeader(header)
	if err != nil {
		return fmt.Errorf("create file entry %s: %w", header.Name, err)
	}

	f, err := os.Open(src)
	if err != nil {
		return fmt.Errorf("open %s: %w", src, err)
	}
	defer f.Close()

	if _, err := io.Copy(zf, f); err != nil {
		return fmt.Errorf("write file content %s: %w", header.Name, err)
	}
	return nil
}

// Unzip 从 zip.Reader 解压到 dstDir。
// 解压前对每个条目进行路径安全检查,防止 zip slip 攻击。
// 可通过 zip.NewReader(r io.ReaderAt, size int64) 或 zip.OpenReader(path) 构造 src。
func Unzip(src *zip.Reader, dstDir string) error {
	dstDir = filepath.Clean(dstDir)

	for _, file := range src.File {
		if err := extractZipEntry(file, dstDir); err != nil {
			return fmt.Errorf("archive: unzip %s: %w", file.Name, err)
		}
	}
	return nil
}

// UnzipFile 从 zip 文件路径解压到 dstDir。
func UnzipFile(zipPath, dstDir string) error {
	r, err := zip.OpenReader(zipPath)
	if err != nil {
		return fmt.Errorf("archive: open zip %s: %w", zipPath, err)
	}
	defer r.Close()

	// zip.OpenReader 返回 *zip.ReadCloser,其嵌入 *zip.Reader
	return Unzip(&r.Reader, dstDir)
}

// UnzipReader 从 io.ReaderAt 解压到 dstDir。
// size 为数据总大小。
func UnzipReader(r io.ReaderAt, size int64, dstDir string) error {
	zr, err := zip.NewReader(r, size)
	if err != nil {
		return fmt.Errorf("archive: create zip reader: %w", err)
	}
	return Unzip(zr, dstDir)
}

// extractZipEntry 解压单个 zip 条目到 dstDir,包含 zip slip 防护。
func extractZipEntry(file *zip.File, dstDir string) error {
	// ---- 路径安全检查:防止 zip slip ----
	// 统一为正斜杠后清理
	name := filepath.ToSlash(file.Name)
	cleanName := filepath.Clean(name)

	// 拒绝绝对路径(以 "/" 或盘符开头)
	if filepath.IsAbs(cleanName) || strings.HasPrefix(cleanName, "/") {
		return ErrZipSlip
	}
	// 拒绝包含 ".." 的路径
	if strings.HasPrefix(cleanName, "..") {
		return ErrZipSlip
	}
	// 再次检查:拼接后是否仍在 dstDir 内
	target := filepath.Join(dstDir, cleanName)
	if !isWithinDir(dstDir, target) {
		return ErrZipSlip
	}

	if file.FileInfo().IsDir() {
		// 创建目录(含中间目录)
		if err := os.MkdirAll(target, 0o755); err != nil {
			return fmt.Errorf("mkdir %s: %w", target, err)
		}
		return nil
	}

	// 文件:先确保父目录存在
	if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
		return fmt.Errorf("mkdir parent of %s: %w", target, err)
	}

	rc, err := file.Open()
	if err != nil {
		return fmt.Errorf("open zip entry %s: %w", file.Name, err)
	}
	defer rc.Close()

	f, err := os.OpenFile(target, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o644)
	if err != nil {
		return fmt.Errorf("create file %s: %w", target, err)
	}
	defer f.Close()

	if _, err := io.Copy(f, rc); err != nil {
		return fmt.Errorf("write file %s: %w", target, err)
	}
	return nil
}

// isWithinDir 检查 target 路径是否在 dir 目录内(含等于 dir 本身)。
func isWithinDir(dir, target string) bool {
	dir = filepath.Clean(dir)
	target = filepath.Clean(target)

	if target == dir {
		return true
	}
	// 确保 dir 以分隔符结尾,避免 /app 被 /application 匹配
	if !strings.HasSuffix(dir, string(filepath.Separator)) {
		dir += string(filepath.Separator)
	}
	return strings.HasPrefix(target, dir)
}
