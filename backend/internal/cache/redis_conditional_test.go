package cache

import (
	"context"
	"strconv"
	"testing"
	"time"

	"scloud/internal/config"
)

// newTestRedisOrSkip 连接本地 Redis;不可用时跳过(CI 环境没有 Redis)。
func newTestRedisOrSkip(t *testing.T) *Redis {
	t.Helper()
	r, err := NewRedis(config.RedisConfig{Addr: "127.0.0.1:6379"})
	if err != nil {
		t.Skipf("本地 Redis 不可用,跳过: %v", err)
	}
	t.Cleanup(func() { _ = r.Close() })
	return r
}

type versionedValue struct {
	Version int64  `json:"version"`
	Data    string `json:"data"`
}

// TestSetJSONIfVersionAtLeast 验证"按版本原子条件写"的语义。
//
// 重点不在"能不能写",而在"旧版本一定写不进去":先读后写(TOCTOU)在并发下
// 会让两个都读到旧版本号的请求都通过检查,后到达的旧版本仍覆盖新值。
// 这里的并发部分由服务端 Lua 保证,单线程用例至少固定住语义边界。
func TestSetJSONIfVersionAtLeast(t *testing.T) {
	r := newTestRedisOrSkip(t)
	ctx := context.Background()
	key := "test:condwrite:" + strconv.FormatInt(time.Now().UnixNano(), 10)
	t.Cleanup(func() { _, _ = r.Del(ctx, key) })

	readStored := func() versionedValue {
		var v versionedValue
		if err := r.GetJSON(ctx, key, &v); err != nil {
			t.Fatalf("GetJSON failed: %v", err)
		}
		return v
	}

	// 1. 键不存在 → 已存版本按 0 处理,允许写入。
	ok, err := r.SetJSONIfVersionAtLeast(ctx, key, versionedValue{Version: 1, Data: "v1"}, time.Minute, 1)
	if err != nil {
		t.Fatalf("first write failed: %v", err)
	}
	if !ok {
		t.Fatal("首次写入应成功")
	}
	if got := readStored(); got.Version != 1 || got.Data != "v1" {
		t.Fatalf("stored = %+v, want v1", got)
	}

	// 2. 相同版本允许覆盖(>= 语义,重写同一版本是幂等操作)。
	ok, err = r.SetJSONIfVersionAtLeast(ctx, key, versionedValue{Version: 1, Data: "v1-rewrite"}, time.Minute, 1)
	if err != nil || !ok {
		t.Fatalf("equal version write: ok=%v err=%v, want ok=true", ok, err)
	}

	// 3. 无版本信息(<=0)fail-closed 拒绝:无法定序的写入不能覆盖已有值。
	ok, err = r.SetJSONIfVersionAtLeast(ctx, key, versionedValue{Data: "no-version"}, time.Minute, 0)
	if err != nil {
		t.Fatalf("zero version write returned error: %v", err)
	}
	if ok {
		t.Fatal("version <= 0 必须拒绝(fail-closed)")
	}

	// 4. 写入更新的版本成功,且内容确实被替换。
	ok, err = r.SetJSONIfVersionAtLeast(ctx, key, versionedValue{Version: 3, Data: "v3"}, time.Minute, 3)
	if err != nil || !ok {
		t.Fatalf("newer version write: ok=%v err=%v, want ok=true", ok, err)
	}

	// 5. 旧版本被拒绝,且不破坏已存的新版本(核心不变量)。
	ok, err = r.SetJSONIfVersionAtLeast(ctx, key, versionedValue{Version: 2, Data: "stale"}, time.Minute, 2)
	if err != nil {
		t.Fatalf("stale write returned error: %v", err)
	}
	if ok {
		t.Fatal("旧版本写入必须被拒绝")
	}
	if got := readStored(); got.Version != 3 || got.Data != "v3" {
		t.Fatalf("旧版本写入后 stored = %+v, want v3 未被破坏", got)
	}

	// 6. TTL 已设置(避免条件写绕过过期策略)。
	ttl, err := r.TTL(ctx, key)
	if err != nil {
		t.Fatalf("TTL failed: %v", err)
	}
	if ttl <= 0 || ttl > time.Minute {
		t.Fatalf("TTL = %v, want (0, 1m]", ttl)
	}
}

// TestSetJSONIfVersionAtLeast_NonJSONStored 已存值不是合法 JSON 时按版本 0 处理。
func TestSetJSONIfVersionAtLeast_NonJSONStored(t *testing.T) {
	r := newTestRedisOrSkip(t)
	ctx := context.Background()
	key := "test:condwrite-nonjson:" + strconv.FormatInt(time.Now().UnixNano(), 10)
	t.Cleanup(func() { _, _ = r.Del(ctx, key) })

	if err := r.Set(ctx, key, "this-is-not-json", time.Minute); err != nil {
		t.Fatalf("seed raw value failed: %v", err)
	}

	ok, err := r.SetJSONIfVersionAtLeast(ctx, key, versionedValue{Version: 7, Data: "v7"}, time.Minute, 7)
	if err != nil || !ok {
		t.Fatalf("write over non-JSON value: ok=%v err=%v, want ok=true", ok, err)
	}
	var got versionedValue
	if err := r.GetJSON(ctx, key, &got); err != nil {
		t.Fatalf("GetJSON failed: %v", err)
	}
	if got.Version != 7 {
		t.Fatalf("stored version = %d, want 7", got.Version)
	}
}

// TestDecayCounter 验证"衰减且不小于 0"的语义。
//
// 关键不变量:① 不能衰减成负数(否则调用方可提前存下无限额度);
// ② 衰减到 0 必须删键而不是留 0 —— 写入侧 IncrWithTTL 只在首次创建时设 TTL,
// 留一个 0 值键会让后续递增跳过 EXPIRE,计数键失去 TTL 永久驻留;
// ③ 不延长 TTL(KEEPTTL)。
func TestDecayCounter(t *testing.T) {
	r := newTestRedisOrSkip(t)
	ctx := context.Background()
	key := "test:decay:" + strconv.FormatInt(time.Now().UnixNano(), 10)
	t.Cleanup(func() { _, _ = r.Del(ctx, key) })

	// 播种一个计数 10、TTL 60s。
	n, err := r.IncrWithTTL(ctx, key, time.Minute)
	if err != nil || n != 1 {
		t.Fatalf("seed: n=%d err=%v", n, err)
	}
	for i := 0; i < 9; i++ {
		if _, err := r.IncrBy(ctx, key, 1); err != nil {
			t.Fatalf("incr failed: %v", err)
		}
	}

	// 衰减 3 → 剩 7。
	after, err := r.DecayCounter(ctx, key, 3)
	if err != nil || after != 7 {
		t.Fatalf("decay 3: after=%d err=%v, want 7", after, err)
	}

	// 键仍存在且 TTL 未被延长(<= 60s)。
	ttl, err := r.TTL(ctx, key)
	if err != nil {
		t.Fatalf("TTL failed: %v", err)
	}
	if ttl <= 0 || ttl > time.Minute {
		t.Fatalf("TTL after decay = %v, want (0, 1m]", ttl)
	}

	// 一次性衰减超过剩余值 → 归零并删键(不留 0 值)。
	after, err = r.DecayCounter(ctx, key, 100)
	if err != nil || after != 0 {
		t.Fatalf("decay past zero: after=%d err=%v, want 0", after, err)
	}
	exists, err := r.Exists(ctx, key)
	if err != nil {
		t.Fatalf("Exists failed: %v", err)
	}
	if exists {
		t.Fatal("衰减到 0 后键必须被删除(否则后续递增会跳过 EXPIRE)")
	}

	// 对不存在的键衰减:返回 0 且不创建键(更不能创建负值)。
	after, err = r.DecayCounter(ctx, key, 5)
	if err != nil || after != 0 {
		t.Fatalf("decay missing key: after=%d err=%v, want 0", after, err)
	}
	exists, _ = r.Exists(ctx, key)
	if exists {
		t.Fatal("对不存在的键衰减不应创建键")
	}
}
