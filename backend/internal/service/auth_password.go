// Package service 的认证授权服务 —— 自助改密(校验旧口令 → 改密 → 登出其他会话)。

package service

import (
	"context"
	"errors"
	"fmt"
	"go.uber.org/zap"
	"gorm.io/gorm"
	"scloud/internal/cache"
	"scloud/internal/http/response"
	"scloud/internal/pkg/logger"
	"strconv"
)

// passwordChangeLockScope 自助修改密码的失败锁定 scope。
// 与 login/unlock/apppass 共用同一策略(5 次 / 15 分钟),按用户维度计数:
// 原密码校验是一个"持有有效会话即可尝试"的在线校验面,不计数就能被用来爆破旧密码。
const passwordChangeLockScope = "pwdchange"

// 自助改密的两个可判别错误。
//
// 为什么要独立哨兵而不是 *response.ApiError:
// 已登录端点上的"凭证错误"不能返回 1004/401 —— 前端 client 对 401 一律走
// "刷新 token → 重试 → 仍失败则跳登录页"的全局会话路径,用户只是输错原密码
// 却可能被踢到登录页。故按 /auth/unlock 的既有约定:
//   - 原密码错误 → 403 + ErrCodeInvalidCredentials(见 handler 映射);
//   - 失败锁定   → 429。
//
// 其余校验错误(强度不足 / 与原密码相同)仍走常规 ParamInvalid(400)。
var (
	// ErrOldPasswordWrong 原密码校验失败。
	ErrOldPasswordWrong = errors.New("auth: old password mismatch")
	// ErrPasswordChangeLocked 修改密码因失败次数过多被锁定。
	ErrPasswordChangeLocked = errors.New("auth: password change locked")
)

// ChangePassword 校验原密码后更新登录密码。
//
// 安全语义:
//   - 原密码错误计入失败锁定(scope=pwdchange,key=user:<id>);
//   - 新密码强度复用注册/重置同一策略,且不得与原密码相同;
//   - 成功后吊销**除当前会话外**的全部 refresh 会话(其他设备下线),
//     keepRefreshToken 为空时等价于全部吊销;
//   - 同时清空该用户的 WebDAV 应用密码校验缓存(缓存里是旧密码的校验结果);
//   - 不做 access token 黑名单:残存 access token 最长 access_ttl 后自然失效,
//     但账户状态守卫(accountGuard)与 refresh 会话已失效,session 无法续期。
//
// 错误约定:ErrPasswordChangeLocked / ErrOldPasswordWrong 需由 handler 映射为
// 429 / 403(见 user_profile_handler.ChangePassword),其余按 ApiError 直接返回。
func (s *AuthService) ChangePassword(ctx context.Context, userID int64, oldPassword, newPassword, keepRefreshToken, ip, ua string) error {
	lockKey := "user:" + strconv.FormatInt(userID, 10)
	if s.CheckAuthLocked(ctx, passwordChangeLockScope, lockKey) {
		s.recordLog(ctx, userID, "", "password_change", "", ip, ua, "blocked", "触发失败锁定限制")
		return ErrPasswordChangeLocked
	}

	user, err := s.userRepo.FindByID(ctx, userID)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return response.ErrUnauthorized
		}
		return fmt.Errorf("auth: change password find user failed: %w", err)
	}
	if err := s.checkAccountActive(user); err != nil {
		return err
	}

	// 原密码校验
	if err := comparePassword(user.Password, oldPassword); err != nil {
		s.RecordAuthFailure(ctx, passwordChangeLockScope, lockKey)
		s.recordLog(ctx, userID, user.Username, "password_change", "", ip, ua, "failed", "原密码错误")
		return ErrOldPasswordWrong
	}

	if !validatePasswordStrength(newPassword) {
		return response.NewApiError(response.ErrCodeParamInvalid, "密码强度不足,需至少 8 位且包含大写字母、小写字母和数字")
	}
	// 新密码与原密码相同:直接拒绝(等同未修改,但会让用户误以为已加固)
	if comparePassword(user.Password, newPassword) == nil {
		return response.NewApiError(response.ErrCodeParamInvalid, "新密码不能与原密码相同")
	}

	hashed, err := hashPassword(newPassword)
	if err != nil {
		return err
	}
	user.Password = hashed
	if err := s.userRepo.Update(ctx, user); err != nil {
		return fmt.Errorf("auth: change password update failed: %w", err)
	}

	// 密码已变更:清除失败计数、下线其他设备、失效旧密码的应用密码校验缓存、吊销全部媒体票据
	s.ClearAuthFailures(ctx, passwordChangeLockScope, lockKey)
	s.revokeOtherSessions(ctx, userID, keepRefreshToken)
	s.invalidateAppPasswordCache(ctx, userID)
	// 改密后吊销该用户全部媒体票据,避免旧票据被用于读取预览/媒体文件
	if err := s.RevokeAllUserMediaTickets(ctx, userID); err != nil {
		logger.Warn("auth: revoke media tickets failed on password change",
			zap.Int64("user_id", userID), zap.Error(err))
	}

	s.recordLog(ctx, userID, user.Username, "password_change", "", ip, ua, "success", "密码修改成功")
	logger.Info("auth: password changed", zap.Int64("user_id", userID))
	return nil
}

// revokeOtherSessions 吊销指定用户除 keepToken 之外的全部 refresh 会话(Redis + DB)。
//
// keepToken 为空表示"全部吊销"(与 revokeAllSessions 等价,但保留按会话粒度删除,
// 以便审计记录逐条清理)。sessionRepo 未注入时静默跳过。
func (s *AuthService) revokeOtherSessions(ctx context.Context, userID int64, keepToken string) {
	if s.sessionRepo == nil {
		return
	}
	// P0-2: 吊销该用户所有 access token(被保留的当前会话会在刷新后拿到新 token)
	_ = s.RevokeUserAccessTokens(ctx, userID)
	sessions, err := s.sessionRepo.FindByUserID(ctx, userID)
	if err != nil {
		logger.Warn("auth: list sessions for revoke-others failed",
			zap.Int64("user_id", userID), zap.Error(err))
	}
	for _, sess := range sessions {
		if sess.ID == keepToken {
			continue
		}
		if s.redis != nil {
			_, _ = s.redis.Del(ctx, cache.SessionKey(sess.ID))
		}
		if err := s.sessionRepo.Delete(ctx, sess.ID); err != nil {
			logger.Warn("auth: delete other session failed",
				zap.Int64("user_id", userID), zap.Error(err))
		}
	}
}

// ============================================================================
// 锁屏 PIN 设置
// ============================================================================
