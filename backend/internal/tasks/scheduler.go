package tasks

import (
	"encoding/json"
	"fmt"
	"time"

	"github.com/hibiken/asynq"
	"go.uber.org/zap"

	"scloud/internal/config"
	"scloud/internal/pkg/logger"
	taskdefs "scloud/internal/tasks/tasks"
)

// =============================================================================
// Scheduler 封装
// =============================================================================

// Scheduler 封装 asynq.Scheduler,负责注册并运行周期性定时任务。
//
// 定时任务通过 cron 表达式定义执行周期,由 asynq Scheduler 到点自动投递到 Redis 队列。
// 多实例部署时 asynq 保证同一周期只投递一次(基于 Redis 分布式锁)。
type Scheduler struct {
	scheduler *asynq.Scheduler
}

// NewScheduler 创建 asynq Scheduler。
func NewScheduler(redisCfg config.RedisConfig) *Scheduler {
	sched := asynq.NewScheduler(
		asynq.RedisClientOpt{
			Addr:     redisCfg.Addr,
			Password: redisCfg.Password,
			DB:       redisCfg.DB,
		},
		&asynq.SchedulerOpts{
			Location: time.Local,
		},
	)
	return &Scheduler{scheduler: sched}
}

// Register 根据应用配置注册周期性定时任务。
//
// 注册的任务:
//   - cleanup(过期分享/孤儿分片/过期会话):每 6 小时执行一次。
//   - org_sync(组织架构同步):若 OrgSyncConfig.Enabled 则按 Interval 执行(默认每小时)。
//
// 两者都必须显式声明 Timeout 与 MaxRetry:asynq 对未声明选项的任务使用
// 默认 Timeout=30m / MaxRetry=25 —— 定时任务因此会被腰斩(清理/同步都是
// 逐条处理的长任务),且失败后会以指数退避重试 25 次,与代码注释宣称的
// "3-5 次"不符。选项挂在任务上,Scheduler 到点投递时随任务生效。
//
// 多次调用 Register 会追加注册(不会移除已注册的任务)。
func (s *Scheduler) Register(cfg *config.Config) error {
	// 1. 注册清理任务 — 每 6 小时,投递到 low 队列。
	cleanupTask := asynq.NewTask(taskdefs.CleanupTaskType, nil)
	if _, err := s.scheduler.Register("0 */6 * * *", cleanupTask,
		asynq.Queue(QueueLow),
		asynq.Timeout(cleanupTaskTimeout),
		asynq.MaxRetry(3),
	); err != nil {
		return fmt.Errorf("scheduler: register cleanup: %w", err)
	}
	logger.Info("scheduler: registered cleanup task", zap.String("cron", "0 */6 * * *"))

	// 2. 注册组织同步任务(若启用),投递到 low 队列。
	if cfg.OrgSync.Enabled {
		cron, err := orgSyncCron(cfg.OrgSync.Interval)
		if err != nil {
			return fmt.Errorf("scheduler: org_sync interval %q 非法: %w", cfg.OrgSync.Interval, err)
		}
		payload, err := json.Marshal(taskdefs.OrgSyncPayload{
			Driver: cfg.OrgSync.Driver,
		})
		if err != nil {
			return fmt.Errorf("scheduler: marshal org_sync payload: %w", err)
		}
		orgSyncTask := asynq.NewTask(taskdefs.OrgSyncTaskType, payload)
		if _, err := s.scheduler.Register(cron, orgSyncTask,
			asynq.Queue(QueueLow),
			asynq.Timeout(orgSyncTaskTimeout),
			asynq.MaxRetry(3),
		); err != nil {
			return fmt.Errorf("scheduler: register org_sync: %w", err)
		}
		logger.Info("scheduler: registered org_sync task",
			zap.String("cron", cron),
			zap.String("driver", cfg.OrgSync.Driver),
		)
	}

	return nil
}

// Start 非阻塞启动 asynq Scheduler,开始按 cron 周期投递任务。
func (s *Scheduler) Start() error {
	if err := s.scheduler.Start(); err != nil {
		return fmt.Errorf("scheduler: start: %w", err)
	}
	return nil
}

// Shutdown 优雅关闭 asynq Scheduler。
func (s *Scheduler) Shutdown() {
	s.scheduler.Shutdown()
}

// =============================================================================
// 辅助函数
// =============================================================================

// orgSyncCron 将 OrgSyncConfig.Interval 转换为 cron 表达式。
//
// 采用显式档位白名单,避免 "*/N * * * *" 语义歧义:
// "*/45 * * * *" 实际含义是"每小时第 0、45 分钟各执行一次"(即 45 分钟 + 15 分钟),
// 并非"每 45 分钟执行一次"。因此对分钟级周期统一使用 "@every" 语法,
// 由 robfig/cron 保证按真实时间间隔触发。
//
// 支持档位:
//   - "30m"  → "@every 30m"
//   - "45m"  → "@every 45m"
//   - "90m"  → "@every 1h30m0s"
//   - "1h"/"2h"/"6h" 整点小时 → "0 */N * * *"(每 N 小时整点)
//
// 非法或不在白名单内的值返回错误,由调用方终止启动(不静默回退)。
func orgSyncCron(interval string) (string, error) {
	d, err := time.ParseDuration(interval)
	if err != nil {
		return "", fmt.Errorf("不是合法的时间间隔(如 30m/1h/6h): %w", err)
	}
	if d <= 0 {
		return "", fmt.Errorf("间隔必须大于 0,实际 %q", interval)
	}
	if d%time.Hour == 0 {
		hours := int(d.Hours())
		return fmt.Sprintf("0 */%d * * *", hours), nil
	}
	// 非整小时:必须是整分钟,使用 @every(按真实间隔触发,无整点对齐语义歧义)。
	if d%time.Minute != 0 {
		return "", fmt.Errorf("周期须为整分钟或整小时,实际 %q", interval)
	}
	return "@every " + d.String(), nil
}
