// Package cache 的 Redis 客户端封装。
//
// 基于 github.com/redis/go-redis/v9,提供 Get/Set/Del/Exists/Expire 等基础操作,
// 以及 GetJSON/SetJSON 便捷方法用于结构化数据缓存。
// 所有 key 构造应使用 keys.go 中的常量与函数,避免硬编码。
package cache

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/redis/go-redis/v9"

	"scloud/internal/config"
)

// ErrNil 表示 key 不存在,等价于 redis.Nil。
var ErrNil = redis.Nil

// Redis 封装 go-redis 客户端,提供基础缓存操作。
type Redis struct {
	client *redis.Client
}

// Redis 连接重试参数。
const (
	connectRetries       = 3
	connectRetryInterval = 2 * time.Second
	connectTimeout       = 5 * time.Second
)

// NewRedis 创建 Redis 客户端并测试连接。
//
// 重要:Redis 是 SCloud 的核心依赖——会话、登录/验证码失败限流、权限缓存、
// WebDAV 锁、上传会话 bitmap、异步任务队列均依赖它。本层不提供“无缓存降级”
// 模式:缓存方法不做 nil 接收者兜底,调用方(auth/permission/share 等)对
// *Redis 的处理也并不一致,静默降级会让认证与限流逻辑失效,存在安全风险。
//
// 因此连接失败时重试 connectRetries 次(间隔 connectRetryInterval),仍失败
// 则返回错误,由调用方终止进程。多实例部署下不存在进程内降级语义。
func NewRedis(cfg config.RedisConfig) (*Redis, error) {
	client := redis.NewClient(&redis.Options{
		Addr:     cfg.Addr,
		Password: cfg.Password,
		DB:       cfg.DB,
	})

	var lastErr error
	for attempt := 1; attempt <= connectRetries; attempt++ {
		ctx, cancel := context.WithTimeout(context.Background(), connectTimeout)
		pingErr := client.Ping(ctx).Err()
		cancel()

		if pingErr == nil {
			return &Redis{client: client}, nil
		}
		lastErr = pingErr
		if attempt < connectRetries {
			time.Sleep(connectRetryInterval)
		}
	}

	_ = client.Close()
	return nil, fmt.Errorf("cache: 连接 Redis 失败(已重试 %d 次): %w", connectRetries, lastErr)
}

// Client 返回底层 redis.Client,供需要高级操作的场景使用。
func (r *Redis) Client() *redis.Client {
	return r.client
}

// Close 关闭 Redis 连接。
func (r *Redis) Close() error {
	if err := r.client.Close(); err != nil {
		return fmt.Errorf("cache: 关闭 Redis 连接失败: %w", err)
	}
	return nil
}

// ---- 基础字符串操作 ----

// Get 获取 key 对应的字符串值。
// key 不存在时返回 ErrNil。
func (r *Redis) Get(ctx context.Context, key string) (string, error) {
	val, err := r.client.Get(ctx, key).Result()
	if err != nil {
		if errors.Is(err, redis.Nil) {
			return "", ErrNil
		}
		return "", fmt.Errorf("cache: Get %s 失败: %w", key, err)
	}
	return val, nil
}

// Set 设置 key 的值为 value,并设置过期时间 ttl(0 表示永不过期)。
func (r *Redis) Set(ctx context.Context, key string, value any, ttl time.Duration) error {
	if err := r.client.Set(ctx, key, value, ttl).Err(); err != nil {
		return fmt.Errorf("cache: Set %s 失败: %w", key, err)
	}
	return nil
}

// Del 删除一个或多个 key,返回删除的数量。
func (r *Redis) Del(ctx context.Context, keys ...string) (int64, error) {
	if len(keys) == 0 {
		return 0, nil
	}
	n, err := r.client.Del(ctx, keys...).Result()
	if err != nil {
		return 0, fmt.Errorf("cache: Del 失败: %w", err)
	}
	return n, nil
}

// Exists 判断 key 是否存在。
func (r *Redis) Exists(ctx context.Context, key string) (bool, error) {
	n, err := r.client.Exists(ctx, key).Result()
	if err != nil {
		return false, fmt.Errorf("cache: Exists %s 失败: %w", key, err)
	}
	return n > 0, nil
}

// Expire 为已存在的 key 设置过期时间。
func (r *Redis) Expire(ctx context.Context, key string, ttl time.Duration) error {
	ok, err := r.client.Expire(ctx, key, ttl).Result()
	if err != nil {
		return fmt.Errorf("cache: Expire %s 失败: %w", key, err)
	}
	if !ok {
		return fmt.Errorf("cache: Expire %s 失败: key 不存在", key)
	}
	return nil
}

// ---- TTL 查询 ----

// TTL 返回 key 的剩余过期时间。
// key 不存在或无过期时间时返回 -1 或 -2。
func (r *Redis) TTL(ctx context.Context, key string) (time.Duration, error) {
	d, err := r.client.TTL(ctx, key).Result()
	if err != nil {
		return 0, fmt.Errorf("cache: TTL %s 失败: %w", key, err)
	}
	return d, nil
}

// ---- 计数器操作 ----

// Incr 将 key 的值递增 1,返回递增后的值。
// 若 key 不存在则先初始化为 0 再递增。
func (r *Redis) Incr(ctx context.Context, key string) (int64, error) {
	n, err := r.client.Incr(ctx, key).Result()
	if err != nil {
		return 0, fmt.Errorf("cache: Incr %s 失败: %w", key, err)
	}
	return n, nil
}

// IncrBy 将 key 的值递增 delta,返回递增后的值。
func (r *Redis) IncrBy(ctx context.Context, key string, delta int64) (int64, error) {
	n, err := r.client.IncrBy(ctx, key, delta).Result()
	if err != nil {
		return 0, fmt.Errorf("cache: IncrBy %s 失败: %w", key, err)
	}
	return n, nil
}

// incrWithTTLScript 在服务端原子完成"递增 + 首次创建时设置 TTL"。
//
// 为什么必须单条脚本:先 Incr 再 Expire 是两次往返,中间发生进程崩溃、
// 连接断开或 Redis 抖动时,计数 key 会失去 TTL 永久驻留 —— 失败锁定计数
// 永不重置,对应账号/IP 被永久判定为已锁定(不可自愈,需人工 DEL)。
var incrWithTTLScript = redis.NewScript(`
local n = redis.call('INCR', KEYS[1])
if n == 1 then
  redis.call('EXPIRE', KEYS[1], ARGV[1])
end
return n
`)

// IncrWithTTL 原子递增计数,并在 key 首次创建时设置过期时间。
// ttl 小于 1 秒时按 1 秒处理(EXPIRE 0 会立即删除 key,违背调用方语义)。
func (r *Redis) IncrWithTTL(ctx context.Context, key string, ttl time.Duration) (int64, error) {
	secs := int64(ttl.Seconds())
	if secs < 1 {
		secs = 1
	}
	n, err := incrWithTTLScript.Run(ctx, r.client, []string{key}, secs).Int64()
	if err != nil {
		return 0, fmt.Errorf("cache: IncrWithTTL %s 失败: %w", key, err)
	}
	return n, nil
}

// setJSONIfVersionAtLeastScript 在服务端单条脚本内完成"按版本比较 + 写入"。
//
// 为什么必须单条脚本:先 GET 读已存版本、比较后再 SET,是典型的 TOCTOU ——
// 两个并发写请求可能都读到同一个旧版本号并都通过检查,后到达的旧版本仍然
// 覆盖新值,调用方以为"已防住旧写覆盖",实际没有。比较与写入必须在服务端
// 原子完成,客户端侧没有任何等效手段。
//
// 语义:
//   - version <= 0(调用方未提供定序信息) → fail-closed 拒绝,返回 0;
//   - 已存值缺失 / 不是合法 JSON / 无 version 字段 → 已存版本按 0 处理,允许写;
//   - version < 已存版本 → 拒绝(返回 0);version >= 已存版本 → 写入并返回 1。
var setJSONIfVersionAtLeastScript = redis.NewScript(`
local incoming = tonumber(ARGV[1]) or 0
if incoming <= 0 then
  return 0
end
local cur = redis.call('GET', KEYS[1])
if cur then
  local ok, obj = pcall(cjson.decode, cur)
  if ok and type(obj) == 'table' then
    local stored = tonumber(obj.version) or 0
    if incoming < stored then
      return 0
    end
  end
end
redis.call('SET', KEYS[1], ARGV[2], 'EX', ARGV[3])
return 1
`)

// SetJSONIfVersionAtLeast 原子地写入 JSON,仅当 version 不小于已存值的 version 字段。
//
// 适用场景:"迟到的旧写入不得覆盖更新的写入"这类需要定序的并发写,如 office
// 协作快照的房间销毁写与重建读重叠。value 必须是可序列化为 JSON 的对象,
// 且带有 version 字段(数字),否则已存版本无法被识别。
//
// 返回是否真正写入;version <= 0 时直接返回 false(fail-closed)。
func (r *Redis) SetJSONIfVersionAtLeast(ctx context.Context, key string, value any, ttl time.Duration, version int64) (bool, error) {
	data, err := json.Marshal(value)
	if err != nil {
		return false, fmt.Errorf("cache: SetJSONIfVersionAtLeast %s 序列化失败: %w", key, err)
	}
	secs := int64(ttl.Seconds())
	if secs < 1 {
		secs = 1
	}
	n, err := setJSONIfVersionAtLeastScript.Run(ctx, r.client, []string{key}, version, string(data), secs).Int64()
	if err != nil {
		return false, fmt.Errorf("cache: SetJSONIfVersionAtLeast %s 失败: %w", key, err)
	}
	return n == 1, nil
}

// decayCounterScript 原子地把计数器减去 delta,且不小于 0。
//
// 为什么必须是单条脚本:读-改-写分离时,两个并发的衰减可能读到同一个值并都
// 写回,衰减量丢失(表现为衰减比预期慢)。
// 为什么不能直接用 DECRBY:Redis 对不存在的键执行 DECRBY 会得到负数并落库,
// 于是一次次"成功"就能把计数压成任意负数 —— 相当于让调用方提前存下无限额度,
// 之后随便涨都不会触发阈值。
// 衰减到 0 时删键而不是留 0:写入侧(IncrWithTTL)只在首次创建时设 TTL,
// 留一个 0 值键会让后续递增跳过 EXPIRE,计数键失去 TTL 永久驻留。
var decayCounterScript = redis.NewScript(`
local v = tonumber(redis.call('GET', KEYS[1]) or '0')
if v <= 0 then
  return 0
end
local d = v - tonumber(ARGV[1])
if d <= 0 then
  redis.call('DEL', KEYS[1])
  return 0
end
redis.call('SET', KEYS[1], d, 'KEEPTTL')
return d
`)

// DecayCounter 原子地把 key 的计数减少 delta(不小于 0),返回衰减后的值。
// 衰减到 0 时删除 key;key 不存在时返回 0 且不创建 key。
// 保留原 TTL(KEEPTTL):衰减不应延长计数窗口。
func (r *Redis) DecayCounter(ctx context.Context, key string, delta int64) (int64, error) {
	n, err := decayCounterScript.Run(ctx, r.client, []string{key}, delta).Int64()
	if err != nil {
		return 0, fmt.Errorf("cache: DecayCounter %s 失败: %w", key, err)
	}
	return n, nil
}

// Decr 将 key 的值递减 1,返回递减后的值。
func (r *Redis) Decr(ctx context.Context, key string) (int64, error) {
	n, err := r.client.Decr(ctx, key).Result()
	if err != nil {
		return 0, fmt.Errorf("cache: Decr %s 失败: %w", key, err)
	}
	return n, nil
}

// ---- JSON 便捷操作 ----

// GetJSON 获取 key 对应的 JSON 值并反序列化到 out。
// key 不存在时返回 ErrNil。
func (r *Redis) GetJSON(ctx context.Context, key string, out any) error {
	val, err := r.Get(ctx, key)
	if err != nil {
		return err
	}
	if err := json.Unmarshal([]byte(val), out); err != nil {
		return fmt.Errorf("cache: GetJSON %s 反序列化失败: %w", key, err)
	}
	return nil
}

// SetJSON 将 value 序列化为 JSON 并存入 key,设置过期时间 ttl。
func (r *Redis) SetJSON(ctx context.Context, key string, value any, ttl time.Duration) error {
	data, err := json.Marshal(value)
	if err != nil {
		return fmt.Errorf("cache: SetJSON %s 序列化失败: %w", key, err)
	}
	return r.Set(ctx, key, string(data), ttl)
}

// ---- 批量操作 ----

// MGet 批量获取多个 key 的值,返回值切片中不存在的 key 对应位置为空字符串。
func (r *Redis) MGet(ctx context.Context, keys ...string) ([]string, error) {
	if len(keys) == 0 {
		return nil, nil
	}
	vals, err := r.client.MGet(ctx, keys...).Result()
	if err != nil {
		return nil, fmt.Errorf("cache: MGet 失败: %w", err)
	}
	result := make([]string, len(vals))
	for i, v := range vals {
		if v != nil {
			if s, ok := v.(string); ok {
				result[i] = s
			}
		}
	}
	return result, nil
}

// MSet 批量设置 key-value 对,ttl 为统一过期时间(0 表示永不过期)。
// pairs 长度必须为偶数:[key1, val1, key2, val2, ...]。
func (r *Redis) MSet(ctx context.Context, ttl time.Duration, pairs ...any) error {
	if len(pairs) == 0 {
		return nil
	}
	if len(pairs)%2 != 0 {
		return fmt.Errorf("cache: MSet pairs 长度必须为偶数,实际 %d", len(pairs))
	}

	pipe := r.client.Pipeline()
	for i := 0; i < len(pairs); i += 2 {
		key, ok := pairs[i].(string)
		if !ok {
			return fmt.Errorf("cache: MSet 第 %d 个参数不是 string 类型", i)
		}
		pipe.Set(ctx, key, pairs[i+1], ttl)
	}
	if _, err := pipe.Exec(ctx); err != nil {
		return fmt.Errorf("cache: MSet 失败: %w", err)
	}
	return nil
}

// ---- 原子操作 ----

// SetNX 仅在 key 不存在时设置 value,设置成功返回 true。
func (r *Redis) SetNX(ctx context.Context, key string, value any, ttl time.Duration) (bool, error) {
	ok, err := r.client.SetNX(ctx, key, value, ttl).Result()
	if err != nil {
		return false, fmt.Errorf("cache: SetNX %s 失败: %w", key, err)
	}
	return ok, nil
}

// ---- 列表 ----

// LPush 从列表头部写入一个元素。
// Redis 列表对单 key 而言是原子的,多个生产者并发写入不会互相覆盖。
func (r *Redis) LPush(ctx context.Context, key string, value any) error {
	if err := r.client.LPush(ctx, key, value).Err(); err != nil {
		return fmt.Errorf("cache: LPush %s 失败: %w", key, err)
	}
	return nil
}

// LTrim 把列表裁剪为 [start, stop] 区间(0 为队头),用于限制队列长度上界。
func (r *Redis) LTrim(ctx context.Context, key string, start, stop int64) error {
	if err := r.client.LTrim(ctx, key, start, stop).Err(); err != nil {
		return fmt.Errorf("cache: LTrim %s 失败: %w", key, err)
	}
	return nil
}

// LRange 返回列表 [start, stop] 区间的元素(0 -1 即全部),列表不存在时返回空切片。
func (r *Redis) LRange(ctx context.Context, key string, start, stop int64) ([]string, error) {
	vals, err := r.client.LRange(ctx, key, start, stop).Result()
	if err != nil {
		return nil, fmt.Errorf("cache: LRange %s 失败: %w", key, err)
	}
	return vals, nil
}

// ---- 模式删除 ----

// patternDelBatch 是 SCAN 每轮建议返回的 key 数量,同时用作批量 Del 的分批大小。
const patternDelBatch = 100

// DeleteByPattern 删除所有匹配 pattern 的 key,返回删除数量。
//
// 用 SCAN 游标而非 KEYS:KEYS 会遍历整个键空间并在执行期间阻塞 Redis 单线程,
// 键空间有几十万条时足以让全部依赖 Redis 的功能(会话、限流、锁)一起卡住。
// SCAN 分批返回、期间可服务其他命令,代价是"边扫边删"期间新写入的匹配 key
// 可能不被本次删除覆盖——调用方需接受这一弱保证,或在删除后依赖 TTL 兜底。
func (r *Redis) DeleteByPattern(ctx context.Context, pattern string) (int64, error) {
	var (
		total int64
		batch = make([]string, 0, patternDelBatch)
	)

	iter := r.client.Scan(ctx, 0, pattern, patternDelBatch).Iterator()
	for iter.Next(ctx) {
		batch = append(batch, iter.Val())
		if len(batch) >= patternDelBatch {
			n, err := r.Del(ctx, batch...)
			if err != nil {
				return total, err
			}
			total += n
			batch = batch[:0]
		}
	}
	if err := iter.Err(); err != nil {
		return total, fmt.Errorf("cache: DeleteByPattern %s 扫描失败: %w", pattern, err)
	}

	if len(batch) > 0 {
		n, err := r.Del(ctx, batch...)
		if err != nil {
			return total, err
		}
		total += n
	}
	return total, nil
}
