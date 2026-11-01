// Package local 提供基于本地磁盘的 Storage 驱动实现。
// 分片上传使用临时目录 .uploads/<uploadID>/<part> 存储分片,
// CompleteMultipart 时按序拼接为目标文件。
package local

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"mime"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"syscall"
	"time"

	"scloud/internal/storage"
)

// ============================================================================
// LocalStorage — 本地磁盘 Storage 实现
// ============================================================================

// LocalStorage 基于本地文件系统的存储驱动。
// root 为存储根目录,所有路径均在 root 之下。
type LocalStorage struct {
	root string
	// mu 保护 finished 的并发访问。
	mu sync.Mutex
	// finished 记录已 complete/abort 的 uploadID,用于拒绝迟到的 PutPart,
	// 避免 Complete 清理临时目录后迟到的分片重新创建 .uploads/<uploadID> 目录,
	// 产生永久孤儿子目录(原先 uploads 只写不读,属死代码,已删除)。
	// 进程内记录;进程重启后由服务层 Redis 会话缺失(userID/会话已清)兜底拒绝。
	finished map[string]time.Time
}

// finishedUploadTTL 完成标记的保留时长,超时后清理,避免 finished 无界增长。
const finishedUploadTTL = time.Hour

// markUploadFinished 记录 uploadID 已结束(complete/abort)。
func (s *LocalStorage) markUploadFinished(uploadID string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.finished == nil {
		s.finished = make(map[string]time.Time)
	}
	now := time.Now()
	s.finished[uploadID] = now
	if len(s.finished) > 4096 {
		for id, t := range s.finished {
			if now.Sub(t) > finishedUploadTTL {
				delete(s.finished, id)
			}
		}
	}
}

// isUploadFinished 判断 uploadID 是否已结束(过期条目顺带清理)。
func (s *LocalStorage) isUploadFinished(uploadID string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	t, ok := s.finished[uploadID]
	if !ok {
		return false
	}
	if time.Since(t) > finishedUploadTTL {
		delete(s.finished, uploadID)
		return false
	}
	return true
}

// init 注册 local 驱动工厂到 storage 包的全局注册表。
// 调用方需通过 blank import "scloud/internal/storage/local" 触发注册。
func init() {
	storage.RegisterDriver(storage.DriverLocal, func(ctx context.Context, cfg map[string]any) (storage.Storage, error) {
		root := storage.GetString(cfg, "path")
		if root == "" {
			root = storage.GetString(cfg, "root")
		}
		if root == "" {
			return nil, errors.New("local: path is required")
		}
		return New(root)
	})
}

// New 创建一个本地磁盘存储实例,root 为存储根目录(自动创建)。
func New(root string) (*LocalStorage, error) {
	if root == "" {
		return nil, errors.New("local: root path is required")
	}
	// 转为绝对路径并清理。
	abs, err := filepath.Abs(root)
	if err != nil {
		return nil, fmt.Errorf("local: resolve root path: %w", err)
	}
	// 拒绝把存储根指向文件系统根/系统目录:应用会在 root 下创建
	// blobs/.uploads/.thumbnails 并执行路径前缀级别的删除。
	if err := storage.CheckLocalRoot(abs); err != nil {
		return nil, err
	}
	if err := os.MkdirAll(abs, 0o755); err != nil {
		return nil, fmt.Errorf("local: create root dir: %w", err)
	}
	return &LocalStorage{root: abs, finished: make(map[string]time.Time)}, nil
}

// Root 返回存储根目录。
func (s *LocalStorage) Root() string {
	return s.root
}

// ============================================================================
// 路径处理
// ============================================================================

// resolve 将存储相对路径 p 解析为文件系统绝对路径,并确保不越出 root。
func (s *LocalStorage) resolve(p string) (string, error) {
	if p == "" || p == "/" {
		return s.root, nil
	}
	// 清理路径,去除 ../ 等非法片段。
	cleaned := filepath.Clean(filepath.FromSlash(p))
	abs := filepath.Join(s.root, cleaned)
	// 防止路径穿越。
	rel, err := filepath.Rel(s.root, abs)
	if err != nil || strings.HasPrefix(rel, "..") {
		return "", storage.ErrPermissionDenied
	}
	return abs, nil
}

// uploadsDir 返回分片上传临时目录路径。
func (s *LocalStorage) uploadsDir() string {
	return filepath.Join(s.root, ".uploads")
}

// uploadDir 返回指定 uploadID 的临时目录路径。
func (s *LocalStorage) uploadDir(uploadID string) string {
	return filepath.Join(s.uploadsDir(), uploadID)
}

// partPath 返回指定分片的临时文件路径。
func (s *LocalStorage) partPath(uploadID string, part int) string {
	return filepath.Join(s.uploadDir(uploadID), fmt.Sprintf("%010d", part))
}

// ============================================================================
// 读操作
// ============================================================================

// Get 读取整个对象,返回 ReadCloser 和元信息。
func (s *LocalStorage) Get(ctx context.Context, p string) (io.ReadCloser, *storage.ObjectInfo, error) {
	abs, err := s.resolve(p)
	if err != nil {
		return nil, nil, err
	}
	f, err := os.Open(abs)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil, storage.ErrNotFound
		}
		return nil, nil, fmt.Errorf("local: open %s: %w", p, err)
	}
	info, err := f.Stat()
	if err != nil {
		_ = f.Close()
		return nil, nil, fmt.Errorf("local: stat %s: %w", p, err)
	}
	if info.IsDir() {
		_ = f.Close()
		return nil, nil, storage.ErrInvalidPath
	}
	objInfo := &storage.ObjectInfo{
		Size:    info.Size(),
		ModTime: info.ModTime(),
		MIME:    detectMIME(p),
		ETag:    etag(info.Size(), info.ModTime()),
	}
	return f, objInfo, nil
}

// RangeGet 读取对象指定字节范围(off 为偏移,length 为长度,-1 表示到末尾)。
func (s *LocalStorage) RangeGet(ctx context.Context, p string, off, length int64) (io.ReadCloser, error) {
	abs, err := s.resolve(p)
	if err != nil {
		return nil, err
	}
	f, err := os.Open(abs)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, storage.ErrNotFound
		}
		return nil, fmt.Errorf("local: open %s: %w", p, err)
	}
	if off > 0 {
		if _, err := f.Seek(off, io.SeekStart); err != nil {
			_ = f.Close()
			return nil, fmt.Errorf("local: seek %s: %w", p, err)
		}
	}
	if length < 0 {
		// 读到末尾。
		return f, nil
	}
	return &limitedReadCloser{r: io.LimitReader(f, length), c: f}, nil
}

// limitedReadCloser 包装 LimitReader 和 Closer。
type limitedReadCloser struct {
	r io.Reader
	c io.Closer
}

func (l *limitedReadCloser) Read(p []byte) (int, error) { return l.r.Read(p) }
func (l *limitedReadCloser) Close() error               { return l.c.Close() }

// ============================================================================
// 写操作
// ============================================================================

// Put 上传单个对象(完整写入)。
// size 为 -1 时表示未知大小,先写临时文件再重命名。
func (s *LocalStorage) Put(ctx context.Context, p string, r io.Reader, size int64, mimeType string) error {
	abs, err := s.resolve(p)
	if err != nil {
		return err
	}
	// 确保父目录存在。
	parent := filepath.Dir(abs)
	if err := os.MkdirAll(parent, 0o755); err != nil {
		return fmt.Errorf("local: mkdir %s: %w", parent, err)
	}
	// 写入临时文件再 rename,保证原子性。
	tmp := abs + ".tmp." + randomSuffix()
	f, err := os.Create(tmp)
	if err != nil {
		return fmt.Errorf("local: create temp file: %w", err)
	}
	written, err := io.Copy(f, r)
	if err != nil {
		_ = f.Close()
		_ = os.Remove(tmp)
		return fmt.Errorf("local: write %s: %w", p, err)
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(tmp)
		return fmt.Errorf("local: close temp file: %w", err)
	}
	if size >= 0 && written != size {
		_ = os.Remove(tmp)
		return fmt.Errorf("local: size mismatch, expected %d, got %d", size, written)
	}
	if err := os.Rename(tmp, abs); err != nil {
		_ = os.Remove(tmp)
		return fmt.Errorf("local: rename to %s: %w", p, err)
	}
	return nil
}

// PutPart 上传分片(uploadID 标识一次分片上传会话,part 为分片序号)。
func (s *LocalStorage) PutPart(ctx context.Context, uploadID, p string, part int, r io.Reader, size int64) error {
	if !validUploadID(uploadID) {
		return storage.ErrInvalidPath
	}
	if part < 0 {
		return storage.ErrInvalidPath
	}
	// 迟到的分片:该上传已 complete/abort,拒绝并返回 ErrUploadNotFound,
	// 避免重新创建已清理的 .uploads/<uploadID> 目录产生孤儿。
	if s.isUploadFinished(uploadID) {
		return storage.ErrUploadNotFound
	}
	dir := s.uploadDir(uploadID)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return fmt.Errorf("local: mkdir upload dir: %w", err)
	}
	partFile := s.partPath(uploadID, part)
	// 分片覆盖保护:同一分片重复上传且大小一致时视为幂等成功,不覆盖重写。
	// 大小未知(size<0)时无法校验,按覆盖写入以保证内容正确。
	if size >= 0 {
		if info, err := os.Stat(partFile); err == nil && !info.IsDir() && info.Size() == size {
			return nil
		}
	}
	f, err := os.Create(partFile)
	if err != nil {
		return fmt.Errorf("local: create part file: %w", err)
	}
	written, err := io.Copy(f, r)
	if err != nil {
		_ = f.Close()
		_ = os.Remove(partFile)
		return fmt.Errorf("local: write part %d: %w", part, err)
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(partFile)
		return fmt.Errorf("local: close part file: %w", err)
	}
	if size >= 0 && written != size {
		_ = os.Remove(partFile)
		return fmt.Errorf("local: part size mismatch, expected %d, got %d", size, written)
	}
	return nil
}

// CompleteMultipart 合并分片,完成上传。
func (s *LocalStorage) CompleteMultipart(ctx context.Context, uploadID, p string) error {
	if !validUploadID(uploadID) {
		return storage.ErrInvalidPath
	}
	dir := s.uploadDir(uploadID)
	entries, err := os.ReadDir(dir)
	if err != nil {
		if os.IsNotExist(err) {
			return storage.ErrUploadNotFound
		}
		return fmt.Errorf("local: read upload dir: %w", err)
	}
	// 按分片序号排序。
	type partEntry struct {
		name string
		idx  int
	}
	parts := make([]partEntry, 0, len(entries))
	for _, e := range entries {
		if e.IsDir() {
			continue
		}
		var idx int
		if _, err := fmt.Sscanf(e.Name(), "%d", &idx); err != nil {
			continue
		}
		parts = append(parts, partEntry{name: e.Name(), idx: idx})
	}
	if len(parts) == 0 {
		return storage.ErrPartNotFound
	}
	sort.Slice(parts, func(i, j int) bool { return parts[i].idx < parts[j].idx })

	abs, err := s.resolve(p)
	if err != nil {
		return err
	}
	parent := filepath.Dir(abs)
	if err := os.MkdirAll(parent, 0o755); err != nil {
		return fmt.Errorf("local: mkdir parent: %w", err)
	}
	// 写入临时文件再 rename。
	tmp := abs + ".tmp." + randomSuffix()
	dst, err := os.Create(tmp)
	if err != nil {
		return fmt.Errorf("local: create dest temp file: %w", err)
	}
	defer func() {
		_ = dst.Close()
		_ = os.Remove(tmp)
	}()
	for _, pe := range parts {
		src, err := os.Open(filepath.Join(dir, pe.name))
		if err != nil {
			return fmt.Errorf("local: open part %d: %w", pe.idx, err)
		}
		if _, err := io.Copy(dst, src); err != nil {
			_ = src.Close()
			return fmt.Errorf("local: copy part %d: %w", pe.idx, err)
		}
		_ = src.Close()
	}
	if err := dst.Close(); err != nil {
		return fmt.Errorf("local: close dest file: %w", err)
	}
	if err := os.Rename(tmp, abs); err != nil {
		return fmt.Errorf("local: rename to %s: %w", p, err)
	}
	// 先标记上传已结束,再清理临时分片目录:迟到的 PutPart 会被拒绝,
	// 不会重建该目录。
	s.markUploadFinished(uploadID)
	_ = os.RemoveAll(dir)
	return nil
}

// AbortMultipart 取消分片上传,清理临时分片。
func (s *LocalStorage) AbortMultipart(ctx context.Context, uploadID, p string) error {
	if !validUploadID(uploadID) {
		return storage.ErrInvalidPath
	}
	// 标记已取消,拒绝后续迟到分片。
	s.markUploadFinished(uploadID)
	dir := s.uploadDir(uploadID)
	if err := os.RemoveAll(dir); err != nil {
		return fmt.Errorf("local: remove upload dir: %w", err)
	}
	return nil
}

// validUploadID 校验分片上传会话 ID 是否能安全用作文件系统路径段。
//
// 该 ID 由服务层生成(upload_service.newUploadID,形如 "u_<base36>"),但提交时
// 由客户端原样回传,属不可信输入;存储层不感知业务前缀,只做"路径段安全"校验:
//   - 非空、长度受限(≤64);
//   - 仅允许字母/数字/下划线/连字符 —— 自然排除路径分隔符、"."/".."、
//     空白与控制字符。
//
// 目的:阻止 "../"、绝对路径等值经 filepath.Join 逃出 .uploads/ 目录。
// 这是纵深防御,业务层另有 Redis 会话归属校验兜底;RemoveAll 一旦被绕过影响极大。
func validUploadID(uploadID string) bool {
	if uploadID == "" || len(uploadID) > 64 {
		return false
	}
	for _, r := range uploadID {
		switch {
		case r >= 'a' && r <= 'z',
			r >= 'A' && r <= 'Z',
			r >= '0' && r <= '9',
			r == '_', r == '-':
		default:
			return false
		}
	}
	return true
}

// ============================================================================
// 管理操作
// ============================================================================

// Delete 删除对象。
func (s *LocalStorage) Delete(ctx context.Context, p string) error {
	abs, err := s.resolve(p)
	if err != nil {
		return err
	}
	err = os.Remove(abs)
	if err != nil {
		if os.IsNotExist(err) {
			return storage.ErrNotFound
		}
		return fmt.Errorf("local: delete %s: %w", p, err)
	}
	// 顺手清理空的父目录。
	//
	// zip/unzip 产物与分片临时对象都是 `<前缀>/<文件名>` 形态(<UnixNano>/x.zip、
	// .uploads/<id>/<part>)，Delete 只删文件，父目录会永久留空 —— 实测存储根目录下
	// 每打一次包就多一个 `<UnixNano>/` 空目录，且没有任何清理方(Blob GC 只扫对象、
	// 不扫空目录)。
	//
	// os.Remove 在目录非空时返回错误，正好当作"还有兄弟对象"的判据，故忽略失败；
	// 也不能删到 root 本身(根下直接放对象时 dir == root)。
	if dir := filepath.Dir(abs); filepath.Clean(dir) != filepath.Clean(s.root) {
		_ = os.Remove(dir)
	}
	return nil
}

// Stat 获取对象元信息(不读内容)。
func (s *LocalStorage) Stat(ctx context.Context, p string) (*storage.ObjectInfo, error) {
	abs, err := s.resolve(p)
	if err != nil {
		return nil, err
	}
	info, err := os.Stat(abs)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, storage.ErrNotFound
		}
		return nil, fmt.Errorf("local: stat %s: %w", p, err)
	}
	if info.IsDir() {
		return nil, storage.ErrInvalidPath
	}
	return &storage.ObjectInfo{
		Size:    info.Size(),
		ModTime: info.ModTime(),
		MIME:    detectMIME(p),
		ETag:    etag(info.Size(), info.ModTime()),
	}, nil
}

// List 列举指定前缀下的对象,返回 ObjectEntry 通道。
// recursive=true 时递归列举。
func (s *LocalStorage) List(ctx context.Context, prefix string, recursive bool) (<-chan storage.ObjectEntry, error) {
	base, err := s.resolve(prefix)
	if err != nil {
		return nil, err
	}
	// 前缀目录必须存在(或为 root)。
	info, err := os.Stat(base)
	if err != nil {
		if os.IsNotExist(err) {
			// 空结果。
			ch := make(chan storage.ObjectEntry)
			close(ch)
			return ch, nil
		}
		return nil, fmt.Errorf("local: stat prefix %s: %w", prefix, err)
	}
	if !info.IsDir() {
		// 前缀指向单个文件,返回该文件。
		ch := make(chan storage.ObjectEntry, 1)
		ch <- storage.ObjectEntry{
			Path:    filepath.ToSlash(strings.TrimPrefix(base, s.root+string(filepath.Separator))),
			Size:    info.Size(),
			ModTime: info.ModTime(),
			IsDir:   false,
			ETag:    etag(info.Size(), info.ModTime()),
		}
		close(ch)
		return ch, nil
	}

	ch := make(chan storage.ObjectEntry, 64)
	go func() {
		defer close(ch)
		if recursive {
			s.walkRecursive(ctx, base, prefix, ch)
		} else {
			s.listDir(ctx, base, prefix, ch)
		}
	}()
	return ch, nil
}

// walkRecursive 递归遍历目录树。
func (s *LocalStorage) walkRecursive(ctx context.Context, base string, prefix string, ch chan<- storage.ObjectEntry) {
	err := filepath.WalkDir(base, func(path string, d os.DirEntry, err error) error {
		if err != nil {
			ch <- storage.ObjectEntry{Err: fmt.Errorf("local: walk %s: %w", path, err)}
			return nil
		}
		if path == base {
			return nil
		}
		rel, _ := filepath.Rel(s.root, path)
		entry := storage.ObjectEntry{
			Path:    filepath.ToSlash(rel),
			ModTime: timeFromDirEntry(d),
		}
		if d.IsDir() {
			entry.IsDir = true
		} else {
			info, err := d.Info()
			if err == nil {
				entry.Size = info.Size()
				entry.ETag = etag(info.Size(), info.ModTime())
			}
		}
		select {
		case ch <- entry:
		case <-ctx.Done():
			return ctx.Err()
		}
		return nil
	})
	if err != nil && !errors.Is(err, context.Canceled) {
		ch <- storage.ObjectEntry{Err: err}
	}
}

// listDir 列举单层目录。
func (s *LocalStorage) listDir(ctx context.Context, base string, prefix string, ch chan<- storage.ObjectEntry) {
	entries, err := os.ReadDir(base)
	if err != nil {
		ch <- storage.ObjectEntry{Err: fmt.Errorf("local: read dir %s: %w", base, err)}
		return
	}
	for _, e := range entries {
		rel, _ := filepath.Rel(s.root, filepath.Join(base, e.Name()))
		entry := storage.ObjectEntry{
			Path:    filepath.ToSlash(rel),
			ModTime: timeFromDirEntry(e),
			IsDir:   e.IsDir(),
		}
		if !e.IsDir() {
			info, err := e.Info()
			if err == nil {
				entry.Size = info.Size()
				entry.ETag = etag(info.Size(), info.ModTime())
			}
		}
		select {
		case ch <- entry:
		case <-ctx.Done():
			return
		}
	}
}

// Copy 同存储内复制对象。
func (s *LocalStorage) Copy(ctx context.Context, src, dst string) error {
	srcAbs, err := s.resolve(src)
	if err != nil {
		return err
	}
	dstAbs, err := s.resolve(dst)
	if err != nil {
		return err
	}
	// 确保目标父目录存在。
	if err := os.MkdirAll(filepath.Dir(dstAbs), 0o755); err != nil {
		return fmt.Errorf("local: mkdir dst parent: %w", err)
	}
	in, err := os.Open(srcAbs)
	if err != nil {
		if os.IsNotExist(err) {
			return storage.ErrNotFound
		}
		return fmt.Errorf("local: open src: %w", err)
	}
	defer in.Close()
	out, err := os.Create(dstAbs)
	if err != nil {
		return fmt.Errorf("local: create dst: %w", err)
	}
	defer out.Close()
	if _, err := io.Copy(out, in); err != nil {
		return fmt.Errorf("local: copy %s -> %s: %w", src, dst, err)
	}
	return nil
}

// Move 同存储内重命名/移动对象。
func (s *LocalStorage) Move(ctx context.Context, src, dst string) error {
	srcAbs, err := s.resolve(src)
	if err != nil {
		return err
	}
	dstAbs, err := s.resolve(dst)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(dstAbs), 0o755); err != nil {
		return fmt.Errorf("local: mkdir dst parent: %w", err)
	}
	if err := os.Rename(srcAbs, dstAbs); err != nil {
		if os.IsNotExist(err) {
			return storage.ErrNotFound
		}
		// 跨设备时回退到 copy + delete。
		if errors.Is(err, os.ErrInvalid) || isCrossDevice(err) {
			if err := s.Copy(ctx, src, dst); err != nil {
				return err
			}
			return os.Remove(srcAbs)
		}
		return fmt.Errorf("local: rename %s -> %s: %w", src, dst, err)
	}
	return nil
}

// ============================================================================
// 辅助函数
// ============================================================================

// etag 生成弱 ETag(RFC 9110 §8.8.3)。
// 取值由文件大小与修改时间派生,并非内容哈希,因此必须带 "W/" 前缀标识为
// 弱校验器;否则客户端/代理会把它当强校验器用于 If-Range 等场景,产生误判。
func etag(size int64, modTime time.Time) string {
	return fmt.Sprintf("W/\"%x-%x\"", size, modTime.UnixNano())
}

// detectMIME 根据文件扩展名推断 MIME 类型。
func detectMIME(path string) string {
	ext := filepath.Ext(path)
	if ext == "" {
		return "application/octet-stream"
	}
	if t := mime.TypeByExtension(ext); t != "" {
		return t
	}
	return "application/octet-stream"
}

// timeFromDirEntry 从 DirEntry 获取修改时间。
func timeFromDirEntry(d os.DirEntry) time.Time {
	info, err := d.Info()
	if err != nil {
		return time.Time{}
	}
	return info.ModTime()
}

// isCrossDevice 判断是否为跨设备/跨卷 rename 错误。
// Windows 下 os.Rename 跨卷返回 *os.LinkError,其 Err 为 syscall.Errno
// (ERROR_NOT_SAME_DEVICE,与 EXDEV 同值);不能依赖 err.Error() 文本匹配。
func isCrossDevice(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, syscall.EXDEV) {
		return true
	}
	var linkErr *os.LinkError
	if errors.As(err, &linkErr) {
		return errors.Is(linkErr.Err, syscall.EXDEV)
	}
	return false
}

// randomSuffix 生成随机临时文件后缀(避免并发冲突)。
func randomSuffix() string {
	b := make([]byte, 8)
	if _, err := rand.Read(b); err != nil {
		// 降级:使用时间戳(极端情况)
		return fmt.Sprintf("%x", time.Now().UnixNano())
	}
	return hex.EncodeToString(b)
}
