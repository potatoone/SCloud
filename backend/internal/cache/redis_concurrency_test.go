package cache

import (
	"context"
	"strconv"
	"sync"
	"testing"
	"time"
)

// ============================================================================
// 并发用例:给 `go test -race` 一点真正可测的东西。
//
// 现状:全仓此前只有 `pkg/id` 的 TestNextID_ConcurrentSafe 真的起 goroutine,
// 而生产里这些缓存计数器是被 N 个请求并发打的 —— 单线程用例只能固定语义,
// 固定不了"并发下是否仍然成立"。race job 若只有一条并发用例,覆盖到的面太窄:
// 它跑绿只能说明那一处没问题。
//
// 这里的两条断言都是**确定性**的(不依赖时序),所以既能被 race 检测,
// 又不会变成 flaky:
//   - INCR 是原子的 → N 个 goroutine 各加 M 次,结果必须恰好 N*M(少一个就是丢更新);
//   - DecayCounter 是 Lua 原子读改写 → 结果必须恰好 max(0, 初值-总衰减),
//     **且任何时刻都不能为负**(为负等于给攻击者预存"无限信用",K7 的防线就破了)。
// ============================================================================

// runConcurrent 起 n 个 goroutine 并发执行 fn,等待全部返回。
func runConcurrent(n int, fn func()) {
	var wg sync.WaitGroup
	wg.Add(n)
	for i := 0; i < n; i++ {
		go func() {
			defer wg.Done()
			fn()
		}()
	}
	wg.Wait()
}

// CACHE-CONC-001:并发自增不丢更新。
func TestIncrWithTTL_Concurrent(t *testing.T) {
	r := newTestRedisOrSkip(t)
	ctx := context.Background()
	key := "test:concr:incr:" + strconv.FormatInt(time.Now().UnixNano(), 10)
	t.Cleanup(func() { _, _ = r.Del(ctx, key) })

	const goroutines, perGoroutine = 32, 20
	runConcurrent(goroutines, func() {
		for i := 0; i < perGoroutine; i++ {
			if _, err := r.IncrWithTTL(ctx, key, time.Minute); err != nil {
				t.Errorf("IncrWithTTL: %v", err)
				return
			}
		}
	})

	got, err := r.Get(ctx, key)
	if err != nil {
		t.Fatalf("Get: %v", err)
	}
	if want := strconv.Itoa(goroutines * perGoroutine); got != want {
		t.Errorf("并发自增结果 = %s, want %s(丢更新说明 INCR 不是原子执行)", got, want)
	}
}

// CACHE-CONC-002:并发衰减既不丢减量,也不会减成负数。
func TestDecayCounter_Concurrent(t *testing.T) {
	r := newTestRedisOrSkip(t)
	ctx := context.Background()
	key := "test:concr:decay:" + strconv.FormatInt(time.Now().UnixNano(), 10)
	t.Cleanup(func() { _, _ = r.Del(ctx, key) })

	const start int64 = 100
	const goroutines, perGoroutine = 32, 3 // 共 96 次衰减 → 期望剩 4
	if _, err := r.IncrWithTTL(ctx, key, time.Minute); err != nil {
		t.Fatalf("seed: %v", err)
	}
	if err := r.Set(ctx, key, start, time.Minute); err != nil {
		t.Fatalf("Set: %v", err)
	}

	// 每次衰减后立刻读回:负数必须一次都不出现(不只是最终结果不能为负)。
	var mu sync.Mutex
	var negatives int
	runConcurrent(goroutines, func() {
		for i := 0; i < perGoroutine; i++ {
			n, err := r.DecayCounter(ctx, key, 1)
			if err != nil {
				t.Errorf("DecayCounter: %v", err)
				return
			}
			mu.Lock()
			if n < 0 {
				negatives++
			}
			mu.Unlock()
		}
	})

	if negatives != 0 {
		t.Errorf("DecayCounter 返回负值 %d 次 —— 负计数等于预存信用,K7 的 IP 维度防线失效", negatives)
	}
	got, err := r.Get(ctx, key)
	if err != nil {
		t.Fatalf("Get: %v", err)
	}
	if want := strconv.FormatInt(start-goroutines*perGoroutine, 10); got != want {
		t.Errorf("并发衰减结果 = %s, want %s(丢减量说明读改写不是原子的)", got, want)
	}
}

// CACHE-CONC-003:并发读写同一个客户端(连接池被多 goroutine 共用)不报错。
// 这条主要喂给 -race:客户端自身若有共享可变状态,这里是最容易暴露的地方。
func TestRedisClient_SharedAcrossGoroutines(t *testing.T) {
	r := newTestRedisOrSkip(t)
	ctx := context.Background()
	base := "test:concr:shared:" + strconv.FormatInt(time.Now().UnixNano(), 10) + ":"

	const goroutines = 24
	runConcurrent(goroutines, func() {
		key := base + strconv.Itoa(int(time.Now().UnixNano()%int64(goroutines)))
		if _, err := r.IncrWithTTL(ctx, key, time.Minute); err != nil {
			t.Errorf("IncrWithTTL: %v", err)
			return
		}
		if _, err := r.DecayCounter(ctx, key, 1); err != nil {
			t.Errorf("DecayCounter: %v", err)
			return
		}
	})

	// 确保连接仍可用(并发误共享底层连接会在这里表现为 closed / EOF)
	if err := r.client.Ping(ctx).Err(); err != nil {
		t.Errorf("并发使用后 Ping 失败: %v", err)
	}
}
