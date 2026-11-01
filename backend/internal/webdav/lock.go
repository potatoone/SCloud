// Package webdav 的锁管理。
//
// lock.go 基于 Redis 实现分布式 webdav.LockSystem:
//   - 独占锁(exclusive)+ 共享锁(shared),支持无限深度锁(子路径覆盖)。
//   - 超时自动释放(TTL),支持续约(Refresh)。
//   - WebDAVConfig.EnableLock 可关闭(使用 NoopLockSystem)。
//
// Redis key 结构(按用户命名空间隔离,避免不同用户同名路径串扰):
//   - scloud:lock:token:<token>              → JSON lockEntry(单条锁详情,TTL;token 全局唯一)
//   - scloud:lock:user:<user>:tokens         → Set of tokens(该用户全部存活 token,无 TTL,惰性清理)
//   - scloud:lock:user:<user>:path:<root>    → Set of tokens(该 root 精确路径下的 token,TTL)
//
// 说明:x/net/webdav 的 LockSystem 接口方法签名不接收 context,也不接收用户名,
// 因此"请求级上下文/用户"通过 handler.go 每请求构造的 per-user 视图
// (RedisLockSystem.forUser)注入,而非接口参数。详见 lockUser / requestCtx。
package webdav

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"path"
	"strings"
	"time"

	"github.com/redis/go-redis/v9"
	"golang.org/x/net/webdav"

	"scloud/internal/cache"
)

// ============================================================================
// 常量
// ============================================================================

const (
	// DefaultLockTTL 是未显式配置时锁的服务端上限(客户端请求更短则取请求值)。
	// 取 30 分钟以匹配 Windows/Office 等同步客户端常见的锁请求时长,
	// 避免客户端请求被静默截断为更短时长后仍以为持锁,导致并发写丢数据。
	DefaultLockTTL = 30 * time.Minute

	// anonymousLockUser 是无法确定用户名时的兜底命名空间。
	anonymousLockUser = "-"

	// createLockMaxRetries 是乐观锁(WATCH/MULTI)创建锁的最大重试次数。
	createLockMaxRetries = 8
)

// ============================================================================
// lockEntry — Redis 中存储的锁详情
// ============================================================================

// lockEntry 序列化为 JSON 存储在 Redis 中。
//
// Duration 语义:存储的是"实际生效时长"(已按服务端上限截断),而非客户端原始请求值。
// 这样冲突判断与 Refresh 响应都基于真实存活时长。新增字段均可选,
// 旧版本写入的 JSON(缺 shared)按独占锁处理,保持向后兼容。
type lockEntry struct {
	Token     string `json:"token"`
	Root      string `json:"root"`
	Duration  int64  `json:"duration"` // 实际生效时长(纳秒),始终 > 0
	OwnerXML  string `json:"owner_xml"`
	ZeroDepth bool   `json:"zero_depth"`
	// Shared 标记共享锁。x/net/webdav@v0.51.0 仅支持独占锁(shared 请求返回 501),
	// 该字段主要为领域模型完整性/未来扩展保留;标准 LOCK 流程恒为 false。
	Shared bool `json:"shared"`
	// CreatedAt 为锁创建/续约时间(unix nano)。
	CreatedAt int64 `json:"created_at"`
}

// toLockDetails 将 lockEntry 转换为 webdav.LockDetails。
// Duration 返回实际生效时长,使 LOCK(Refresh)响应中的 <D:timeout> 与实际一致。
func (e *lockEntry) toLockDetails() webdav.LockDetails {
	return webdav.LockDetails{
		Root:      e.Root,
		Duration:  time.Duration(e.Duration),
		OwnerXML:  e.OwnerXML,
		ZeroDepth: e.ZeroDepth,
	}
}

// ============================================================================
// RedisLockSystem — 基于 Redis 的分布式锁系统
// ============================================================================

// RedisLockSystem 实现 webdav.LockSystem 接口。
// 锁数据存储在 Redis 中,支持多实例共享锁状态。
type RedisLockSystem struct {
	redis *cache.Redis
	// maxTTL 是服务端锁时长上限(客户端请求更短则取请求值)。
	maxTTL time.Duration
	// username 是该实例所属的锁命名空间;由 forUser 每请求注入。
	username string
	// reqCtx 是该实例关联的请求上下文;为空时使用 context.Background()。
	reqCtx context.Context
}

// NewRedisLockSystem 创建 Redis 锁系统实例。
// ttl 为锁的服务端时长上限(WebDAVConfig.LockTTL);<=0 时回落到 DefaultLockTTL。
func NewRedisLockSystem(redis *cache.Redis, ttl time.Duration) *RedisLockSystem {
	if ttl <= 0 {
		ttl = DefaultLockTTL
	}
	return &RedisLockSystem{
		redis:    redis,
		maxTTL:   ttl,
		username: anonymousLockUser,
	}
}

// forUser 返回绑定指定用户名与请求上下文的浅拷贝视图。
//
// x/net/webdav 的 LockSystem 方法既不接收 ctx 也不接收用户名,而 handler.go
// 每请求都会新建 webdav.Handler,因此在构造 handler 前用本方法把当前请求的
// effectiveUsername 与 r.Context() 注入锁系统,实现:
//   - 锁 key 按用户隔离(不同用户同名路径互不影响);
//   - Redis 操作随请求取消而中止,不再永远使用 context.Background()。
//
// 浅拷贝只替换不可变字段,底层 Redis 客户端共享,天然并发安全。
func (ls *RedisLockSystem) forUser(username string, ctx context.Context) *RedisLockSystem {
	cp := *ls
	if username == "" {
		username = anonymousLockUser
	}
	cp.username = username
	cp.reqCtx = ctx
	return &cp
}

// requestCtx 返回本次锁操作使用的上下文(请求级优先,否则 background)。
func (ls *RedisLockSystem) requestCtx() context.Context {
	if ls.reqCtx != nil {
		return ls.reqCtx
	}
	return context.Background()
}

// tokenKey 构造锁详情的 Redis key: scloud:lock:token:<token>。
// token 为 16 字节随机 hex,全局唯一,故无需用户维度。
func tokenKey(token string) string {
	return fmt.Sprintf("%s:lock:token:%s", cache.KeyPrefix, token)
}

// tokensKey 构造用户级 token 集合 key: scloud:lock:user:<user>:tokens。
func (ls *RedisLockSystem) tokensKey() string {
	return fmt.Sprintf("%s:lock:user:%s:tokens", cache.KeyPrefix, ls.username)
}

// pathKey 构造路径锁集合的 Redis key: scloud:lock:user:<user>:path:<root>。
// 加入 username 维度,避免不同用户同名路径共享锁导致跨用户串扰。
func (ls *RedisLockSystem) pathKey(root string) string {
	return fmt.Sprintf("%s:lock:user:%s:path:%s", cache.KeyPrefix, ls.username, root)
}

// effectiveTTL 计算实际 TTL:取 min(客户端请求, 服务端上限)。
// 请求为无限(-1)或未指定(<=0)时使用服务端上限。
//
// 注意:Create 的 LOCK 响应 XML 由 x/net/webdav 直接使用客户端原始 Duration 写出
// (见库内 handleLock → writeLockInfo),库层未使用 Create 返回的 LockDetails,
// 因此无法从 LockSystem 侧修正 Create 响应里的 <D:timeout>。缓解措施:
//  1. 将服务端上限提升到 DefaultLockTTL(>=30min)与常见客户端请求匹配;
//  2. 把"实际生效时长"写入锁条目(entry.Duration),冲突判断与 Refresh 响应均以此为准。
//
// Refresh 的响应使用 LockSystem 返回的 LockDetails,故其 timeout 与实际严格一致。
func (ls *RedisLockSystem) effectiveTTL(duration time.Duration) time.Duration {
	if duration <= 0 {
		return ls.maxTTL
	}
	if duration > ls.maxTTL {
		return ls.maxTTL
	}
	return duration
}

// generateToken 生成全局唯一的锁 token(16 字节随机 hex)。
func generateToken() (string, error) {
	b := make([]byte, 16)
	if _, err := rand.Read(b); err != nil {
		return "", fmt.Errorf("webdav: generate lock token: %w", err)
	}
	return hex.EncodeToString(b), nil
}

// ============================================================================
// 锁语义辅助函数(纯函数,便于单元测试)
// ============================================================================

// isExpired 判断锁条目是否已过期(以写入的实际时长为准)。
// Duration < 0(旧版无限锁)或 == 0(缺省)视为未过期,交由 Redis TTL 兜底。
func isExpired(e *lockEntry, now time.Time) bool {
	if e.Duration <= 0 {
		return false
	}
	return now.Sub(time.Unix(0, e.CreatedAt)) >= time.Duration(e.Duration)
}

// isAncestor 判断 ancestor 是否为 node 的严格祖先路径(不含相等)。
// 根路径 "/" 是所有非根路径的祖先。
func isAncestor(ancestor, node string) bool {
	if ancestor == node {
		return false
	}
	if ancestor == "/" {
		return node != "/"
	}
	return strings.HasPrefix(node, ancestor+"/")
}

// lockCovers 判断锁 e 是否覆盖(锁定)指定路径 name:
//   - 同路径直接覆盖;
//   - 无限深度锁还覆盖其所有后代路径(ZeroDepth 锁仅覆盖自身)。
func lockCovers(e *lockEntry, name string) bool {
	if e.Root == name {
		return true
	}
	if e.ZeroDepth {
		return false
	}
	return isAncestor(e.Root, name)
}

// locksConflict 判断新锁(newRoot,newShared,newZero)与已有锁 e 是否冲突。
// 语义与 x/net/webdav memLS.canCreate 对齐并加入共享锁:
//   - 作用域:独占锁与任意锁互斥;两把共享锁可共存。
//   - 深度:同路径必然重叠;已有祖先锁需无限深度才覆盖新路径;
//     已有后代锁需新锁为无限深度才被覆盖。
func locksConflict(newRoot string, newShared, newZero bool, e *lockEntry) bool {
	// 两把共享锁可共存(作用域不冲突时直接放行)。
	if newShared && e.Shared {
		return false
	}
	switch {
	case e.Root == newRoot:
		return true
	case isAncestor(e.Root, newRoot): // 已有锁是祖先:仅无限深度覆盖子路径
		return !e.ZeroDepth
	case isAncestor(newRoot, e.Root): // 已有锁是后代:仅新锁无限深度覆盖它
		return !newZero
	default:
		return false
	}
}

// ============================================================================
// Confirm — 确认锁持有
// ============================================================================

// Confirm 确认调用者是否持有指定资源的锁。
// 检查 name0/name1 是否被锁覆盖(同路径或无限深度祖先锁),
// 若被覆盖则要求 conditions 中存在覆盖该路径的 token;无锁覆盖则放行。
// 返回 release 函数(Redis 实现中为 no-op,锁由 TTL 自动释放)。
func (ls *RedisLockSystem) Confirm(now time.Time, name0, name1 string, conditions ...webdav.Condition) (func(), error) {
	ctx := ls.requestCtx()

	for _, name := range []string{name0, name1} {
		if name == "" {
			continue
		}
		name = slashClean(name)

		matched := false
		for _, cond := range conditions {
			if cond.Token == "" {
				continue
			}
			e, err := ls.getLockEntry(ctx, cond.Token)
			if err != nil {
				if errors.Is(err, cache.ErrNil) {
					continue // token 已过期/不存在
				}
				return nil, fmt.Errorf("webdav: Confirm get lock: %w", err)
			}
			if isExpired(e, now) {
				continue
			}
			if lockCovers(e, name) {
				matched = true
				break
			}
		}
		if matched {
			continue
		}

		// conditions 未提供匹配 token:仅当该路径确实被某把锁覆盖时才失败,
		// 否则(无锁)放行,保持既有"无锁无需确认"的行为。
		covered, err := ls.pathCovered(ctx, name, now)
		if err != nil {
			return nil, fmt.Errorf("webdav: Confirm check covered: %w", err)
		}
		if covered {
			return nil, webdav.ErrConfirmationFailed
		}
	}

	return func() {}, nil
}

// ============================================================================
// Create — 创建锁
// ============================================================================

// Create 创建一个独占锁。
// x/net/webdav 仅支持独占写锁(共享 LOCK 请求在库层返回 501),
// 共享锁创建请使用 CreateWithScope(供领域模型/测试与未来扩展)。
func (ls *RedisLockSystem) Create(now time.Time, details webdav.LockDetails) (string, error) {
	return ls.CreateWithScope(now, details, false)
}

// CreateWithScope 以指定共享/独占作用域创建锁。
// 冲突检查与写入在 Redis WATCH/MULTI 事务中原子完成:以用户 token 集合为版本锚点,
// 集合被并发修改(SADD/SREM)则事务失败并重试,杜绝"查集合→写 token→SAdd"三步竞态。
func (ls *RedisLockSystem) CreateWithScope(now time.Time, details webdav.LockDetails, shared bool) (string, error) {
	ctx := ls.requestCtx()
	root := slashClean(details.Root)

	// 实际生效时长:min(请求, 上限)。
	ttl := ls.effectiveTTL(details.Duration)

	token, err := generateToken()
	if err != nil {
		return "", err
	}

	entry := &lockEntry{
		Token:     token,
		Root:      root,
		Duration:  int64(ttl),
		OwnerXML:  details.OwnerXML,
		ZeroDepth: details.ZeroDepth,
		Shared:    shared,
		CreatedAt: now.UnixNano(),
	}
	data, err := json.Marshal(entry)
	if err != nil {
		return "", fmt.Errorf("webdav: Create marshal lock: %w", err)
	}

	return ls.commitCreate(ctx, now, entry, data, ttl)
}

// commitCreate 在乐观锁事务中完成冲突检查与写入。
func (ls *RedisLockSystem) commitCreate(ctx context.Context, now time.Time, entry *lockEntry, data []byte, ttl time.Duration) (string, error) {
	client := ls.redis.Client()
	tokensK := ls.tokensKey()
	pathK := ls.pathKey(entry.Root)

	var lastErr error
	for attempt := 0; attempt < createLockMaxRetries; attempt++ {
		err := client.Watch(ctx, func(tx *redis.Tx) error {
			// 读取当前用户的全部存活锁,逐一检查冲突。
			// 注意:此处只读不写(不做惰性 SRem),否则会因修改被 WATCH 的集合
			// 导致自身事务失败。
			existing, err := ls.listLocks(ctx)
			if err != nil {
				return err
			}
			for _, e := range existing {
				if isExpired(e, now) {
					continue
				}
				if locksConflict(entry.Root, entry.Shared, entry.ZeroDepth, e) {
					return webdav.ErrLocked
				}
			}

			// 事务写入:锁详情 + 路径集合 + 用户 token 集合。
			_, err = tx.TxPipelined(ctx, func(pipe redis.Pipeliner) error {
				pipe.Set(ctx, tokenKey(entry.Token), string(data), ttl)
				pipe.SAdd(ctx, pathK, entry.Token)
				pipe.Expire(ctx, pathK, ttl)
				pipe.SAdd(ctx, tokensK, entry.Token)
				return nil
			})
			return err
		}, tokensK)

		if err == nil {
			return entry.Token, nil
		}
		if errors.Is(err, webdav.ErrLocked) {
			return "", webdav.ErrLocked
		}
		if errors.Is(err, redis.TxFailedErr) {
			lastErr = err
			continue // 并发修改,重试
		}
		return "", fmt.Errorf("webdav: Create lock: %w", err)
	}
	return "", fmt.Errorf("webdav: Create lock contention: %w", lastErr)
}

// ============================================================================
// Refresh — 续约锁
// ============================================================================

// Refresh 刷新指定 token 的锁 TTL,返回更新后的 LockDetails。
// 返回的 Duration 为实际生效时长,使响应中的 <D:timeout> 与真实 TTL 一致。
func (ls *RedisLockSystem) Refresh(now time.Time, token string, duration time.Duration) (webdav.LockDetails, error) {
	ctx := ls.requestCtx()

	entry, err := ls.getLockEntry(ctx, token)
	if err != nil {
		if errors.Is(err, cache.ErrNil) {
			return webdav.LockDetails{}, webdav.ErrNoSuchLock
		}
		return webdav.LockDetails{}, fmt.Errorf("webdav: Refresh get lock: %w", err)
	}

	ttl := ls.effectiveTTL(duration)
	entry.Duration = int64(ttl)
	entry.CreatedAt = now.UnixNano()

	updated, err := json.Marshal(entry)
	if err != nil {
		return webdav.LockDetails{}, fmt.Errorf("webdav: Refresh marshal: %w", err)
	}

	if err := ls.redis.Set(ctx, tokenKey(token), string(updated), ttl); err != nil {
		return webdav.LockDetails{}, fmt.Errorf("webdav: Refresh set lock: %w", err)
	}
	// 同步刷新路径集合 TTL(失败仅意味着集合可能先行过期,锁详情仍受 TTL 保护)。
	_ = ls.redis.Client().Expire(ctx, ls.pathKey(entry.Root), ttl).Err()

	return entry.toLockDetails(), nil
}

// ============================================================================
// Unlock — 释放锁
// ============================================================================

// Unlock 释放指定 token 的锁。
func (ls *RedisLockSystem) Unlock(now time.Time, token string) error {
	ctx := ls.requestCtx()

	entry, err := ls.getLockEntry(ctx, token)
	if err != nil {
		if errors.Is(err, cache.ErrNil) {
			return webdav.ErrNoSuchLock
		}
		return fmt.Errorf("webdav: Unlock get lock: %w", err)
	}

	if _, err := ls.redis.Del(ctx, tokenKey(token)); err != nil {
		return fmt.Errorf("webdav: Unlock delete lock: %w", err)
	}

	client := ls.redis.Client()
	_ = client.SRem(ctx, ls.pathKey(entry.Root), token).Err()
	_ = client.SRem(ctx, ls.tokensKey(), token).Err()

	return nil
}

// ============================================================================
// 辅助方法
// ============================================================================

// getLockEntry 读取指定 token 的锁详情;token 不存在/已过期时返回 cache.ErrNil。
func (ls *RedisLockSystem) getLockEntry(ctx context.Context, token string) (*lockEntry, error) {
	data, err := ls.redis.Get(ctx, tokenKey(token))
	if err != nil {
		return nil, err
	}
	var entry lockEntry
	if err := json.Unmarshal([]byte(data), &entry); err != nil {
		return nil, fmt.Errorf("webdav: unmarshal lock entry: %w", err)
	}
	return &entry, nil
}

// listLocks 读取当前用户全部存活锁详情(只读,不清理过期残留)。
// 过期(Redis 已删 token)的 token 被跳过,但不从集合移除,
// 以免在 WATCH 事务读取期间改写被监视 key。
func (ls *RedisLockSystem) listLocks(ctx context.Context) ([]*lockEntry, error) {
	client := ls.redis.Client()
	tokens, err := client.SMembers(ctx, ls.tokensKey()).Result()
	if err != nil {
		return nil, err
	}

	entries := make([]*lockEntry, 0, len(tokens))
	for _, token := range tokens {
		entry, err := ls.getLockEntry(ctx, token)
		if err != nil {
			if errors.Is(err, cache.ErrNil) {
				continue // 已过期
			}
			continue
		}
		entries = append(entries, entry)
	}
	return entries, nil
}

// pathCovered 判断指定路径是否被当前用户任意锁覆盖。
func (ls *RedisLockSystem) pathCovered(ctx context.Context, name string, now time.Time) (bool, error) {
	entries, err := ls.listLocks(ctx)
	if err != nil {
		return false, err
	}
	for _, e := range entries {
		if isExpired(e, now) {
			continue
		}
		if lockCovers(e, name) {
			return true, nil
		}
	}
	return false, nil
}

// ============================================================================
// NoopLockSystem — 空锁系统(EnableLock=false 时使用)
// ============================================================================

// NoopLockSystem 是一个空实现的 LockSystem,所有操作均为 no-op。
// 当 WebDAVConfig.EnableLock 为 false 时使用,使 webdav.Handler 正常工作但不实际加锁。
type NoopLockSystem struct{}

// NewNoopLockSystem 创建空锁系统实例。
func NewNoopLockSystem() *NoopLockSystem {
	return &NoopLockSystem{}
}

// Confirm 总是返回成功(无锁)。
func (ls *NoopLockSystem) Confirm(now time.Time, name0, name1 string, conditions ...webdav.Condition) (func(), error) {
	return func() {}, nil
}

// Create 返回一个伪 token,总是成功。
func (ls *NoopLockSystem) Create(now time.Time, details webdav.LockDetails) (string, error) {
	b := make([]byte, 8)
	_, _ = rand.Read(b)
	return "noop-" + hex.EncodeToString(b), nil
}

// Refresh 返回原始 LockDetails,总是成功。
func (ls *NoopLockSystem) Refresh(now time.Time, token string, duration time.Duration) (webdav.LockDetails, error) {
	return webdav.LockDetails{Duration: duration}, nil
}

// Unlock 总是返回成功。
func (ls *NoopLockSystem) Unlock(now time.Time, token string) error {
	return nil
}

// ============================================================================
// 编译期接口断言
// ============================================================================

var (
	_ webdav.LockSystem = (*RedisLockSystem)(nil)
	_ webdav.LockSystem = (*NoopLockSystem)(nil)
)

// slashClean 规范化路径:确保以 "/" 开头,清理多余分隔符。
// 与 golang.org/x/net/webdav 内部的 slashClean 行为一致。
func slashClean(name string) string {
	if name == "" || name[0] != '/' {
		name = "/" + name
	}
	return path.Clean(name)
}
