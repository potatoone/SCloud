// WebDAV 认证速率限制中间件,防止 Basic Auth 暴力破解。
//
// ratelimit.go 实现:
//   - RateLimiter: 调用封装,被 RateLimit 中间件使用。
//   - RateLimit:  在 Auth 认证失败时按 IP+用户名计数,达到阈值后拒绝服务。
//
// 设计要点:
//   - 使用 Redis 实现分布式计数,支持多实例部署。
//   - 每次认证失败时递增计数,key 带 TTL,超过窗口自动重置。
//   - 达到阈值后返回 429 + Retry-After,客户端需等待对应时间重试。
//   - 完全白名单内的 IP 不受限制,方便内网/运维使用。
package webdav

import (
	"bufio"
	"context"
	"encoding/base64"
	"fmt"
	"io"
	"net"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/redis/go-redis/v9"
)

// RateLimiter 提供基于 Redis 的速率限制功能。
type RateLimiter struct {
	redisClient *redis.Client
	// maxAttempts 最大失败次数(超过后触发限流)
	maxAttempts int64
	// window 计数窗口大小
	window time.Duration
	// lockoutDuration 触发限流后的封禁时长
	lockoutDuration time.Duration
	// whitelist 不受限的 IP 白名单(支持单 IP 与 CIDR,如 "192.168.1.0/24")
	whitelist []string
	// trustProxy 是否信任反代头(X-Forwarded-For 等),仅当反代可信时生效
	trustProxy bool
	// trustedProxies 可信代理网段(单 IP 或 CIDR),仅 trustProxy 时生效
	trustedProxies []string
}

// RateLimitConfig 是 RateLimiter 的配置。
type RateLimitConfig struct {
	MaxAttempts     int64         // 最大失败次数,默认 5
	Window          time.Duration // 计数窗口,默认 1 分钟
	LockoutDuration time.Duration // 封禁时长,默认 5 分钟
	Whitelist       []string      // IP 白名单(单 IP 或 CIDR)
	TrustProxy      bool          // 是否信任反代头(默认 false)
	TrustedProxies  []string      // 可信代理网段(单 IP 或 CIDR),仅 TrustProxy 时生效
}

// DefaultRateLimitConfig 返回默认的速率限制配置。
func DefaultRateLimitConfig() RateLimitConfig {
	return RateLimitConfig{
		MaxAttempts:     5,
		Window:          1 * time.Minute,
		LockoutDuration: 5 * time.Minute,
		// 默认仅放行本机 loopback;真实可信内网通过显式配置 RateLimitWhitelist 给出,
		// 不再自动放行整段私网(10./172.16-31./192.168./fc00:/fd00:),
		// 避免攻击者伪造 X-Forwarded-For 绕过防爆破。
		Whitelist: []string{"127.0.0.1", "::1"},
	}
}

// NewRateLimiter 创建速率限制器。
// 必须传入已连接的 redis.Client,调用方负责其生命周期。
func NewRateLimiter(client *redis.Client, cfg RateLimitConfig) *RateLimiter {
	whitelist := cfg.Whitelist
	if len(whitelist) == 0 {
		whitelist = []string{"127.0.0.1", "::1"}
	}
	r := &RateLimiter{
		redisClient:     client,
		maxAttempts:     5,
		window:          1 * time.Minute,
		lockoutDuration: 5 * time.Minute,
		whitelist:       whitelist,
		trustProxy:      cfg.TrustProxy,
		trustedProxies:  cfg.TrustedProxies,
	}
	if cfg.MaxAttempts > 0 {
		r.maxAttempts = cfg.MaxAttempts
	}
	if cfg.Window > 0 {
		r.window = cfg.Window
	}
	if cfg.LockoutDuration > 0 {
		r.lockoutDuration = cfg.LockoutDuration
	}
	return r
}

// RecordFailure 记录一次认证失败,返回当前计数和是否被锁定。
// key 构造为 "webdav:fail:<ip>:<username>",触发封禁后设置 webdav:block:<ip>:<username>。
func (r *RateLimiter) RecordFailure(ctx context.Context, clientIP, username string) (count int64, locked bool, err error) {
	failKey := fmt.Sprintf("webdav:fail:%s:%s", clientIP, username)
	blockKey := fmt.Sprintf("webdav:block:%s:%s", clientIP, username)

	// 先检查是否已被封禁(锁定期内)
	blockExists, err := r.redisClient.Exists(ctx, blockKey).Result()
	if err != nil {
		return 0, false, fmt.Errorf("rate limit: 检查封禁状态失败: %w", err)
	}
	if blockExists > 0 {
		// 已在封禁期内,返回 -1 表示已被锁定
		return -1, true, nil
	}

	// Lua 脚本:原子递增并在首次创建时设置 TTL
	const luaScript = `
local n = redis.call('INCR', KEYS[1])
if n == 1 then
  redis.call('EXPIRE', KEYS[1], ARGV[1])
end
return n
`
	count, err = r.redisClient.Eval(ctx, luaScript, []string{failKey}, int64(r.window.Seconds())).Int64()
	if err != nil {
		return 0, false, fmt.Errorf("rate limit: 递增失败计数失败: %w", err)
	}

	// 达到阈值则标记封禁
	if count >= r.maxAttempts {
		if err := r.redisClient.Set(ctx, blockKey, "1", r.lockoutDuration).Err(); err != nil {
			return count, false, fmt.Errorf("rate limit: 设置封禁失败: %w", err)
		}
		return count, true, nil
	}

	return count, false, nil
}

// Allowed 检查 IP 是否在白名单中(支持单 IP 前缀与 CIDR)。
func (r *RateLimiter) Allowed(ip string) bool {
	host := net.ParseIP(ip)
	for _, prefix := range r.whitelist {
		if strings.HasPrefix(ip, prefix) {
			return true
		}
		if strings.Contains(prefix, "/") {
			if _, cidr, err := net.ParseCIDR(prefix); err == nil && host != nil && cidr.Contains(host) {
				return true
			}
		}
	}
	return false
}

// RateLimit 返回认证中间件,在认证失败时进行速率限制。
//
// 该中间件包装 http.Handler,仅对认证失败事件进行计数,成功时清理计数。
// 认证失败达到 MaxAttempts 次后,后续请求直接返回 429,直到 LockoutDuration 到期。
func (r *RateLimiter) RateLimit(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		clientIP := r.extractClientIP(req)
		username := extractUsernameFromBasicAuth(req)

		// 1. 先检查封禁:封禁优先于白名单,已封禁 IP 即使命中白名单也拒绝
		blockKey := fmt.Sprintf("webdav:block:%s:%s", clientIP, username)
		if r.isBlocked(req.Context(), blockKey) {
			blockTTL, _ := r.redisClient.TTL(req.Context(), blockKey).Result()
			retryAfter := int(blockTTL.Seconds())
			if retryAfter < 1 {
				retryAfter = 1
			}
			w.Header().Set("Retry-After", strconv.Itoa(retryAfter))
			w.Header().Set("X-RateLimit-Remaining", "0")
			http.Error(w, "Too Many Requests", http.StatusTooManyRequests)
			return
		}

		// 2. 白名单 IP 放行(已封禁者已在上一步拒绝)
		if r.Allowed(clientIP) {
			next.ServeHTTP(w, req)
			return
		}

		// 包装 ResponseWriter 捕获认证结果
		rec := &authStatusRecorder{ResponseWriter: w, status: http.StatusOK}
		next.ServeHTTP(rec, req)

		// 认证失败时递增计数
		if rec.status == http.StatusUnauthorized {
			count, locked, err := r.RecordFailure(req.Context(), clientIP, username)
			if err != nil {
				return
			}
			remaining := r.maxAttempts - count
			if remaining < 0 {
				remaining = 0
			}
			w.Header().Set("X-RateLimit-Remaining", strconv.FormatInt(remaining, 10))
			if locked {
				// 刚刚触发封禁,重写响应为 429
				w.Header().Set("Retry-After", strconv.Itoa(int(r.lockoutDuration.Seconds())))
				w.Header().Set("X-RateLimit-Remaining", "0")
				http.Error(w, "Too Many Requests", http.StatusTooManyRequests)
				return
			}
		}

		// 认证成功时清理失败计数
		if rec.status == http.StatusOK && username != "" {
			failKey := fmt.Sprintf("webdav:fail:%s:%s", clientIP, username)
			_ = r.redisClient.Del(req.Context(), failKey).Err()
		}
	})
}

// isBlocked 检查 IP 是否已被封禁。
func (r *RateLimiter) isBlocked(ctx context.Context, blockKey string) bool {
	if r.redisClient == nil {
		return false
	}
	n, err := r.redisClient.Exists(ctx, blockKey).Result()
	if err != nil {
		// Redis 故障时 fail-open,避免全部服务不可用
		return false
	}
	return n > 0
}

// authStatusRecorder 包装 http.ResponseWriter 捕获状态码。
type authStatusRecorder struct {
	http.ResponseWriter
	status int
}

// WriteHeader 捕获状态码。
func (a *authStatusRecorder) WriteHeader(code int) {
	a.status = code
	a.ResponseWriter.WriteHeader(code)
}

// Flush 透传 http.Flusher。
func (a *authStatusRecorder) Flush() {
	if f, ok := a.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}

// Hijack 透传 http.Hijacker。
func (a *authStatusRecorder) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	if h, ok := a.ResponseWriter.(http.Hijacker); ok {
		return h.Hijack()
	}
	return nil, nil, http.ErrNotSupported
}

// ReadFrom 透传 io.ReaderFrom。
func (a *authStatusRecorder) ReadFrom(src io.Reader) (int64, error) {
	if rf, ok := a.ResponseWriter.(io.ReaderFrom); ok {
		return rf.ReadFrom(src)
	}
	return io.Copy(a.ResponseWriter, src)
}

// Unwrap 暴露底层 ResponseWriter。
func (a *authStatusRecorder) Unwrap() http.ResponseWriter {
	return a.ResponseWriter
}

// extractClientIP 提取客户端 IP。
// 仅当 trustProxy=true(且与可信代理 TCP 直连或其网段在 trustedProxies 内)时才采用
// X-Forwarded-For / X-Real-IP,并取 XFF 链最右跳;否则一律使用 TCP 对端地址(RemoteAddr 去端口),
// 避免攻击者伪造 XFF 绕过限流。
func (r *RateLimiter) extractClientIP(req *http.Request) string {
	if r.trustProxy {
		remoteHost, _, err := net.SplitHostPort(req.RemoteAddr)
		if err != nil {
			remoteHost = req.RemoteAddr
		}
		if len(r.trustedProxies) == 0 || r.isTrustedProxy(remoteHost) {
			if xff := req.Header.Get("X-Forwarded-For"); xff != "" {
				parts := strings.Split(xff, ",")
				for i := len(parts) - 1; i >= 0; i-- {
					ip := strings.TrimSpace(parts[i])
					if ip != "" && !strings.EqualFold(ip, "unknown") {
						return ip
					}
				}
			}
			if xrip := strings.TrimSpace(req.Header.Get("X-Real-IP")); xrip != "" && !strings.EqualFold(xrip, "unknown") {
				return xrip
			}
		}
	}
	host, _, err := net.SplitHostPort(req.RemoteAddr)
	if err != nil {
		return req.RemoteAddr
	}
	return host
}

// isTrustedProxy 判断 TCP 对端是否为配置的可信代理(单 IP 或 CIDR)。
func (r *RateLimiter) isTrustedProxy(ip string) bool {
	host := net.ParseIP(ip)
	for _, t := range r.trustedProxies {
		if t == ip {
			return true
		}
		if strings.Contains(t, "/") {
			if _, cidr, err := net.ParseCIDR(t); err == nil && host != nil && cidr.Contains(host) {
				return true
			}
		}
	}
	return false
}

// extractUsernameFromBasicAuth 从 Basic Auth 头中提取用户名。
func extractUsernameFromBasicAuth(r *http.Request) string {
	auth := r.Header.Get("Authorization")
	if auth == "" {
		return ""
	}
	const prefix = "Basic "
	if !strings.HasPrefix(auth, prefix) {
		return ""
	}
	decoded, err := base64.StdEncoding.DecodeString(auth[len(prefix):])
	if err != nil {
		return ""
	}
	creds := string(decoded)
	if idx := strings.IndexByte(creds, ':'); idx >= 0 {
		return creds[:idx]
	}
	return creds
}

// 避免 unused import 错误(防御性编程)。
var (
	_ context.Context
	_ io.Reader
	_ net.Conn
)
