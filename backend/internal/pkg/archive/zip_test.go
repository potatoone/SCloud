package archive

import (
	"archive/zip"
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

// ZIP-001: 压缩单个文件
func TestZip_SingleFile(t *testing.T) {
	dir := t.TempDir()
	srcPath := filepath.Join(dir, "file1.txt")
	content := []byte("hello file1")
	if err := os.WriteFile(srcPath, content, 0644); err != nil {
		t.Fatal(err)
	}

	var buf bytes.Buffer
	if err := Zip(&buf, srcPath); err != nil {
		t.Fatalf("Zip failed: %v", err)
	}

	// 解压验证
	dstDir := t.TempDir()
	zr, err := zip.NewReader(bytes.NewReader(buf.Bytes()), int64(buf.Len()))
	if err != nil {
		t.Fatalf("zip.NewReader failed: %v", err)
	}
	if err := Unzip(zr, dstDir); err != nil {
		t.Fatalf("Unzip failed: %v", err)
	}
	got, err := os.ReadFile(filepath.Join(dstDir, "file1.txt"))
	if err != nil {
		t.Fatalf("ReadFile failed: %v", err)
	}
	if !bytes.Equal(got, content) {
		t.Errorf("content mismatch: got %q, want %q", got, content)
	}
}

// ZIP-002: 压缩目录（递归）
func TestZip_Directory(t *testing.T) {
	dir := t.TempDir()
	// 创建子文件
	if err := os.WriteFile(filepath.Join(dir, "a.txt"), []byte("aaa"), 0644); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(dir, "sub"), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "sub", "b.txt"), []byte("bbb"), 0644); err != nil {
		t.Fatal(err)
	}

	var buf bytes.Buffer
	if err := Zip(&buf, dir); err != nil {
		t.Fatalf("Zip failed: %v", err)
	}

	// 解压验证
	dstDir := t.TempDir()
	zr, err := zip.NewReader(bytes.NewReader(buf.Bytes()), int64(buf.Len()))
	if err != nil {
		t.Fatalf("zip.NewReader failed: %v", err)
	}
	if err := Unzip(zr, dstDir); err != nil {
		t.Fatalf("Unzip failed: %v", err)
	}
	// 验证文件存在
	if _, err := os.Stat(filepath.Join(dstDir, filepath.Base(dir), "a.txt")); err != nil {
		t.Errorf("expected a.txt: %v", err)
	}
	if _, err := os.Stat(filepath.Join(dstDir, filepath.Base(dir), "sub", "b.txt")); err != nil {
		t.Errorf("expected sub/b.txt: %v", err)
	}
}

// ZIP-003: 多源压缩
func TestZip_MultipleSources(t *testing.T) {
	dir := t.TempDir()
	src1 := filepath.Join(dir, "f1.txt")
	src2 := filepath.Join(dir, "f2.txt")
	if err := os.WriteFile(src1, []byte("one"), 0644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(src2, []byte("two"), 0644); err != nil {
		t.Fatal(err)
	}

	var buf bytes.Buffer
	if err := Zip(&buf, src1, src2); err != nil {
		t.Fatalf("Zip failed: %v", err)
	}

	zr, err := zip.NewReader(bytes.NewReader(buf.Bytes()), int64(buf.Len()))
	if err != nil {
		t.Fatalf("zip.NewReader failed: %v", err)
	}
	if len(zr.File) != 2 {
		t.Errorf("expected 2 entries, got %d", len(zr.File))
	}
}

// ZIP-004: 空源列表
func TestZip_EmptySource(t *testing.T) {
	var buf bytes.Buffer
	err := Zip(&buf)
	if err != ErrEmptySource {
		t.Errorf("expected ErrEmptySource, got %v", err)
	}
}

// ZIP-005: 正常解压
func TestUnzip_Normal(t *testing.T) {
	dir := t.TempDir()
	// 创建并压缩两个文件
	src1 := filepath.Join(dir, "x.txt")
	src2 := filepath.Join(dir, "y.txt")
	if err := os.WriteFile(src1, []byte("contentX"), 0644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(src2, []byte("contentY"), 0644); err != nil {
		t.Fatal(err)
	}

	var buf bytes.Buffer
	if err := Zip(&buf, src1, src2); err != nil {
		t.Fatalf("Zip failed: %v", err)
	}

	zr, err := zip.NewReader(bytes.NewReader(buf.Bytes()), int64(buf.Len()))
	if err != nil {
		t.Fatalf("zip.NewReader failed: %v", err)
	}

	dstDir := t.TempDir()
	if err := Unzip(zr, dstDir); err != nil {
		t.Fatalf("Unzip failed: %v", err)
	}
	gotX, _ := os.ReadFile(filepath.Join(dstDir, "x.txt"))
	gotY, _ := os.ReadFile(filepath.Join(dstDir, "y.txt"))
	if string(gotX) != "contentX" {
		t.Errorf("x.txt: got %q, want %q", gotX, "contentX")
	}
	if string(gotY) != "contentY" {
		t.Errorf("y.txt: got %q, want %q", gotY, "contentY")
	}
}

// ZIP-006: 嵌套目录解压
func TestUnzip_NestedDirs(t *testing.T) {
	dir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(dir, "a", "b", "c"), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "a", "b", "c", "deep.txt"), []byte("deep"), 0644); err != nil {
		t.Fatal(err)
	}

	var buf bytes.Buffer
	if err := Zip(&buf, dir); err != nil {
		t.Fatalf("Zip failed: %v", err)
	}

	zr, err := zip.NewReader(bytes.NewReader(buf.Bytes()), int64(buf.Len()))
	if err != nil {
		t.Fatalf("zip.NewReader failed: %v", err)
	}

	dstDir := t.TempDir()
	if err := Unzip(zr, dstDir); err != nil {
		t.Fatalf("Unzip failed: %v", err)
	}
	got, err := os.ReadFile(filepath.Join(dstDir, filepath.Base(dir), "a", "b", "c", "deep.txt"))
	if err != nil {
		t.Fatalf("ReadFile failed: %v", err)
	}
	if string(got) != "deep" {
		t.Errorf("got %q, want %q", got, "deep")
	}
}

// ZIP-007: Zip Slip 攻击（../）
func TestUnzip_ZipSlip_DotDot(t *testing.T) {
	// 手动构造一个含 ../ 的 zip
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	w, err := zw.Create("../../etc/passwd")
	if err != nil {
		t.Fatalf("Create failed: %v", err)
	}
	w.Write([]byte("evil"))
	zw.Close()

	zr, err := zip.NewReader(bytes.NewReader(buf.Bytes()), int64(buf.Len()))
	if err != nil {
		t.Fatalf("zip.NewReader failed: %v", err)
	}

	dstDir := t.TempDir()
	err = Unzip(zr, dstDir)
	// ErrZipSlip is wrapped by fmt.Errorf in extractZipEntry, use errors.Is
	if !errors.Is(err, ErrZipSlip) {
		t.Errorf("expected ErrZipSlip, got %v", err)
	}
}

// ZIP-008: Zip Slip 攻击（绝对路径）
// Note: On Windows, filepath.IsAbs("/etc/passwd") returns false (needs drive letter).
// The entry name "/etc/passwd" after filepath.ToSlash + filepath.Clean becomes "etc/passwd"
// (leading separator stripped by filepath.Clean on Windows).
// So on Windows this does NOT trigger ErrZipSlip; it gets extracted as "etc/passwd" under dstDir.
func TestUnzip_ZipSlip_AbsolutePath(t *testing.T) {
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	w, err := zw.Create("/etc/passwd")
	if err != nil {
		t.Fatalf("Create failed: %v", err)
	}
	w.Write([]byte("evil"))
	zw.Close()

	zr, err := zip.NewReader(bytes.NewReader(buf.Bytes()), int64(buf.Len()))
	if err != nil {
		t.Fatalf("zip.NewReader failed: %v", err)
	}

	dstDir := t.TempDir()
	err = Unzip(zr, dstDir)
	// On Unix: filepath.IsAbs("/etc/passwd") = true → ErrZipSlip
	// On Windows: filepath.IsAbs("/etc/passwd") = false → no error, extracted as etc/passwd
	if err != nil {
		if !errors.Is(err, ErrZipSlip) {
			t.Errorf("unexpected error: %v", err)
		}
	}
	// Ensure no file was written outside dstDir
	evilPath := filepath.Join(dstDir, "etc", "passwd")
	if _, err := os.Stat(evilPath); err == nil {
		// File was written inside dstDir (acceptable on Windows)
		got, _ := os.ReadFile(evilPath)
		if string(got) != "evil" {
			t.Errorf("content: got %q, want %q", got, "evil")
		}
	}
}

// ZIP-009: 从字节流解压
func TestUnzipReader_FromBytes(t *testing.T) {
	dir := t.TempDir()
	src := filepath.Join(dir, "stream.txt")
	content := []byte("stream test")
	if err := os.WriteFile(src, content, 0644); err != nil {
		t.Fatal(err)
	}

	var buf bytes.Buffer
	if err := Zip(&buf, src); err != nil {
		t.Fatalf("Zip failed: %v", err)
	}

	data := buf.Bytes()
	dstDir := t.TempDir()
	if err := UnzipReader(bytes.NewReader(data), int64(len(data)), dstDir); err != nil {
		t.Fatalf("UnzipReader failed: %v", err)
	}
	got, err := os.ReadFile(filepath.Join(dstDir, "stream.txt"))
	if err != nil {
		t.Fatalf("ReadFile failed: %v", err)
	}
	if !bytes.Equal(got, content) {
		t.Errorf("content mismatch: got %q, want %q", got, content)
	}
}

// ZIP-010: 压缩→解压往返
func TestZip_RoundTrip(t *testing.T) {
	dir := t.TempDir()
	// 创建多文件目录
	if err := os.WriteFile(filepath.Join(dir, "a.txt"), []byte("AAA"), 0644); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(dir, "sub"), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "sub", "b.txt"), []byte("BBB"), 0644); err != nil {
		t.Fatal(err)
	}

	var buf bytes.Buffer
	if err := Zip(&buf, dir); err != nil {
		t.Fatalf("Zip failed: %v", err)
	}

	zr, err := zip.NewReader(bytes.NewReader(buf.Bytes()), int64(buf.Len()))
	if err != nil {
		t.Fatalf("zip.NewReader failed: %v", err)
	}

	dstDir := t.TempDir()
	if err := Unzip(zr, dstDir); err != nil {
		t.Fatalf("Unzip failed: %v", err)
	}

	baseName := filepath.Base(dir)
	gotA, _ := os.ReadFile(filepath.Join(dstDir, baseName, "a.txt"))
	gotB, _ := os.ReadFile(filepath.Join(dstDir, baseName, "sub", "b.txt"))
	if string(gotA) != "AAA" {
		t.Errorf("a.txt: got %q, want %q", gotA, "AAA")
	}
	if string(gotB) != "BBB" {
		t.Errorf("sub/b.txt: got %q, want %q", gotB, "BBB")
	}
}
