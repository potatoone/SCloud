package service

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"go.uber.org/zap"

	"scloud/internal/models"
	"scloud/internal/pkg/logger"
)

// ============================================================================
// 手动触发清理(运维缺口)。
//
// cleanup 任务此前**只能**等 cron(每 6 小时一轮):改写 SECURITY_LOG_RETENTION_DAYS
// 后想立刻回收、或磁盘告警想马上清孤儿分片,除了手写 SQL 没有任何入口。
// EnqueueCleanup 有 API 但无调用方 —— 本文件把它变成一个受控的管理端点。
//
// 三条必须守住的边界(否则"手动触发"会变成新的故障源):
//  1. **互斥**:同一时刻只允许一轮,重复点击不会叠加出一堆并发 DELETE;
//  2. **有预算**:请求要么在一个时间窗内跑完,要么带着"部分完成"的结论返回,
//     绝不能让一个管理端点无限期占住连接;
//  3. **可审计**:谁来触发的、删了多少、有没有失败,必须落到安全日志 ——
//     删除类操作没有审计等于没有发生过。
// ============================================================================

// ErrCleanupInProgress 已有清理在运行(或上一轮的锁还没到 TTL)。
var ErrCleanupInProgress = errors.New("maintenance: cleanup already running")

const (
	// cleanupLockKey 互斥锁键。
	cleanupLockKey = "maintenance:cleanup:lock"
	// defaultCleanupBudget 单轮手动清理的默认时间预算。
	defaultCleanupBudget = 30 * time.Second
	// maxCleanupBudget 预算上限:再大就成了"用 HTTP 请求跑批处理"。
	maxCleanupBudget = 5 * time.Minute
	// cleanupLockGrace 锁 TTL 相对预算的宽限:进程被杀时靠 TTL 自动释放,
	// 否则运维要点 TTL 那么久才能重试。
	cleanupLockGrace = 10 * time.Second
)

// CleanupReport 一次清理运行的结果。
//
// 与 tasks 层的 CleanupResult 一一对应,但定义在 service 层:服务层不反向依赖
// 任务层,转换由 main.go 的适配器完成(与 TaskDispatcher 同样的做法)。
type CleanupReport struct {
	Shares       int      `json:"shares"`
	Orphans      int      `json:"orphans"`
	Sessions     int      `json:"sessions"`
	SecurityLogs int      `json:"securityLogs"`
	ShareVisits  int      `json:"shareVisits"`
	Failed       []string `json:"failed,omitempty"`
	// Interrupted 为 true 表示没在预算内跑完:计数是**部分完成**的结果,
	// 剩余数据下一轮继续(清理幂等),调用方应据此提示"可再次触发"。
	Interrupted bool  `json:"interrupted"`
	DurationMS  int64 `json:"durationMs"`
}

// CleanupRunner 立即执行一次完整清理的能力(由 internal/tasks 的 CleanupHandler 提供)。
type CleanupRunner interface {
	RunCleanup(ctx context.Context) (CleanupReport, error)
}

// CleanupLocker 跨实例的互斥锁(由 cache.Redis 提供 SetNX 语义)。
type CleanupLocker interface {
	TryLock(ctx context.Context, key string, ttl time.Duration) (bool, error)
	Unlock(ctx context.Context, key string) error
}

// cleanupAuditWriter 安全日志写入。
type cleanupAuditWriter interface {
	Create(ctx context.Context, log *models.SecurityLog) error
}

// CleanupOperator 触发者身份(用于审计)。
type CleanupOperator struct {
	UserID   int64
	Username string
	IP       string
	UA       string
}

// MaintenanceService 系统维护类操作:当前只有手动清理。
type MaintenanceService struct {
	runner     CleanupRunner
	locker     CleanupLocker
	secLog     cleanupAuditWriter
	budget     time.Duration
	usernameOf func(ctx context.Context, userID int64) string // 可选
}

// SetUsernameResolver 注入用户名解析(可选)。
//
// UserID 才是权威信息,username 只是让日志可读:解析失败既不该阻塞清理,
// 也不该让它出现在错误处理路径上。
func (s *MaintenanceService) SetUsernameResolver(fn func(ctx context.Context, userID int64) string) {
	s.usernameOf = fn
}

// NewMaintenanceService 创建维护服务。
//
// 参数:
//   - runner: 真正执行清理的实现(未注入时 RunCleanupNow 返回错误而非静默成功)
//   - locker: 互斥锁实现
//   - secLog: 安全日志仓储(可选,为 nil 时不写审计)
//   - budget: 单轮时间预算,<=0 取默认 30s,超过 maxCleanupBudget 取上限
func NewMaintenanceService(runner CleanupRunner, locker CleanupLocker, secLog cleanupAuditWriter, budget time.Duration) *MaintenanceService {
	if budget <= 0 {
		budget = defaultCleanupBudget
	}
	if budget > maxCleanupBudget {
		budget = maxCleanupBudget
	}
	return &MaintenanceService{runner: runner, locker: locker, secLog: secLog, budget: budget}
}

// RunCleanupNow 立即执行一次清理。
//
// 错误语义:
//   - ErrCleanupInProgress:已有清理在跑 → 调用方应返回 409
//   - 其它 error:取锁失败(Redis 不可用等)→ 500,**不**在拿不到锁的情况下开跑
//   - 子任务自身失败不返回 error,而是记进 report.Failed —— 清理各子任务互不相干,
//     一条失败不该让操作者看不到其余四条的结果。
func (s *MaintenanceService) RunCleanupNow(ctx context.Context, op CleanupOperator) (CleanupReport, error) {
	if s.runner == nil {
		return CleanupReport{}, errors.New("maintenance: cleanup runner not configured")
	}

	ttl := s.budget + cleanupLockGrace
	held, err := s.locker.TryLock(ctx, cleanupLockKey, ttl)
	if err != nil {
		return CleanupReport{}, fmt.Errorf("maintenance: acquire cleanup lock: %w", err)
	}
	if !held {
		return CleanupReport{}, ErrCleanupInProgress
	}
	// Unlock 用独立 ctx:主 ctx 已到期时也要把锁放掉。
	defer func() { _ = s.locker.Unlock(context.Background(), cleanupLockKey) }()

	runCtx, cancel := context.WithTimeout(ctx, s.budget)
	defer cancel()

	if op.Username == "" && s.usernameOf != nil {
		op.Username = s.usernameOf(ctx, op.UserID)
	}

	start := time.Now()
	report, runErr := s.runner.RunCleanup(runCtx)
	report.DurationMS = time.Since(start).Milliseconds()
	if errors.Is(runCtx.Err(), context.DeadlineExceeded) {
		report.Interrupted = true
	}
	// 先审计再返回:runner 报错时同样要留下痕迹(清理已经部分发生)。
	s.audit(op, report, runErr)
	return report, runErr
}

// audit 写安全日志。删除类操作没有审计等于没有发生过 —— 事后追问"日志怎么少了
// 两百万条"时,这两行是唯一能自证清白的材料。
func (s *MaintenanceService) audit(op CleanupOperator, report CleanupReport, runErr error) {
	if s.secLog == nil {
		return
	}
	status := "success"
	detail := fmt.Sprintf(
		"shares=%d orphans=%d sessions=%d securityLogs=%d shareVisits=%d interrupted=%t durationMs=%d",
		report.Shares, report.Orphans, report.Sessions,
		report.SecurityLogs, report.ShareVisits, report.Interrupted, report.DurationMS,
	)
	if runErr != nil {
		status = "failed"
		detail += " err=" + runErr.Error()
	}
	if len(report.Failed) > 0 {
		status = "failed"
		detail += " failedTasks=" + strings.Join(report.Failed, ",")
	}

	entry := &models.SecurityLog{
		UserID:   op.UserID,
		Username: op.Username,
		Action:   "system_cleanup",
		Resource: "system/maintenance",
		Detail:   detail,
		IP:       op.IP,
		UA:       op.UA,
		Status:   status,
	}
	// 审计失败不该掩盖已经完成的清理:记录日志后继续。
	if err := s.secLog.Create(context.Background(), entry); err != nil {
		logger.Warn("maintenance: write cleanup audit failed", zap.Error(err))
	}
}
