package service

import (
	"context"
	"testing"
	"time"

	"scloud/internal/models"
)

// PS-001 限域判定的边界:前缀相等、子路径放行;兄弟前缀、父路径、
// 经 .. 穿越后越界的路径一律拒绝。
func TestPathAllowed(t *testing.T) {
	base := context.Background()
	if !pathAllowed(base, "/home/u/anything") {
		t.Fatal("无前缀时应放行")
	}
	ctx := WithPathScope(base, "/home/u/allowed")
	if got := PathScopeFromContext(ctx); got != "/home/u/allowed" {
		t.Fatalf("PathScopeFromContext: got %q", got)
	}

	cases := []struct {
		path string
		want bool
	}{
		{"/home/u/allowed", true},
		{"/home/u/allowed/a.txt", true},
		{"/home/u/allowed/sub/b.txt", true},
		{"/home/u/allowed2/x", false},          // 前缀边界不能误放行
		{"/home/u", false},                     // 父路径不属于限域
		{"/home/u/allowed/../secret", false},  // Normalize 后越界
		{"/home/v/allowed", false},
		{"/", false},
	}
	for _, tc := range cases {
		if got := pathAllowed(ctx, tc.path); got != tc.want {
			t.Errorf("pathAllowed(%q): got %v, want %v", tc.path, got, tc.want)
		}
	}

	// 空前缀不注入 context value。
	if PathScopeFromContext(WithPathScope(base, "  ")) != "" {
		t.Error("空前缀不应注入限域")
	}
}

// PS-002 每请求回查:凭证必须存在、归属正确且未过期。
func TestResolveAppPasswordScope(t *testing.T) {
	ctx := context.Background()
	repo := newMockAppPassRepo()
	svc := newTestAuthService(testConfig(), newMockUserRepo(), newMockSessionRepo(), repo)

	future := time.Now().Add(time.Hour)
	past := time.Now().Add(-time.Hour)
	repo.passwords[1] = &models.AppPassword{
		ID: 1, UserID: 10, Name: "ok", Password: "h",
		PathPrefix: "/home/u/allowed", ExpiresAt: &future,
	}
	repo.passwords[2] = &models.AppPassword{
		ID: 2, UserID: 10, Name: "expired", Password: "h",
		PathPrefix: "/home/u", ExpiresAt: &past,
	}
	repo.passwords[3] = &models.AppPassword{
		ID: 3, UserID: 10, Name: "permanent", Password: "h",
		PathPrefix: "/home/u/other",
	}

	if got, ok := svc.ResolveAppPasswordScope(ctx, 1, 10); !ok || got != "/home/u/allowed" {
		t.Fatalf("有效凭证: got %q ok=%v", got, ok)
	}
	if got, ok := svc.ResolveAppPasswordScope(ctx, 3, 10); !ok || got != "/home/u/other" {
		t.Fatalf("无过期时间凭证: got %q ok=%v", got, ok)
	}
	for _, tc := range []struct {
		name      string
		apID, uid int64
	}{
		{"凭证不存在", 99, 10},
		{"归属不匹配", 1, 11},
		{"已过期", 2, 10},
		{"ID 非法", 0, 10},
	} {
		if _, ok := svc.ResolveAppPasswordScope(ctx, tc.apID, tc.uid); ok {
			t.Errorf("%s 应回查失败", tc.name)
		}
	}
}

// PS-003 创建时必须拒绝未规范化 / 根路径的前缀,避免判定口径分裂。
func TestCreateAppPasswordWith_ValidatesPathPrefix(t *testing.T) {
	ctx := context.Background()
	svc := newTestAuthService(testConfig(), newMockUserRepo(), newMockSessionRepo(), newMockAppPassRepo())

	for _, bad := range []string{
		"/home/u/allowed/", // 尾斜杠
		"/home/u/../v",     // 含 ..
		"/home/u/./v",      // 含 .
		"/",                // 根 = 不限域
		"home/u/v",         // 相对路径
	} {
		if _, err := svc.CreateAppPasswordWith(ctx, 1, "n", AppPasswordOptions{PathPrefix: bad}); err == nil {
			t.Errorf("pathPrefix %q 应被拒绝", bad)
		}
	}
	if _, err := svc.CreateAppPasswordWith(ctx, 1, "n",
		AppPasswordOptions{PathPrefix: "/home/u/allowed"}); err != nil {
		t.Fatalf("规范化绝对路径应通过: %v", err)
	}
}
