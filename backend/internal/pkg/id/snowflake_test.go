package id

import (
	"errors"
	"sync"
	"testing"
)

// ID-001: 合法 workerID
func TestNewSnowflake_ValidWorkerID(t *testing.T) {
	s, err := NewSnowflake(100)
	if err != nil {
		t.Fatalf("NewSnowflake(100) failed: %v", err)
	}
	if s == nil {
		t.Error("expected non-nil Snowflake")
	}
}

// ID-002: 负 workerID
func TestNewSnowflake_NegativeWorkerID(t *testing.T) {
	s, err := NewSnowflake(-1)
	if !errors.Is(err, ErrWorkerIDOutOfRange) {
		t.Errorf("expected ErrWorkerIDOutOfRange, got %v", err)
	}
	if s != nil {
		t.Error("expected nil Snowflake")
	}
}

// ID-003: 超限 workerID
func TestNewSnowflake_TooLargeWorkerID(t *testing.T) {
	s, err := NewSnowflake(1024)
	if !errors.Is(err, ErrWorkerIDOutOfRange) {
		t.Errorf("expected ErrWorkerIDOutOfRange, got %v", err)
	}
	if s != nil {
		t.Error("expected nil Snowflake")
	}
}

// ID-004: 连续生成 10000 个 ID 不重复
func TestNextID_Uniqueness(t *testing.T) {
	s, err := NewSnowflake(1)
	if err != nil {
		t.Fatal(err)
	}
	seen := make(map[int64]struct{}, 10000)
	for i := 0; i < 10000; i++ {
		id, err := s.NextID()
		if err != nil {
			t.Fatalf("NextID[%d] failed: %v", i, err)
		}
		if _, ok := seen[id]; ok {
			t.Fatalf("duplicate ID %d at index %d", id, i)
		}
		seen[id] = struct{}{}
	}
}

// ID-005: ID 单调递增
func TestNextID_Monotonic(t *testing.T) {
	s, err := NewSnowflake(2)
	if err != nil {
		t.Fatal(err)
	}
	var prev int64
	for i := 0; i < 100; i++ {
		id, err := s.NextID()
		if err != nil {
			t.Fatalf("NextID[%d] failed: %v", i, err)
		}
		if id <= prev {
			t.Fatalf("ID not monotonic: id=%d prev=%d at index %d", id, prev, i)
		}
		prev = id
	}
}

// ID-006: ID 结构正确性
func TestNextID_Structure(t *testing.T) {
	const workerID = int64(42)
	s, err := NewSnowflake(workerID)
	if err != nil {
		t.Fatal(err)
	}
	id, err := s.NextID()
	if err != nil {
		t.Fatalf("NextID failed: %v", err)
	}

	// 拆解 ID
	seq := id & maxSequence
	wid := (id >> workerIDShift) & maxWorkerID
	ts := (id >> timeShift) + epoch

	if wid != workerID {
		t.Errorf("workerID: got %d, want %d", wid, workerID)
	}
	if seq < 0 || seq > maxSequence {
		t.Errorf("seq out of range: %d", seq)
	}
	if ts <= 0 {
		t.Errorf("timestamp should be positive: %d", ts)
	}
}

// ID-007: 并发安全
func TestNextID_ConcurrentSafe(t *testing.T) {
	s, err := NewSnowflake(3)
	if err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	const goroutines = 100
	const perGoroutine = 100
	results := make(chan int64, goroutines*perGoroutine)

	for i := 0; i < goroutines; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for j := 0; j < perGoroutine; j++ {
				id, err := s.NextID()
				if err != nil {
					t.Errorf("NextID failed: %v", err)
					return
				}
				results <- id
			}
		}()
	}
	wg.Wait()
	close(results)

	seen := make(map[int64]struct{}, goroutines*perGoroutine)
	for id := range results {
		if _, ok := seen[id]; ok {
			t.Fatalf("duplicate ID in concurrent test: %d", id)
		}
		seen[id] = struct{}{}
	}
	if len(seen) != goroutines*perGoroutine {
		t.Errorf("expected %d unique IDs, got %d", goroutines*perGoroutine, len(seen))
	}
}

// ID-008: 未初始化调用 Next()
func TestNext_NotInitialized(t *testing.T) {
	// 确保默认生成器为 nil（通过新测试进程状态）
	// 由于全局状态可能被其他测试初始化，我们检查 ErrNotInitialized
	// 在并发测试后 defaultNode 可能已被设置，所以我们在一个全新的测试中
	// 先重置 defaultNode
	defaultMu.Lock()
	defaultNode = nil
	defaultMu.Unlock()

	id, err := Next()
	if !errors.Is(err, ErrNotInitialized) {
		t.Errorf("expected ErrNotInitialized, got %v (id=%d)", err, id)
	}
}

// ID-009: 初始化后正常生成
func TestInit_AndNext(t *testing.T) {
	if err := Init(1); err != nil {
		t.Fatalf("Init failed: %v", err)
	}
	id, err := Next()
	if err != nil {
		t.Fatalf("Next failed: %v", err)
	}
	if id <= 0 {
		t.Errorf("expected positive ID, got %d", id)
	}
}

// ID-010: 时钟回拨检测
func TestNextID_ClockBackward(t *testing.T) {
	s, err := NewSnowflake(5)
	if err != nil {
		t.Fatal(err)
	}
	// 先生成一个 ID 设置 lastTS
	_, err = s.NextID()
	if err != nil {
		t.Fatalf("first NextID failed: %v", err)
	}
	// 手动将 lastTS 设为未来值模拟时钟回拨
	s.mu.Lock()
	s.lastTS = s.lastTS + 10000 // 将 lastTS 推到未来
	s.mu.Unlock()

	_, err = s.NextID()
	if !errors.Is(err, ErrClockMovedBackward) {
		t.Errorf("expected ErrClockMovedBackward, got %v", err)
	}
}
