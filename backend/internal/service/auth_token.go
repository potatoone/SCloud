// Package service 的认证授权服务 —— JWT 签发、解析与吊销(黑名单、账号级吊销)。

package service

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"github.com/golang-jwt/jwt/v5"
	"scloud/internal/cache"
	"scloud/internal/http/response"
	"scloud/internal/models"
	"strconv"
	"sync"
	"time"
)

// recordLog 记录安全日志（忽略错误,不影响主流程）。
func (s *AuthService) recordLog(ctx context.Context, userID int64, username, action, resource, ip, ua, status, detail string) {
	if s.secLogRepo == nil {
		return
	}
	_ = s.secLogRepo.Create(ctx, &models.SecurityLog{
		UserID:   userID,
		Username: username,
		Action:   action,
		Resource: resource,
		IP:       ip,
		UA:       ua,
		Status:   status,
		Detail:   detail,
	})
}

// generateJti 生成 access token 的唯一标识(用于黑名单吊销)。
func generateJti() string {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		// 极不可能失败;回退用时间戳+随机,仅用于 jti 唯一性。
		return fmt.Sprintf("%d-%x", time.Now().UnixNano(), b)
	}
	return hex.EncodeToString(b[:])
}

// AccessTokenOptions 签发 access token 时的附加属性。
//
// 用途:把"这次登录是怎么认证来的"固化进 token,使中间件可以在不改数据模型
// 的前提下对应用密码会话施加最小权限(禁管理面 / 只读)。
type AccessTokenOptions struct {
	// AuthMethod 认证方式,取 authMethodPassword / authMethodAppPassword;空值按账户密码。
	AuthMethod string
	// ReadOnly 只读标记(来自只读应用密码)。仅对应用密码会话有意义。
	ReadOnly bool
	// AppPasswordID 应用密码会话关联的凭证 ID(仅 AuthMethod=apppw 时有效)。
	AppPasswordID int64
}

// GenerateAccessToken 签发账户密码会话的 access token(完整权限)。
// TTL 由 cfg.Auth.AccessTTL 控制(默认 15 分钟)。每个 token 携带唯一 jti 以支持黑名单吊销。
func (s *AuthService) GenerateAccessToken(userID int64, role string) (string, error) {
	return s.GenerateAccessTokenWith(userID, role, AccessTokenOptions{AuthMethod: AuthMethodPassword})
}

// GenerateAccessTokenWith 按给定属性签发 access token。
func (s *AuthService) GenerateAccessTokenWith(userID int64, role string, opts AccessTokenOptions) (string, error) {
	now := time.Now()
	if opts.AuthMethod == "" {
		opts.AuthMethod = AuthMethodPassword
	}
	claims := &Claims{
		UserID:        userID,
		Role:          role,
		Jti:           generateJti(),
		Amr:           opts.AuthMethod,
		ReadOnly:      opts.ReadOnly,
		AppPasswordID: opts.AppPasswordID,
		RegisteredClaims: jwt.RegisteredClaims{
			IssuedAt:  jwt.NewNumericDate(now),
			ExpiresAt: jwt.NewNumericDate(now.Add(s.cfg.Auth.AccessTTL)),
		},
	}
	token := jwt.NewWithClaims(jwt.SigningMethodHS256, claims)
	return token.SignedString([]byte(s.cfg.Auth.JWTSecret))
}

// accessTokenRevokeAllMarker 用户级 access token 黑名单的"全量吊销"标记值。
//
// 正常吊销写入的是毫秒时间戳(只拒绝该时刻之前签发的 token);冻结账号需要
// "连同未来新签发的 token 一起失效",故写入该哨兵值,读取侧对非数字值一律
// 视为全量吊销。历史实现写的是 "1"(可被 ParseInt 解析成 1970 年),语义错误。
const accessTokenRevokeAllMarker = "all"

// memoryRevocation 无 Redis 部署时的 access token 吊销兜底。
//
// 吊销能力不能因为"没配 Redis"而整体消失:单机 / 边缘部署同样需要"改密踢下线"。
// 这里用进程内表承接,语义与 Redis 侧一致(用户级吊销时刻 + jti 精确吊销),
// 过期条目在读取与写入时惰性清理,避免无界增长。
var memoryRevocation = &revocationStore{
	user: make(map[int64]revocationEntry),
	jti:  make(map[string]revocationEntry),
}

type revocationEntry struct {
	// atMs 用户级吊销时刻(毫秒);jti 级吊销时该字段为 0。
	atMs int64
	// expiry 条目失效时刻,过期后无需再保留。
	expiry time.Time
}

type revocationStore struct {
	mu   sync.RWMutex
	user map[int64]revocationEntry
	jti  map[string]revocationEntry
}

// revokeUser 记录用户级吊销时刻(毫秒)。
func (r *revocationStore) revokeUser(userID int64, atMs int64, ttl time.Duration) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.sweepLocked(time.Now())
	r.user[userID] = revocationEntry{atMs: atMs, expiry: time.Now().Add(ttl)}
}

// revokeJti 记录 jti 级精确吊销。
func (r *revocationStore) revokeJti(jti string, ttl time.Duration) {
	if jti == "" {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	r.sweepLocked(time.Now())
	r.jti[jti] = revocationEntry{expiry: time.Now().Add(ttl)}
}

// userRevokedAt 返回该用户的吊销时刻(毫秒);0 表示未吊销。
func (r *revocationStore) userRevokedAt(userID int64) int64 {
	r.mu.RLock()
	defer r.mu.RUnlock()
	e, ok := r.user[userID]
	if !ok || time.Now().After(e.expiry) {
		return 0
	}
	return e.atMs
}

// jtiRevoked 判断该 jti 是否已被吊销。
func (r *revocationStore) jtiRevoked(jti string) bool {
	if jti == "" {
		return false
	}
	r.mu.RLock()
	defer r.mu.RUnlock()
	e, ok := r.jti[jti]
	if !ok {
		return false
	}
	return !time.Now().After(e.expiry)
}

// sweepLocked 清理过期条目(调用方持写锁)。
func (r *revocationStore) sweepLocked(now time.Time) {
	for k, e := range r.user {
		if now.After(e.expiry) {
			delete(r.user, k)
		}
	}
	for k, e := range r.jti {
		if now.After(e.expiry) {
			delete(r.jti, k)
		}
	}
}

// RevokeUserAccessTokens 吊销某用户当前所有已签发的 access token。
// 通过用户级黑名单(吊销时刻)实现:VerifyAccessToken 据此只拒绝"签发时刻早于吊销时刻"
// 的 token,放行之后新签发的 token —— 这样改密/禁用/登出后用户重新登录立即可用,
// 而不会把刚签发的 token 也一并拉黑(AccessTTL 内)。标记随 AccessTTL 自动过期。
//
// 吊销时刻记录到毫秒,但**比较时必须向下取整到秒**:JWT 的 iat 只有秒级精度,
// 直接拿毫秒时刻与 iat 比较,会把"同一秒内重新签发"的 token 误判为已吊销 ——
// 表现为改密后立即重新登录偶发 401 未登录(诊断探针实测约六成概率复现)。
// 取整到秒后只拒绝"签发秒早于吊销秒"的 token,代价是同一秒内(最多 999ms)
// 签发的旧 token 可能多活一小会儿,相对 AccessTTL(默认 15 分钟)可忽略。
func (s *AuthService) RevokeUserAccessTokens(ctx context.Context, userID int64) error {
	revAtMs := time.Now().UnixMilli()
	// 内存兜底:即使没有 Redis 也要保住"改密即踢下线"的能力。
	memoryRevocation.revokeUser(userID, revAtMs, s.cfg.Auth.AccessTTL)
	// 协作会话走的是 office 的 HMAC 票据,不认 access token 黑名单:
	// 必须显式通知 office 关闭该用户连接,否则禁用/改密后其仍可写入到票据过期。
	if s.officeRevoker != nil && userID > 0 {
		s.officeRevoker(ctx, userID)
	}
	if s.redis == nil {
		return nil
	}
	return s.redis.Set(ctx, cache.AccessTokenUserBlacklistKey(userID),
		strconv.FormatInt(revAtMs, 10), s.cfg.Auth.AccessTTL)
}

// RevokeAccessToken 吊销单个 access token(按 jti 精确拉黑)。
//
// 用于"登出当前设备":只让这一个 token 立即失效,不影响该用户其它会话,
// 也不需要像用户级吊销那样把同秒新签发的 token 一起牵连进来。
// token 无效/已过期时静默返回 nil —— 登出对调用方始终是幂等成功的。
func (s *AuthService) RevokeAccessToken(ctx context.Context, tokenString string) error {
	if tokenString == "" {
		return nil
	}
	claims, err := s.VerifyAccessToken(ctx, tokenString)
	if err != nil || claims == nil || claims.Jti == "" {
		return nil
	}
	var ttl time.Duration
	if claims.ExpiresAt != nil {
		ttl = time.Until(claims.ExpiresAt.Time)
	}
	if ttl <= 0 {
		// 已过期:无需吊销。
		return nil
	}
	memoryRevocation.revokeJti(claims.Jti, ttl)
	if s.redis == nil {
		return nil
	}
	return s.redis.Set(ctx, cache.AccessTokenBlacklistKey(claims.Jti), "1", ttl)
}

// VerifyAccessToken 解析并校验 JWT access token。
// 返回 Claims 或 ApiError(ErrTokenExpired / ErrUnauthorized)。
// P0-2: 校验黑名单(jti 级 + 用户级),被吊销的 token 立即失效。
func (s *AuthService) VerifyAccessToken(ctx context.Context, tokenString string) (*Claims, error) {
	claims := &Claims{}
	token, err := jwt.ParseWithClaims(tokenString, claims, func(token *jwt.Token) (interface{}, error) {
		if _, ok := token.Method.(*jwt.SigningMethodHMAC); !ok {
			return nil, fmt.Errorf("unexpected signing method: %v", token.Header["alg"])
		}
		return []byte(s.cfg.Auth.JWTSecret), nil
	})
	if err != nil {
		if errors.Is(err, jwt.ErrTokenExpired) {
			return nil, response.ErrTokenExpired
		}
		return nil, response.ErrUnauthorized
	}
	if !token.Valid {
		return nil, response.ErrUnauthorized
	}
	// P0-2: 黑名单检查(jti 级精确吊销;用户级按"吊销时刻"语义,
	// 只拒绝签发时刻早于该时刻的 token,放行此后新签发的 token)。
	// 两级都同时查 Redis 与进程内兜底表:无 Redis 部署不能失去吊销能力。
	if claims.Jti != "" && s.jtiRevokedAnywhere(ctx, claims.Jti) {
		return nil, response.ErrUnauthorized
	}
	if revAtMs, revokedAll := s.userRevokedAtMs(ctx, claims.UserID); revokedAll {
		// 全量吊销标记(冻结账号):无论签发时刻一律拒绝。
		return nil, response.ErrUnauthorized
	} else if revAtMs > 0 {
		// iat 只有秒级精度:与毫秒级吊销时刻直接比较会误杀"同一秒内重新签发"
		// 的 token(改密后立即登录偶发 401 未登录),故把吊销时刻取整到秒再比。
		if claims.IssuedAt == nil || claims.IssuedAt.Unix() < revAtMs/1000 {
			return nil, response.ErrUnauthorized
		}
	}
	return claims, nil
}

// jtiRevokedAnywhere 判断 jti 是否被精确吊销(Redis 优先,内存表兜底)。
func (s *AuthService) jtiRevokedAnywhere(ctx context.Context, jti string) bool {
	if memoryRevocation.jtiRevoked(jti) {
		return true
	}
	if s.redis == nil {
		return false
	}
	ok, _ := s.redis.Exists(ctx, cache.AccessTokenBlacklistKey(jti))
	return ok
}

// userRevokedAtMs 读取用户级吊销状态。
//
// 返回 (吊销时刻毫秒, 是否全量吊销)。吊销时刻为 0 且非全量 => 未被吊销。
// 值非数字时按"全量吊销"处理(兼容历史写入的哨兵值)。
func (s *AuthService) userRevokedAtMs(ctx context.Context, userID int64) (int64, bool) {
	if atMs := memoryRevocation.userRevokedAt(userID); atMs > 0 {
		return atMs, false
	}
	if s.redis == nil {
		return 0, false
	}
	raw, err := s.redis.Get(ctx, cache.AccessTokenUserBlacklistKey(userID))
	if err != nil || raw == "" {
		return 0, false
	}
	if raw == accessTokenRevokeAllMarker {
		return 0, true
	}
	atMs, convErr := strconv.ParseInt(raw, 10, 64)
	if convErr != nil {
		// 非数字哨兵值:视为全量吊销。
		return 0, true
	}
	return atMs, false
}

// ============================================================================
// 密码 — bcrypt 哈希与校验
// ============================================================================
