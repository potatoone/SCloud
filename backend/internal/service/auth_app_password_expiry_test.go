package service

import (
	"context"
	"errors"
	"testing"
	"time"

	"scloud/internal/http/response"
	"scloud/internal/models"
)

// APW-001: 过期时间早于 now 的创建请求必须被拒。
// 单一收敛点在 CreateAppPasswordWith,这样 CLI / 内部调用方也受同一约束。
func TestCreateAppPasswordWith_RejectsPastExpiresAt(t *testing.T) {
	svc := newTestAuthService(testConfig(), newMockUserRepo(), newMockSessionRepo(), newMockAppPassRepo())
	past := time.Now().Add(-time.Hour)

	_, err := svc.CreateAppPasswordWith(context.Background(), 1, "expired",
		AppPasswordOptions{ExpiresAt: &past})
	if err == nil {
		t.Fatal("过去时间的 expiresAt 应被拒绝")
	}
	var apiErr *response.ApiError
	if !errors.As(err, &apiErr) || apiErr.Code != response.ErrCodeParamInvalid {
		t.Fatalf("应返回 ApiError(4002),实际: %v", err)
	}
}

// APW-002: 历史遗留的已过期凭证,即使 bcrypt 匹配也必须拒绝。
// 这类数据可能由旧版本(允许创建过去时间)写入,或由 DB 直改产生。
func TestVerifyAppPassword_RejectsExpiredCredential(t *testing.T) {
	const plain = "AppPwPlain123"
	userRepo := newMockUserRepo()
	userRepo.users["appuser"] = &models.User{
		ID: 10, Username: "appuser", Password: hashPwd("Passw0rd123"), Status: 1,
	}
	appRepo := newMockAppPassRepo()
	past := time.Now().Add(-time.Hour)
	appRepo.passwords[1] = &models.AppPassword{
		ID: 1, UserID: 10, Name: "legacy", Password: hashPwd(plain),
		Scope: "all", ExpiresAt: &past,
	}

	svc := newTestAuthService(testConfig(), userRepo, newMockSessionRepo(), appRepo)
	if _, err := svc.VerifyAppPassword(context.Background(), "appuser", plain); !errors.Is(err, response.ErrInvalidCredentials) {
		t.Fatalf("已过期凭证应返回 ErrInvalidCredentials,实际: %v", err)
	}
}

// APW-003: 未过期凭证正常工作 —— 防止过期校验把正常路径一并堵死。
func TestVerifyAppPassword_AcceptsUnexpiredCredential(t *testing.T) {
	const plain = "AppPwPlain456"
	userRepo := newMockUserRepo()
	userRepo.users["appuser"] = &models.User{
		ID: 11, Username: "appuser", Password: hashPwd("Passw0rd123"), Status: 1,
	}
	appRepo := newMockAppPassRepo()
	future := time.Now().Add(time.Hour)
	appRepo.passwords[1] = &models.AppPassword{
		ID: 1, UserID: 11, Name: "valid", Password: hashPwd(plain),
		Scope: "all", ExpiresAt: &future,
	}

	svc := newTestAuthService(testConfig(), userRepo, newMockSessionRepo(), appRepo)
	uc, err := svc.VerifyAppPassword(context.Background(), "appuser", plain)
	if err != nil {
		t.Fatalf("未过期凭证应通过校验: %v", err)
	}
	if uc == nil || uc.UserID != 11 {
		t.Fatalf("UserContext 不正确: %+v", uc)
	}
}

// APW-004: appPasswordActive 边界 —— nil / 无过期 / 恰好过期 / 未过期。
func TestAppPasswordActive(t *testing.T) {
	now := time.Now()
	if appPasswordActive(nil, now) {
		t.Error("nil 凭证应判为无效")
	}
	if !appPasswordActive(&models.AppPassword{}, now) {
		t.Error("无 expires_at 应长期有效")
	}
	past := now.Add(-time.Second)
	future := now.Add(time.Second)
	if appPasswordActive(&models.AppPassword{ExpiresAt: &past}, now) {
		t.Error("已过期应判为无效")
	}
	if !appPasswordActive(&models.AppPassword{ExpiresAt: &future}, now) {
		t.Error("未过期应判为有效")
	}
}
