package service

import (
	"context"
	"testing"

	"scloud/internal/http/response"
	"scloud/internal/models"
)

// stubPermChecker 仅按路径白名单回答 PermissionChecker,用于分支测试。
type stubPermChecker struct {
	allowedPaths map[string]bool
}

func (s *stubPermChecker) Check(_ context.Context, _ int64, nodePath string, _ int) error {
	if s.allowedPaths[nodePath] {
		return nil
	}
	return response.ErrNoPermission
}

// CheckNodes 批量版本:逐个复用 Check 的白名单口径,保证与逐节点校验同语义。
func (s *stubPermChecker) CheckNodes(ctx context.Context, userID int64, nodes []*models.Node, perm int) error {
	for _, n := range nodes {
		if n == nil {
			continue
		}
		if err := s.Check(ctx, userID, n.Path, perm); err != nil {
			return err
		}
	}
	return nil
}

// UPLOAD-001: 秒传跨用户命中必须校验读权限,否则已知 sha256 即可白拿他人内容。
func TestCanInstantReuse(t *testing.T) {
	svc := &UploadService{perm: &stubPermChecker{allowedPaths: map[string]bool{
		"/shared/readable.bin": true,
	}}}
	ctx := context.Background()
	const userID = int64(7)

	// 命中自己的节点 → 允许
	if !svc.canInstantReuse(ctx, userID, &models.Node{ID: 1, OwnerID: userID, Path: "/home/me/a.bin"}) {
		t.Fatal("命中自己的节点应允许秒传复用")
	}

	// 命中他人节点,但本就有读权限(本来就能下载)→ 允许
	if !svc.canInstantReuse(ctx, userID, &models.Node{ID: 2, OwnerID: 99, Path: "/shared/readable.bin"}) {
		t.Fatal("对他人节点具备读权限时应允许秒传复用")
	}

	// 命中他人节点且无读权限 → 必须拒绝(回退普通上传)
	if svc.canInstantReuse(ctx, userID, &models.Node{ID: 3, OwnerID: 99, Path: "/secret/other.bin"}) {
		t.Fatal("对他人节点无读权限时必须拒绝秒传复用")
	}
}
