package tasks

import (
	"context"
	"errors"
	"testing"
	"time"
)

// ============================================================================
// 日志类数据保留清理(性能 #5)
//
// cleanupLogRepo 是局部接口,测试直接实现它 —— 不依赖数据库,
// 重点是"按保留期删 / 多轮循环 / 被取消时收手"这三条行为契约。
// ============================================================================

// fakeLogRepo 记录每次 DeleteOlderThan 的 cutoff 与 limit,按脚本返回删除条数。
type fakeLogRepo struct {
	cutoffs []time.Time
	limits  []int
	script  []int // 每轮返回的删除条数;用完后返回 0
	round   int
	err     error // 非 nil 时 DeleteOlderThan 返回该错误
}

func (f *fakeLogRepo) DeleteOlderThan(_ context.Context, before time.Time, limit int) (int, error) {
	f.cutoffs = append(f.cutoffs, before)
	f.limits = append(f.limits, limit)
	if f.err != nil {
		return 0, f.err
	}
	if f.round >= len(f.script) {
		return 0, nil
	}
	n := f.script[f.round]
	f.round++
	return n, nil
}

// CLEAN-001:按保留天数换算 cutoff,且删除到"取空"为止(多轮循环)。
func TestCleanExpiredSecurityLogs_RetentionCutoff(t *testing.T) {
	repo := &fakeLogRepo{script: []int{logCleanBatch, logCleanBatch, 7}}
	h := NewCleanupHandler(nil, nil, nil, nil, 100, WithSecurityLogRepo(repo))

	now := time.Date(2026, 3, 1, 12, 0, 0, 0, time.UTC)
	n, err := h.cleanExpiredSecurityLogs(context.Background(), now)
	if err != nil {
		t.Fatalf("cleanExpiredSecurityLogs: %v", err)
	}
	if want := 2*logCleanBatch + 7; n != want {
		t.Errorf("deleted: got %d, want %d", n, want)
	}
	// 默认保留 90 天:cutoff = now - 90d。
	wantCutoff := now.AddDate(0, 0, -int(defaultSecurityLogRetentionDays))
	if len(repo.cutoffs) == 0 {
		t.Fatal("DeleteOlderThan 未被调用")
	}
	for i, c := range repo.cutoffs {
		if !c.Equal(wantCutoff) {
			t.Errorf("round %d cutoff: got %v, want %v", i, c, wantCutoff)
		}
	}
	// 日志类表必须用 logCleanBatch,而不是分享/会话的 h.batch(100)。
	for i, l := range repo.limits {
		if l != logCleanBatch {
			t.Errorf("round %d limit: got %d, want %d", i, l, logCleanBatch)
		}
	}
}

// CLEAN-002:未注入 repo 时跳过(返回 0,nil)—— 可选依赖不能变成启动期硬失败。
func TestCleanExpiredSecurityLogs_RepoNotInjected(t *testing.T) {
	h := NewCleanupHandler(nil, nil, nil, nil, 100)
	n, err := h.cleanExpiredSecurityLogs(context.Background(), time.Now())
	if err != nil || n != 0 {
		t.Errorf("got (%d, %v), want (0, nil)", n, err)
	}
	n, err = h.cleanExpiredShareVisits(context.Background(), time.Now())
	if err != nil || n != 0 {
		t.Errorf("share_visits: got (%d, %v), want (0, nil)", n, err)
	}
}

// CLEAN-003:ctx 取消后立即收手并上报已删条数。
// 清理是幂等的,被打断的进度留到下一轮即可 —— 好过空转到 asynq 超时。
func TestCleanByCutoff_StopsOnContextCancel(t *testing.T) {
	repo := &fakeLogRepo{script: []int{logCleanBatch, logCleanBatch, logCleanBatch}}
	h := NewCleanupHandler(nil, nil, nil, nil, 100)

	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	n, err := h.cleanByCutoff(ctx, repo, time.Now(), logCleanBatch)
	if err == nil {
		t.Fatal("ctx 已取消,应返回 error")
	}
	if !errors.Is(err, context.Canceled) {
		t.Errorf("err 应包装 context.Canceled: got %v", err)
	}
	if n != 0 {
		t.Errorf("未执行任何删除时 got %d, want 0", n)
	}
	if len(repo.cutoffs) != 0 {
		t.Errorf("ctx 取消后不应再访问数据库: %d 次调用", len(repo.cutoffs))
	}
}

// CLEAN-004:repo 报错时返回已删条数(PartialCount)+ error,由上层决定重试。
func TestCleanByCutoff_ReturnsPartialCountOnError(t *testing.T) {
	boom := errors.New("db down")
	repo := &fakeLogRepo{script: []int{logCleanBatch, logCleanBatch}, err: boom}
	h := NewCleanupHandler(nil, nil, nil, nil, 100)

	n, err := h.cleanByCutoff(context.Background(), repo, time.Now(), logCleanBatch)
	if !errors.Is(err, boom) {
		t.Fatalf("err: got %v, want %v", err, boom)
	}
	if n != 0 {
		t.Errorf("got %d, want 0(首轮即失败)", n)
	}
}

// CLEAN-005:保留天数可被系统设置覆盖,非法值(<=0)回退默认。
type fakeSetting map[string]int64

func (f fakeSetting) GetInt(key string, def int64) int64 {
	if v, ok := f[key]; ok {
		return v
	}
	return def
}

func TestRetentionDays_SettingOverride(t *testing.T) {
	now := time.Date(2026, 3, 1, 0, 0, 0, 0, time.UTC)

	repo := &fakeLogRepo{script: []int{0}}
	h := NewCleanupHandler(nil, nil, nil, nil, 100,
		WithSecurityLogRepo(repo), WithCleanupSetting(fakeSetting{"SECURITY_LOG_RETENTION_DAYS": 7}))
	if _, err := h.cleanExpiredSecurityLogs(context.Background(), now); err != nil {
		t.Fatalf("cleanExpiredSecurityLogs: %v", err)
	}
	if got, want := repo.cutoffs[0], now.AddDate(0, 0, -7); !got.Equal(want) {
		t.Errorf("cutoff: got %v, want %v(设置覆盖为 7 天)", got, want)
	}

	// 非法值 0 → 回退 90 天默认。
	repo2 := &fakeLogRepo{script: []int{0}}
	h2 := NewCleanupHandler(nil, nil, nil, nil, 100,
		WithSecurityLogRepo(repo2), WithCleanupSetting(fakeSetting{"SECURITY_LOG_RETENTION_DAYS": 0}))
	if _, err := h2.cleanExpiredSecurityLogs(context.Background(), now); err != nil {
		t.Fatalf("cleanExpiredSecurityLogs: %v", err)
	}
	if got, want := repo2.cutoffs[0], now.AddDate(0, 0, -int(defaultSecurityLogRetentionDays)); !got.Equal(want) {
		t.Errorf("cutoff: got %v, want %v(非法值回退默认)", got, want)
	}
}
