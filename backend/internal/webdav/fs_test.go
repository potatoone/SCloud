package webdav

import (
	"context"
	"errors"
	"testing"
	"time"

	"golang.org/x/net/webdav"

	"scloud/internal/models"
)

// TestUserFileSystemFullPath 验证 WebDAV 相对路径到全局虚拟路径的映射:
// /dav/<username> 前缀被 strip 后,剩余路径应映射到 /home/<username>/ 之下,
// 且任何 ../ 穿越都在映射后仍落在该用户空间内。
func TestUserFileSystemFullPath(t *testing.T) {
	fs := &userFileSystem{home: "/home/alice"}
	cases := []struct {
		in   string
		want string
	}{
		{"/", "/home/alice"},
		{"/docs/report.pdf", "/home/alice/docs/report.pdf"},
		{"/docs/../etc/passwd", "/home/alice/etc/passwd"},
		{"../../root", "/home/alice/root"},
	}
	for _, c := range cases {
		if got := fs.fullPath(c.in); got != c.want {
			t.Errorf("fullPath(%q) = %q, want %q", c.in, got, c.want)
		}
	}
}

// TestUserFileSystemFullPath_NoUser 验证 username 为空时不做前缀映射(退化为根语义)。
func TestUserFileSystemFullPath_NoUser(t *testing.T) {
	fs := newUserFileSystem(nil, "")
	if fs.home != "/" {
		t.Fatalf("home = %q, want /", fs.home)
	}
	if got := fs.fullPath("/a/b"); got != "/a/b" {
		t.Errorf("fullPath(/a/b) = %q, want /a/b", got)
	}
}

// TestNewUserFileSystem_Home 验证按用户名构造个人空间根。
func TestNewUserFileSystem_Home(t *testing.T) {
	fs := newUserFileSystem(nil, "bob")
	if fs.home != "/home/bob" {
		t.Errorf("home = %q, want /home/bob", fs.home)
	}
}

// ============================================================================
// nodeFileInfo ETag
// ============================================================================

// 文件带 sha256 时返回强 ETag `"<sha256>"`。
func TestNodeFileInfo_ETag_Strong(t *testing.T) {
	const sha = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
	fi := &nodeFileInfo{node: &models.Node{SHA256: strPtr(sha)}}

	etag, err := fi.ETag(context.Background())
	if err != nil {
		t.Fatalf("ETag error: %v", err)
	}
	want := `"` + sha + `"`
	if etag != want {
		t.Errorf("ETag = %q, want %q", etag, want)
	}
	if len(etag) < 2 || etag[0] != '"' {
		t.Errorf("strong ETag must be quoted without W/ prefix, got %q", etag)
	}
}

// 无 sha256 的文件返回弱 ETag W/"<size>-<mtime>"。
func TestNodeFileInfo_ETag_Weak(t *testing.T) {
	fi := &nodeFileInfo{node: &models.Node{
		SizeBytes: 1234,
		UpdatedAt: time.Unix(1700000000, 0),
	}}
	etag, err := fi.ETag(context.Background())
	if err != nil {
		t.Fatalf("ETag error: %v", err)
	}
	if len(etag) < 3 || etag[:3] != `W/"` {
		t.Errorf("expected weak ETag, got %q", etag)
	}
}

// 目录不参与 getetag,返回 ErrNotImplemented 回退默认实现。
func TestNodeFileInfo_ETag_DirNotImplemented(t *testing.T) {
	fi := &nodeFileInfo{node: &models.Node{IsDir: true}}
	_, err := fi.ETag(context.Background())
	if !errors.Is(err, webdav.ErrNotImplemented) {
		t.Errorf("dir ETag error = %v, want webdav.ErrNotImplemented", err)
	}
}

func strPtr(s string) *string { return &s }
