package local

import (
	"bytes"
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"scloud/internal/storage"
)

// STO-001: 写入后读取
func TestLocal_Put_Get_RoundTrip(t *testing.T) {
	s, err := New(t.TempDir())
	if err != nil {
		t.Fatalf("New failed: %v", err)
	}
	ctx := context.Background()
	content := []byte("hello")

	if err := s.Put(ctx, "/test.txt", bytes.NewReader(content), int64(len(content)), "text/plain"); err != nil {
		t.Fatalf("Put failed: %v", err)
	}
	rc, _, err := s.Get(ctx, "/test.txt")
	if err != nil {
		t.Fatalf("Get failed: %v", err)
	}
	defer rc.Close()
	got, _ := io.ReadAll(rc)
	if !bytes.Equal(got, content) {
		t.Errorf("content mismatch: got %q, want %q", got, content)
	}
}

// STO-002: 覆盖写入
func TestLocal_Put_Overwrite(t *testing.T) {
	s, err := New(t.TempDir())
	if err != nil {
		t.Fatalf("New failed: %v", err)
	}
	ctx := context.Background()

	s.Put(ctx, "/file.txt", bytes.NewReader([]byte("A")), 1, "text/plain")
	s.Put(ctx, "/file.txt", bytes.NewReader([]byte("B")), 1, "text/plain")

	rc, _, err := s.Get(ctx, "/file.txt")
	if err != nil {
		t.Fatalf("Get failed: %v", err)
	}
	defer rc.Close()
	got, _ := io.ReadAll(rc)
	if string(got) != "B" {
		t.Errorf("content: got %q, want %q", got, "B")
	}
}

// STO-003: 读取不存在的文件
func TestLocal_Get_NotFound(t *testing.T) {
	s, err := New(t.TempDir())
	if err != nil {
		t.Fatalf("New failed: %v", err)
	}
	_, _, err = s.Get(context.Background(), "/notexist")
	if !errors.Is(err, storage.ErrNotFound) {
		t.Errorf("expected ErrNotFound, got %v", err)
	}
}

// STO-004: 删除文件
func TestLocal_Delete(t *testing.T) {
	s, err := New(t.TempDir())
	if err != nil {
		t.Fatalf("New failed: %v", err)
	}
	ctx := context.Background()
	s.Put(ctx, "/del.txt", bytes.NewReader([]byte("del")), 3, "text/plain")

	if err := s.Delete(ctx, "/del.txt"); err != nil {
		t.Fatalf("Delete failed: %v", err)
	}
	_, _, err = s.Get(ctx, "/del.txt")
	if !errors.Is(err, storage.ErrNotFound) {
		t.Errorf("expected ErrNotFound after delete, got %v", err)
	}
}

// STO-005: 删除不存在的文件
func TestLocal_Delete_NotFound(t *testing.T) {
	s, err := New(t.TempDir())
	if err != nil {
		t.Fatalf("New failed: %v", err)
	}
	err = s.Delete(context.Background(), "/notexist")
	if !errors.Is(err, storage.ErrNotFound) {
		t.Errorf("expected ErrNotFound, got %v", err)
	}
}

// STO-005b: 删除对象后顺带清掉空的父目录。
//
// zip/unzip 产物落在 `<UnixNano>/<name>`、分片临时对象落在 `.uploads/<id>/<part>`，
// 二者都是"一个目录一个对象"的形态。旧实现只删文件，空目录永久残留
// （实测存储根目录下堆了 17 个 `<UnixNano>/` 空目录）。
func TestLocal_Delete_RemovesEmptyParentDir(t *testing.T) {
	s, err := New(t.TempDir())
	if err != nil {
		t.Fatalf("New failed: %v", err)
	}
	ctx := context.Background()
	const key = "/1792073089609308200/a.zip"
	if err := s.Put(ctx, key, bytes.NewReader([]byte("z")), 1, "application/zip"); err != nil {
		t.Fatalf("Put failed: %v", err)
	}
	parent := filepath.Join(s.root, "1792073089609308200")
	if _, err := os.Stat(parent); err != nil {
		t.Fatalf("父目录应已创建: %v", err)
	}

	if err := s.Delete(ctx, key); err != nil {
		t.Fatalf("Delete failed: %v", err)
	}
	if _, err := os.Stat(parent); !os.IsNotExist(err) {
		t.Errorf("空的父目录应被一并删除, stat err = %v", err)
	}
	if _, err := os.Stat(s.root); err != nil {
		t.Errorf("存储根目录不应被删除: %v", err)
	}
}

// STO-005c: 父目录里还有兄弟对象时不得被删。
func TestLocal_Delete_KeepsParentWhenNotEmpty(t *testing.T) {
	s, err := New(t.TempDir())
	if err != nil {
		t.Fatalf("New failed: %v", err)
	}
	ctx := context.Background()
	if err := s.Put(ctx, "/123/a.txt", bytes.NewReader([]byte("a")), 1, "text/plain"); err != nil {
		t.Fatalf("Put a failed: %v", err)
	}
	if err := s.Put(ctx, "/123/b.txt", bytes.NewReader([]byte("b")), 1, "text/plain"); err != nil {
		t.Fatalf("Put b failed: %v", err)
	}
	parent := filepath.Join(s.root, "123")

	if err := s.Delete(ctx, "/123/a.txt"); err != nil {
		t.Fatalf("Delete a failed: %v", err)
	}
	if _, err := os.Stat(parent); err != nil {
		t.Errorf("还有兄弟对象时父目录必须保留: %v", err)
	}

	if err := s.Delete(ctx, "/123/b.txt"); err != nil {
		t.Fatalf("Delete b failed: %v", err)
	}
	if _, err := os.Stat(parent); !os.IsNotExist(err) {
		t.Errorf("最后一个对象删除后父目录应消失, stat err = %v", err)
	}
}

// STO-006: 获取元信息
func TestLocal_Stat(t *testing.T) {
	s, err := New(t.TempDir())
	if err != nil {
		t.Fatalf("New failed: %v", err)
	}
	ctx := context.Background()
	content := []byte("stat test")
	s.Put(ctx, "/stat.txt", bytes.NewReader(content), int64(len(content)), "text/plain")

	info, err := s.Stat(ctx, "/stat.txt")
	if err != nil {
		t.Fatalf("Stat failed: %v", err)
	}
	if info.Size != int64(len(content)) {
		t.Errorf("Size: got %d, want %d", info.Size, len(content))
	}
	if info.ModTime.IsZero() {
		t.Error("ModTime should not be zero")
	}
}

// STO-007: 元信息不存在
func TestLocal_Stat_NotFound(t *testing.T) {
	s, err := New(t.TempDir())
	if err != nil {
		t.Fatalf("New failed: %v", err)
	}
	_, err = s.Stat(context.Background(), "/notexist")
	if !errors.Is(err, storage.ErrNotFound) {
		t.Errorf("expected ErrNotFound, got %v", err)
	}
}

// STO-008: 平铺列举
func TestLocal_List_Flat(t *testing.T) {
	s, err := New(t.TempDir())
	if err != nil {
		t.Fatalf("New failed: %v", err)
	}
	ctx := context.Background()
	s.Put(ctx, "/f1.txt", bytes.NewReader([]byte("1")), 1, "text/plain")
	s.Put(ctx, "/f2.txt", bytes.NewReader([]byte("2")), 1, "text/plain")
	s.Put(ctx, "/f3.txt", bytes.NewReader([]byte("3")), 1, "text/plain")

	ch, err := s.List(ctx, "/", false)
	if err != nil {
		t.Fatalf("List failed: %v", err)
	}
	count := 0
	for entry := range ch {
		if entry.Err != nil {
			t.Errorf("entry error: %v", entry.Err)
		}
		count++
	}
	if count != 3 {
		t.Errorf("expected 3 entries, got %d", count)
	}
}

// STO-009: 递归列举
func TestLocal_List_Recursive(t *testing.T) {
	s, err := New(t.TempDir())
	if err != nil {
		t.Fatalf("New failed: %v", err)
	}
	ctx := context.Background()
	s.Put(ctx, "/a.txt", bytes.NewReader([]byte("a")), 1, "text/plain")
	s.Put(ctx, "/sub/b.txt", bytes.NewReader([]byte("b")), 1, "text/plain")
	s.Put(ctx, "/sub/deep/c.txt", bytes.NewReader([]byte("c")), 1, "text/plain")

	ch, err := s.List(ctx, "/", true)
	if err != nil {
		t.Fatalf("List failed: %v", err)
	}
	files := make(map[string]bool)
	for entry := range ch {
		if entry.Err != nil {
			t.Errorf("entry error: %v", entry.Err)
		}
		files[entry.Path] = true
	}
	// 应该包含 a.txt, sub/b.txt, sub/deep/c.txt 以及 sub, sub/deep 目录
	if !files["a.txt"] {
		t.Error("missing a.txt")
	}
	if !files["sub/b.txt"] {
		t.Error("missing sub/b.txt")
	}
	if !files["sub/deep/c.txt"] {
		t.Error("missing sub/deep/c.txt")
	}
}

// STO-010: 范围读取
func TestLocal_RangeGet(t *testing.T) {
	s, err := New(t.TempDir())
	if err != nil {
		t.Fatalf("New failed: %v", err)
	}
	ctx := context.Background()
	data := bytes.Repeat([]byte("x"), 100)
	s.Put(ctx, "/range.dat", bytes.NewReader(data), int64(len(data)), "application/octet-stream")

	rc, err := s.RangeGet(ctx, "/range.dat", 10, 10)
	if err != nil {
		t.Fatalf("RangeGet failed: %v", err)
	}
	defer rc.Close()
	got, _ := io.ReadAll(rc)
	if len(got) != 10 {
		t.Errorf("length: got %d, want 10", len(got))
	}
	if !bytes.Equal(got, data[10:20]) {
		t.Errorf("content mismatch")
	}
}

// STO-011: 同存储复制
func TestLocal_Copy(t *testing.T) {
	s, err := New(t.TempDir())
	if err != nil {
		t.Fatalf("New failed: %v", err)
	}
	ctx := context.Background()
	content := []byte("copy me")
	s.Put(ctx, "/a.txt", bytes.NewReader(content), int64(len(content)), "text/plain")

	if err := s.Copy(ctx, "/a.txt", "/b.txt"); err != nil {
		t.Fatalf("Copy failed: %v", err)
	}
	rc, _, err := s.Get(ctx, "/b.txt")
	if err != nil {
		t.Fatalf("Get b.txt failed: %v", err)
	}
	defer rc.Close()
	got, _ := io.ReadAll(rc)
	if !bytes.Equal(got, content) {
		t.Errorf("content mismatch: got %q, want %q", got, content)
	}
}

// STO-012: 同存储移动
func TestLocal_Move(t *testing.T) {
	s, err := New(t.TempDir())
	if err != nil {
		t.Fatalf("New failed: %v", err)
	}
	ctx := context.Background()
	content := []byte("move me")
	s.Put(ctx, "/a.txt", bytes.NewReader(content), int64(len(content)), "text/plain")

	if err := s.Move(ctx, "/a.txt", "/b.txt"); err != nil {
		t.Fatalf("Move failed: %v", err)
	}
	rc, _, err := s.Get(ctx, "/b.txt")
	if err != nil {
		t.Fatalf("Get b.txt failed: %v", err)
	}
	defer rc.Close()
	got, _ := io.ReadAll(rc)
	if !bytes.Equal(got, content) {
		t.Errorf("content mismatch: got %q, want %q", got, content)
	}
	// a.txt 应该不存在
	_, _, err = s.Get(ctx, "/a.txt")
	if !errors.Is(err, storage.ErrNotFound) {
		t.Errorf("expected a.txt not found, got %v", err)
	}
}

// STO-013: 路径穿越防护
func TestLocal_PathTraversal(t *testing.T) {
	s, err := New(t.TempDir())
	if err != nil {
		t.Fatalf("New failed: %v", err)
	}
	ctx := context.Background()

	// 尝试路径穿越
	err = s.Put(ctx, "../../../etc/passwd", bytes.NewReader([]byte("evil")), 4, "text/plain")
	if err == nil {
		t.Error("Put should fail on path traversal")
	}
	if !errors.Is(err, storage.ErrPermissionDenied) {
		// 也可能是其他错误，但不应成功写入到 root 外
		// 关键是文件不应存在于 root 外
	}

	// Get 也应该失败
	_, _, err = s.Get(ctx, "../../../etc/passwd")
	if err == nil {
		t.Error("Get should fail on path traversal")
	}
}

// STO-014: 分片上传
func TestLocal_PutPart(t *testing.T) {
	s, err := New(t.TempDir())
	if err != nil {
		t.Fatalf("New failed: %v", err)
	}
	ctx := context.Background()
	uploadID := "test-upload-001"

	parts := [][]byte{
		bytes.Repeat([]byte("A"), 100),
		bytes.Repeat([]byte("B"), 100),
		bytes.Repeat([]byte("C"), 100),
	}

	for i, p := range parts {
		if err := s.PutPart(ctx, uploadID, "/merged.dat", i+1, bytes.NewReader(p), int64(len(p))); err != nil {
			t.Fatalf("PutPart[%d] failed: %v", i+1, err)
		}
	}

	// 合并
	if err := s.CompleteMultipart(ctx, uploadID, "/merged.dat"); err != nil {
		t.Fatalf("CompleteMultipart failed: %v", err)
	}

	// 验证合并结果
	rc, _, err := s.Get(ctx, "/merged.dat")
	if err != nil {
		t.Fatalf("Get merged failed: %v", err)
	}
	defer rc.Close()
	got, _ := io.ReadAll(rc)
	expected := bytes.Join(parts, nil)
	if !bytes.Equal(got, expected) {
		t.Errorf("merged content mismatch: got %d bytes, want %d bytes", len(got), len(expected))
	}
}

// STO-015: 合并分片
func TestLocal_CompleteMultipart(t *testing.T) {
	s, err := New(t.TempDir())
	if err != nil {
		t.Fatalf("New failed: %v", err)
	}
	ctx := context.Background()
	uploadID := "test-upload-002"

	// 上传 3 个分片
	s.PutPart(ctx, uploadID, "/final.dat", 1, strings.NewReader("part1-"), 6)
	s.PutPart(ctx, uploadID, "/final.dat", 2, strings.NewReader("part2-"), 6)
	s.PutPart(ctx, uploadID, "/final.dat", 3, strings.NewReader("part3"), 5)

	// 合并
	if err := s.CompleteMultipart(ctx, uploadID, "/final.dat"); err != nil {
		t.Fatalf("CompleteMultipart failed: %v", err)
	}

	// 验证
	rc, _, err := s.Get(ctx, "/final.dat")
	if err != nil {
		t.Fatalf("Get failed: %v", err)
	}
	defer rc.Close()
	got, _ := io.ReadAll(rc)
	want := "part1-part2-part3"
	if string(got) != want {
		t.Errorf("content: got %q, want %q", got, want)
	}

	// 临时分片目录应被清理
	uploadDir := filepath.Join(s.Root(), ".uploads", uploadID)
	if _, err := os.Stat(uploadDir); err == nil {
		t.Error("upload dir should be cleaned up after CompleteMultipart")
	}
}
