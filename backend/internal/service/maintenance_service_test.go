package service

import (
	"context"
	"errors"
	"testing"
	"time"

	"scloud/internal/models"
)

// ============================================================================
// 手动触发清理(MAINT-xxx)
//
// 不连 Redis / 不连库:锁、runner、审计写入都是接口,用 fake 钉住行为契约。
// 重点不是"能不能跑",而是三条边界:互斥、有预算、可审计。
// ============================================================================

type fakeCleanupRunner struct {
	report CleanupReport
	err    error
	// block 用于模拟"跑得比预算久",触发 ctx 到期
	block time.Duration
	calls int
	// 记录收到的 ctx
	ctxErrAtStart error
}

func (f *fakeCleanupRunner) RunCleanup(ctx context.Context) (CleanupReport, error) {
	f.calls++
	f.ctxErrAtStart = ctx.Err()
	if f.block > 0 {
		select {
		case <-time.After(f.block):
		case <-ctx.Done():
		}
	}
	rep := f.report
	if errors.Is(ctx.Err(), context.DeadlineExceeded) {
		rep.Interrupted = true
	}
	return rep, f.err
}

type fakeCleanupLocker struct {
	held    bool // TryLock 返回值
	err     error
	acquire int
	release int
	lastTTL time.Duration
}

func (f *fakeCleanupLocker) TryLock(_ context.Context, _ string, ttl time.Duration) (bool, error) {
	f.acquire++
	f.lastTTL = ttl
	if f.err != nil {
		return false, f.err
	}
	if f.held {
		return false, nil
	}
	f.held = true
	return true, nil
}

func (f *fakeCleanupLocker) Unlock(_ context.Context, _ string) error {
	f.release++
	f.held = false
	return nil
}

type fakeSecLogWriter struct {
	entries []*models.SecurityLog
}

func (f *fakeSecLogWriter) Create(_ context.Context, log *models.SecurityLog) error {
	f.entries = append(f.entries, log)
	return nil
}

// MAINT-001:拿到锁 → 执行 + 释放锁 + 审计。
func TestRunCleanupNow_AcquiresLockAndAudits(t *testing.T) {
	runner := &fakeCleanupRunner{report: CleanupReport{Shares: 3, SecurityLogs: 120}}
	locker := &fakeCleanupLocker{}
	audit := &fakeSecLogWriter{}
	svc := NewMaintenanceService(runner, locker, audit, 5*time.Second)

	rep, err := svc.RunCleanupNow(context.Background(), CleanupOperator{UserID: 7, Username: "ops"})
	if err != nil {
		t.Fatalf("RunCleanupNow: %v", err)
	}
	if runner.calls != 1 {
		t.Errorf("runner 调用次数: got %d, want 1", runner.calls)
	}
	if rep.Shares != 3 || rep.SecurityLogs != 120 {
		t.Errorf("report = %+v, want shares=3 securityLogs=120", rep)
	}
	if locker.acquire != 1 || locker.release != 1 {
		t.Errorf("锁 acquire/release = %d/%d, want 1/1", locker.acquire, locker.release)
	}
	// TTL 必须比预算长,否则进程被杀后运维要干等锁过期
	if locker.lastTTL <= 5*time.Second {
		t.Errorf("锁 TTL = %v,应大于预算 5s(多留出宽限)", locker.lastTTL)
	}
	if len(audit.entries) != 1 {
		t.Fatalf("审计条目数: got %d, want 1", len(audit.entries))
	}
	e := audit.entries[0]
	if e.Action != "system_cleanup" || e.UserID != 7 || e.Status != "success" {
		t.Errorf("审计条目 = %+v, want action=system_cleanup user=7 status=success", e)
	}
	if e.Detail == "" {
		t.Error("审计 detail 为空:删了多少必须可追溯")
	}
}

// MAINT-002:已有清理在跑 → 返回 ErrCleanupInProgress,且**绝不开跑**。
func TestRunCleanupNow_RejectsWhenAlreadyRunning(t *testing.T) {
	runner := &fakeCleanupRunner{}
	locker := &fakeCleanupLocker{held: true}
	audit := &fakeSecLogWriter{}
	svc := NewMaintenanceService(runner, locker, audit, 0)

	_, err := svc.RunCleanupNow(context.Background(), CleanupOperator{UserID: 1})
	if !errors.Is(err, ErrCleanupInProgress) {
		t.Fatalf("err = %v, want ErrCleanupInProgress", err)
	}
	if runner.calls != 0 {
		t.Errorf("拿不到锁时 runner 被调用了 %d 次 —— 并发清理正是要防的", runner.calls)
	}
	if locker.release != 0 {
		t.Errorf("未持有锁却释放了 %d 次(会误删别人的锁)", locker.release)
	}
}

// MAINT-003:取锁失败(Redis 不可用)→ 报错,不开跑。
func TestRunCleanupNow_LockErrorPropagates(t *testing.T) {
	boom := errors.New("redis down")
	runner := &fakeCleanupRunner{}
	svc := NewMaintenanceService(runner, &fakeCleanupLocker{err: boom}, &fakeSecLogWriter{}, 0)

	if _, err := svc.RunCleanupNow(context.Background(), CleanupOperator{}); !errors.Is(err, boom) {
		t.Fatalf("err = %v, want %v", err, boom)
	}
	if runner.calls != 0 {
		t.Error("取锁失败不应开跑")
	}
}

// MAINT-004:预算到期 → 标记 Interrupted 而不是报错/无限期挂着。
func TestRunCleanupNow_MarksInterruptedOnBudgetExceeded(t *testing.T) {
	runner := &fakeCleanupRunner{block: 300 * time.Millisecond, report: CleanupReport{Sessions: 5}}
	svc := NewMaintenanceService(runner, &fakeCleanupLocker{}, &fakeSecLogWriter{}, 20*time.Millisecond)

	rep, err := svc.RunCleanupNow(context.Background(), CleanupOperator{UserID: 9})
	if err != nil {
		t.Fatalf("预算到期不应返回 error: %v", err)
	}
	if !rep.Interrupted {
		t.Error("预算内没跑完,Interrupted 应为 true")
	}
	if rep.Sessions != 5 {
		t.Errorf("部分结果丢失: got %d, want 5", rep.Sessions)
	}
}

// MAINT-005:runner 未注入 → 报错,而不是返回一个"看起来成功"的空报告。
func TestRunCleanupNow_NoRunner(t *testing.T) {
	svc := NewMaintenanceService(nil, &fakeCleanupLocker{}, &fakeSecLogWriter{}, 0)
	if _, err := svc.RunCleanupNow(context.Background(), CleanupOperator{}); err == nil {
		t.Fatal("runner 未注入时应返回 error")
	}
}

// MAINT-006:预算 > 上限时被夹住 —— 管理端点不能变成"用 HTTP 跑批处理"。
func TestNewMaintenanceService_ClampsBudget(t *testing.T) {
	svc := NewMaintenanceService(&fakeCleanupRunner{}, &fakeCleanupLocker{}, nil, 10*time.Minute)
	if svc.budget != maxCleanupBudget {
		t.Errorf("budget = %v, want %v", svc.budget, maxCleanupBudget)
	}
	svc2 := NewMaintenanceService(&fakeCleanupRunner{}, &fakeCleanupLocker{}, nil, 0)
	if svc2.budget != defaultCleanupBudget {
		t.Errorf("budget = %v, want %v", svc2.budget, defaultCleanupBudget)
	}
}

// MAINT-007:用户名可选解析 —— 解析不到也不阻塞清理(UserID 才是权威)。
func TestRunCleanupNow_ResolvesUsername(t *testing.T) {
	audit := &fakeSecLogWriter{}
	svc := NewMaintenanceService(&fakeCleanupRunner{}, &fakeCleanupLocker{}, audit, 0)
	svc.SetUsernameResolver(func(_ context.Context, id int64) string {
		if id == 42 {
			return "alice"
		}
		return ""
	})

	if _, err := svc.RunCleanupNow(context.Background(), CleanupOperator{UserID: 42}); err != nil {
		t.Fatalf("RunCleanupNow: %v", err)
	}
	if len(audit.entries) != 1 || audit.entries[0].Username != "alice" {
		t.Errorf("审计未带上解析出的用户名: %+v", audit.entries)
	}

	// 解析不到也要能继续(UserID 是权威信息)
	if _, err := svc.RunCleanupNow(context.Background(), CleanupOperator{UserID: 99}); err != nil {
		t.Fatalf("用户名解析不到不应阻塞清理: %v", err)
	}
}

// MAINT-008:子任务失败 → 进 Failed 且审计状态为 failed,但不吞掉已删的计数。
func TestRunCleanupNow_SubTaskFailureReflectedInReport(t *testing.T) {
	runner := &fakeCleanupRunner{report: CleanupReport{
		Shares: 1,
		Failed: []string{"security_logs"},
	}}
	audit := &fakeSecLogWriter{}
	svc := NewMaintenanceService(runner, &fakeCleanupLocker{}, audit, 0)

	rep, err := svc.RunCleanupNow(context.Background(), CleanupOperator{UserID: 3})
	if err != nil {
		t.Fatalf("子任务失败不应淹没成功部分的报告: %v", err)
	}
	if rep.Shares != 1 || len(rep.Failed) != 1 {
		t.Errorf("report = %+v, want shares=1 failed=[security_logs]", rep)
	}
	if audit.entries[0].Status != "failed" {
		t.Errorf("审计状态 = %s, want failed", audit.entries[0].Status)
	}
}
