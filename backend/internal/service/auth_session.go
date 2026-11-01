// Package service 的认证授权服务 —— refresh 会话与轮转(防重放、防并发旧 refresh)。

package service

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"go.uber.org/zap"
	"gorm.io/gorm"
	"scloud/internal/cache"
	"scloud/internal/http/response"
	"scloud/internal/models"
	"scloud/internal/pkg/logger"
	"time"
)

// createSession 创建 refresh session:写 Redis + DB。
// 返回 refresh token 字符串。
func (s *AuthService) createSession(ctx context.Context, userID int64, ip, ua string) (string, error) {
	token, err := generateRandomToken(32)
	if err != nil {
		return "", err
	}

	now := time.Now()
	expiresAt := now.Add(s.cfg.Auth.RefreshTTL)

	// 写 Redis(主存,用于快速校验)
	data := &sessionData{UserID: userID, IP: ip, UA: ua}
	if err := s.redis.SetJSON(ctx, cache.SessionKey(token), data, s.cfg.Auth.RefreshTTL); err != nil {
		return "", fmt.Errorf("auth: write session to redis failed: %w", err)
	}

	// 写 DB(审计与多端管理)
	session := &models.Session{
		ID:        token,
		UserID:    userID,
		IP:        &ip,
		UA:        &ua,
		ExpiresAt: expiresAt,
	}
	if err := s.sessionRepo.Create(ctx, session); err != nil {
		// Redis 已写但 DB 失败,尝试回滚 Redis
		_, _ = s.redis.Del(ctx, cache.SessionKey(token))
		return "", fmt.Errorf("auth: create session in db failed: %w", err)
	}

	return token, nil
}

// verifySession 校验 refresh token 并返回会话数据。
func (s *AuthService) verifySession(ctx context.Context, token string) (*sessionData, error) {
	var data sessionData
	if err := s.redis.GetJSON(ctx, cache.SessionKey(token), &data); err != nil {
		if errors.Is(err, cache.ErrNil) {
			return nil, response.ErrUnauthorized
		}
		return nil, fmt.Errorf("auth: read session from redis failed: %w", err)
	}
	return &data, nil
}

// deleteSession 删除 refresh session:删 Redis + DB。
func (s *AuthService) deleteSession(ctx context.Context, token string) error {
	// 删 Redis
	if _, err := s.redis.Del(ctx, cache.SessionKey(token)); err != nil {
		logger.Warn("auth: delete session from redis failed", zap.Error(err))
	}
	// 删 DB
	if err := s.sessionRepo.Delete(ctx, token); err != nil {
		if !errors.Is(err, gorm.ErrRecordNotFound) {
			return fmt.Errorf("auth: delete session from db failed: %w", err)
		}
	}
	return nil
}

// ============================================================================
// 认证核心方法 — 登录 / 注册 / 刷新 / 退出 / 获取当前用户
// ============================================================================

// sessionRotationGrace 是 refresh token 轮转的宽限期。
//
// 多标签页共享同一个 httpOnly refresh_token cookie,并发刷新时后到的请求
// 会拿到刚被轮转掉的旧 token。宽限期内保留「旧 token → 新 token」映射,
// 让并发刷新幂等成功,而不是直接判定会话失效(否则前端会跳登录页,
// 并把在途的下载/预览请求一并取消)。
const sessionRotationGrace = 30 * time.Second

// maxRotationHops 是沿轮转别名链回溯的最大跳数,防止异常数据导致死循环。
const maxRotationHops = 4

// sessionReplayWindow refresh token 重放计数窗口。
// sessionReplayMaxCount 同一会话窗口内允许的最大重放次数,达到即吊销会话。
const (
	sessionReplayWindow   = 15 * time.Minute
	sessionReplayMaxCount = 3
)

// Refresh 刷新 access token。
//
// 流程:
//  1. 校验 refresh token 存在且未过期(Redis)。
//  2. 若旧 token 处于轮转宽限期内 → 复用轮转结果,本次不再轮转;
//     同时记录重放事件,同一会话重放达到阈值时吊销会话链。
//  3. 签发新 access token。
//  4. 轮转 refresh token(删旧建新,防重放),并记录轮转别名。
func (s *AuthService) Refresh(ctx context.Context, refreshToken, ip, ua string) (*LoginResult, error) {
	// 校验 session
	data, err := s.verifySession(ctx, refreshToken)
	if err != nil {
		// 旧 token 校验失败:可能是同源其它请求刚完成轮转 → 沿别名链复用其结果。
		reused, reusedToken, ok := s.resolveRotatedSession(ctx, refreshToken, ip, ua)
		if !ok {
			return nil, err
		}
		// 命中已轮转旧 token:记录重放并计数,达到阈值判定 token 泄露,吊销会话
		if s.checkReplayAndRevoke(ctx, reused.UserID, reusedToken, ip, ua) {
			return nil, response.ErrUnauthorized
		}
		user, uerr := s.loadSessionUser(ctx, reused.UserID)
		if uerr != nil {
			return nil, uerr
		}
		return s.issueAccessToken(user, reusedToken)
	}

	// 加载用户(检查状态)
	user, err := s.loadSessionUser(ctx, data.UserID)
	if err != nil {
		return nil, err
	}

	// 先创建新 session,再写别名,最后删旧 session。
	// 该顺序保证:旧 token 一旦失效,其轮转别名必然已经可读,
	// 并发刷新不会出现"旧 token 没了、别名也查不到"的窗口。
	newRefreshToken, err := s.createSession(ctx, user.ID, ip, ua)
	if err != nil {
		return nil, err
	}

	// 记录轮转别名:宽限期内旧 token 仍可换到新 token(并发刷新幂等)。
	if err := s.redis.Set(ctx, cache.RotatedSessionKey(refreshToken), newRefreshToken, sessionRotationGrace); err != nil {
		logger.Warn("auth: write session rotation alias failed", zap.Error(err))
	}

	// 删除旧 session(轮转)
	if err := s.deleteSession(ctx, refreshToken); err != nil {
		logger.Warn("auth: delete old session failed", zap.Error(err))
	}

	return s.issueAccessToken(user, newRefreshToken)
}

// resolveRotatedSession 沿轮转别名链查找 refresh token 对应的有效会话。
//
// 需要链式查找是因为并发刷新可能连续轮转多次(旧 token → A → B)。
// 返回对应会话数据与当前有效的 refresh token;false 表示无法复用。
func (s *AuthService) resolveRotatedSession(ctx context.Context, token, ip, ua string) (*sessionData, string, bool) {
	cur := token
	for hop := 0; hop < maxRotationHops; hop++ {
		next, err := s.redis.Get(ctx, cache.RotatedSessionKey(cur))
		if err != nil || next == "" {
			return nil, "", false
		}
		if data, verr := s.verifySession(ctx, next); verr == nil {
			// 设备指纹必须一致:轮转宽限期是为"同一客户端的并发刷新"设计的,
			// 若旧 token 在宽限期内被另一台设备(不同 IP 或 UA)用来换取新 token,
			// 高度疑似凭证泄露 —— 直接拒绝复用(该请求仍会走重放计数路径,
			// 达到阈值即吊销整个会话),不给攻击者续期成功的机会。
			if data.IP != ip || data.UA != ua {
				logger.Warn("auth: rotated session reused by different client, rejecting",
					zap.Int64("user_id", data.UserID),
					zap.Bool("ip_changed", data.IP != ip),
					zap.Bool("ua_changed", data.UA != ua))
				return nil, "", false
			}
			return data, next, true
		}
		// 该 token 也已被再次轮转 → 继续沿链向下找。
		cur = next
	}
	return nil, "", false
}

// checkReplayAndRevoke 记录 refresh token 重放事件并计数。
//
// 命中轮转宽限期的旧 token 通常无害(多标签页并发刷新),但重放同一旧 token
// 多次则高度疑似 token 泄露/重放攻击:同一会话在 sessionReplayWindow 内
// 重放达到 sessionReplayMaxCount 次时,吊销当前会话链。
//
// 轮转别名只有"旧→新"方向,无法从新 token 反向追溯完整链,因此吊销动作
// 删除当前有效 session(将迫使该会话所有持有者重新登录)并清理其轮转别名。
//
// 返回 true 表示已吊销会话,调用方应终止本次刷新。
// tokenFingerprint 返回 token 的短指纹(sha256 前 12 位 hex),用于日志脱敏:
// 审计日志可能被导出/备份,绝不能明文记录当前有效凭证。
func tokenFingerprint(token string) string {
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:])[:12]
}

func (s *AuthService) checkReplayAndRevoke(ctx context.Context, userID int64, currentToken, ip, ua string) bool {
	// 安全:日志只记 token 指纹(sha256 前 12 位),不落明文凭证 ——
	// sc_security_logs 可能被导出/备份,明文记录当前有效 token 等于把会话
	// 交给任何能看到审计日志的人。
	s.recordLog(ctx, userID, "", "refresh_replay", "", ip, ua, "failed",
		"已轮转的 refresh token 被重放(指纹: "+tokenFingerprint(currentToken)+")")
	if s.redis == nil {
		return false
	}
	key := cache.RateLimitKey("refresh-replay", currentToken)
	// 原子计数:重放窗口键必须自带 TTL,否则该 token 的重放计数永不重置。
	cnt, err := s.redis.IncrWithTTL(ctx, key, sessionReplayWindow)
	if err != nil {
		logger.Warn("auth: record refresh replay failed", zap.Error(err))
		return false
	}
	if cnt < sessionReplayMaxCount {
		return false
	}

	logger.Warn("auth: refresh token replay threshold reached, revoking session",
		zap.Int64("user_id", userID),
		zap.String("session_fingerprint", tokenFingerprint(currentToken)))
	s.recordLog(ctx, userID, "", "session_revoked", "", ip, ua, "failed",
		"refresh token 重放次数过多,吊销会话(指纹: "+tokenFingerprint(currentToken)+")")
	if err := s.deleteSession(ctx, currentToken); err != nil {
		logger.Warn("auth: revoke replayed session failed", zap.Error(err))
	}
	_, _ = s.redis.Del(ctx, cache.RotatedSessionKey(currentToken), key)
	return true
}

// loadSessionUser 加载会话所属用户并校验账号状态。
func (s *AuthService) loadSessionUser(ctx context.Context, userID int64) (*models.User, error) {
	user, err := s.userRepo.FindByID(ctx, userID)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, response.ErrUnauthorized
		}
		return nil, fmt.Errorf("auth: find user failed: %w", err)
	}
	if err := s.checkAccountActive(user); err != nil {
		return nil, err
	}
	return user, nil
}

// ============================================================================
// 账户状态守卫 — 收敛 access token 的"签发后变更"窗口
// ============================================================================

// accountGuardTTL 是账户状态快照(status/role)的缓存有效期。
//
// 取值权衡:这是"账号被禁用/降权后旧 token 仍生效"的残留窗口上限。
// 60s 远小于 access token 自身的 15m 有效期,足以把管理员的处置延迟收敛到
// 可接受范围,同时不至于让每个请求都回穿透到 DB。
const accountGuardTTL = 60 * time.Second

// accountGuard 账户快照(status / role),用于覆盖 token 中的过期声明。
type accountGuard struct {
	Status int16  `json:"status"`
	Role   string `json:"role"`
}

// loadAccountGuard 读取账户当前 status 与 role。
//
// 优先读 Redis 快照(accountGuardTTL),miss 时回源 DB 并回填。
// Redis 不可用时直接回源,不做缓存——这是安全相关判定,不能因缓存故障而放行。
func (s *AuthService) loadAccountGuard(ctx context.Context, userID int64) (*accountGuard, error) {
	if s.redis != nil {
		var g accountGuard
		if err := s.redis.GetJSON(ctx, cache.AccountGuardKey(userID), &g); err == nil {
			return &g, nil
		}
	}

	user, err := s.userRepo.FindByID(ctx, userID)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, response.ErrUnauthorized
		}
		return nil, fmt.Errorf("auth: loadAccountGuard find user failed: %w", err)
	}
	if user.FrozenAt != nil {
		return nil, response.ErrAccountFrozen
	}

	g := &accountGuard{Status: user.Status, Role: user.Role}
	if s.redis != nil {
		if err := s.redis.SetJSON(ctx, cache.AccountGuardKey(userID), g, accountGuardTTL); err != nil {
			logger.Warn("auth: account guard cache write failed", zap.Error(err))
		}
	}
	return g, nil
}

// InvalidateAccountGuard 清除账户状态快照,使下一次请求立即回源 DB。
//
// 必须在管理员变更 status / role 后立即调用,否则变更要等 TTL 到期才生效。
// 修改自分密码等非状态类操作无需调用。
func (s *AuthService) InvalidateAccountGuard(ctx context.Context, userID int64) {
	if s.redis == nil {
		return
	}
	if _, err := s.redis.Del(ctx, cache.AccountGuardKey(userID)); err != nil {
		logger.Warn("auth: account guard cache del failed", zap.Error(err))
	}
}

// AuthorizeAccessToken 校验 access token 并叠加账户当前状态。
//
// 与 VerifyAccessToken 的区别:后者只验证签名与过期时间,无法感知签发之后
// 发生的账号变更。管理员禁用账号或把 admin 降为 user 时,已签发的 access token
// 在剩余有效期内(最长 access_ttl)仍然携带旧 role,RequireAdmin 读到的就是
// 这个过期快照——降权在这段窗口内形同虚设。
//
// 本方法在 JWT 校验通过后回查账户当前 status/role:
//   - status != 1 → ErrAccountDisabled,立即拒绝;
//   - role 统一覆盖为账户当前值,确保降权/提权即时生效。
//
// 注意:这不能替代 access token 黑名单(要达到"立即吊销"仍需 Redis 会话或
// 黑名单),但把窗口从 access_ttl 收敛到 accountGuardTTL,是成本低得多的中间态。
func (s *AuthService) AuthorizeAccessToken(ctx context.Context, tokenString string) (*Claims, error) {
	claims, err := s.VerifyAccessToken(ctx, tokenString)
	if err != nil {
		return nil, err
	}

	g, err := s.loadAccountGuard(ctx, claims.UserID)
	if err != nil {
		return nil, err
	}
	if g.Status != 1 {
		return nil, response.ErrAccountDisabled
	}

	// 以账户当前角色为准,而非 token 签发时的快照。
	claims.Role = g.Role
	return claims, nil
}

// VerifyMediaTicketWithGuard 校验媒体票据并确认账号仍处于启用状态。
//
// MediaAuth 的票据分支同样需要这道检查:票据最长 2 小时,期间可通过 Redis
// 黑名单提前吊销,但若账号被禁用,也不应仍能读取文件。
func (s *AuthService) VerifyMediaTicketWithGuard(ctx context.Context, ticket, path string) (int64, error) {
	userID, err := s.VerifyMediaTicket(ctx, ticket, path)
	if err != nil {
		return 0, err
	}
	g, err := s.loadAccountGuard(ctx, userID)
	if err != nil {
		return 0, err
	}
	if g.Status != 1 {
		return 0, response.ErrAccountDisabled
	}
	return userID, nil
}

// revokeAllSessions 吊销指定用户的全部 refresh 会话(Redis + DB)。
//
// 说明:Redis 会话 key 按 token 索引(cache.SessionKey(token)),
// 没有"按用户"索引的结构,因此借助 DB 审计记录(sc_sessions)枚举
// 该用户的 token 后逐个删除 Redis key,再删除 DB 记录。
func (s *AuthService) revokeAllSessions(ctx context.Context, userID int64) {
	sessions, err := s.sessionRepo.FindByUserID(ctx, userID)
	if err != nil {
		logger.Warn("auth: list sessions for revoke failed",
			zap.Int64("user_id", userID), zap.Error(err))
	}
	for _, sess := range sessions {
		_, _ = s.redis.Del(ctx, cache.SessionKey(sess.ID))
	}
	if err := s.sessionRepo.DeleteByUserID(ctx, userID); err != nil {
		logger.Warn("auth: delete sessions from db failed",
			zap.Int64("user_id", userID), zap.Error(err))
	}
}

// ============================================================================
// 标准 OAuth2 Provider(GitHub / Google / OIDC)
// ============================================================================
