package tasks

import (
	"context"
	"fmt"
	"time"

	"github.com/hibiken/asynq"
	"go.uber.org/zap"

	"scloud/internal/config"
	"scloud/internal/pkg/logger"
	taskdefs "scloud/internal/tasks/tasks"
)

// =============================================================================
// 队列定义
// =============================================================================

// 队列名常量。按业务重要性划分三档,权重见 queueWeights。
//
//   - QueueCritical: 安全相关(病毒扫描),最高优先级,不允许被普通任务饿死。
//   - QueueDefault:  用户可感知的常规异步任务(缩略图、转码)。
//   - QueueLow:      后台维护类任务(cleanup、org_sync),可延迟执行。
const (
	QueueCritical = "critical"
	QueueDefault  = "default"
	QueueLow      = "low"
)

// queueWeights 各队列处理权重。asynq 按权重比例轮询非空队列,
// 6:3:1 表示三队列均非空时,critical/default/low 分别约处理 60%/30%/10%。
var queueWeights = map[string]int{
	QueueCritical: 6,
	QueueDefault:  3,
	QueueLow:      1,
}

// maxRetryDelay 重试退避上限。
const maxRetryDelay = 10 * time.Minute

// retryDelayFunc 计算任务失败后的重试延迟:指数退避(2^n 秒),上限 10 分钟。
// 相比 asynq 默认的 (n^4 + 15 + 随机抖动) 秒,本实现增长更平缓且封顶,
// 避免长时间故障时重试被推迟到数小时之后。
func retryDelayFunc(n int, _ error, _ *asynq.Task) time.Duration {
	if n < 1 {
		n = 1
	}
	shift := uint(n)
	if shift > 32 { // 防御性上限,避免移位溢出
		shift = 32
	}
	d := time.Duration(1<<shift) * time.Second
	if d <= 0 || d > maxRetryDelay {
		return maxRetryDelay
	}
	return d
}

// =============================================================================
// Server 封装
// =============================================================================

// Server 封装 asynq.Server,负责启动 worker 进程处理任务。
//
// 由 cmd/scloud 主进程创建:加载 config → 初始化 Server → 注册 Handlers → Start。
// 大规模部署可独立 cmd/scloud-worker 进程,只跑 worker 不接 HTTP。
type Server struct {
	server *asynq.Server
}

// ServerHandlers 聚合全部任务 Handler,供 SetupMux 注册。
//
// 各字段类型为 asynq.Handler 接口,nil 表示不注册该任务(跳过)。
// 由调用方创建各 Handler 实例后传入。
type ServerHandlers struct {
	Thumbnail asynq.Handler // 缩略图生成 Handler,可为 nil
	Transcode asynq.Handler // 媒体转码 Handler,可为 nil
	VirusScan asynq.Handler // 病毒扫描 Handler,可为 nil
	Cleanup   asynq.Handler // 定时清理 Handler,可为 nil
	OrgSync   asynq.Handler // 组织同步 Handler,可为 nil
}

// NewServer 创建 asynq Server。
//
// 参数:
//   - redisCfg:    Redis 连接配置
//   - concurrency: worker 并发数(<=0 时取默认 10)
func NewServer(redisCfg config.RedisConfig, concurrency int) *Server {
	if concurrency <= 0 {
		concurrency = 10
	}

	srv := asynq.NewServer(
		asynq.RedisClientOpt{
			Addr:     redisCfg.Addr,
			Password: redisCfg.Password,
			DB:       redisCfg.DB,
		},
		asynq.Config{
			Concurrency: concurrency,
			// 三档队列:critical(安全)/default(常规)/low(后台维护)。
			Queues: queueWeights,
			// 重试退避:指数增长并封顶,避免长故障期重试被无限推迟。
			RetryDelayFunc: retryDelayFunc,
			// 优雅关闭:等待进行中任务完成的最长时间(超过则强制中止)。
			ShutdownTimeout: 5 * time.Minute,
			// 任务耗尽重试次数后的错误处理器。
			ErrorHandler: asynq.ErrorHandlerFunc(func(ctx context.Context, t *asynq.Task, err error) {
				// 该回调在"是否重试"判定之前触发(见 asynq processor.handleFailedMessage),
				// 因此不能一律记成 permanent failed —— 那会把仍在指数退避重试的任务
				// 误报为终态,排障时极易误导。asynq 的终态条件是 retried >= Retry,
				// 与下面用 GetMaxRetry 判断的一致。
				retried, _ := asynq.GetRetryCount(ctx)
				maxRetry, _ := asynq.GetMaxRetry(ctx)
				fields := []zap.Field{
					zap.String("type", t.Type()),
					zap.Int("retry_count", retried),
					zap.Int("max_retry", maxRetry),
					zap.Error(err),
				}
				if retried >= maxRetry {
					logger.Error("tasks: task failed permanently (retry exhausted)", fields...)
					return
				}
				logger.Warn("tasks: task failed, will retry", fields...)
			}),
		},
	)

	return &Server{server: srv}
}

// SetupMux 创建 ServeMux 并注册所有非 nil 的 Handler。
//
// 返回的 *asynq.ServeMux 可传给 Start 方法。
// nil Handler 表示不注册该任务类型(如未启用转码功能)。
func (s *Server) SetupMux(handlers *ServerHandlers) *asynq.ServeMux {
	mux := asynq.NewServeMux()

	if handlers.Thumbnail != nil {
		mux.Handle(taskdefs.ThumbnailTaskType, handlers.Thumbnail)
	}
	if handlers.Transcode != nil {
		mux.Handle(taskdefs.TranscodeTaskType, handlers.Transcode)
	}
	if handlers.VirusScan != nil {
		mux.Handle(taskdefs.VirusScanTaskType, handlers.VirusScan)
	}
	if handlers.Cleanup != nil {
		mux.Handle(taskdefs.CleanupTaskType, handlers.Cleanup)
	}
	if handlers.OrgSync != nil {
		mux.Handle(taskdefs.OrgSyncTaskType, handlers.OrgSync)
	}

	return mux
}

// Start 非阻塞启动 asynq Server,开始处理任务。
//
// 使用 Start 而非 Run(Run 会阻塞并接管信号),适合嵌入主进程。
// 主进程自行管理信号 → 调 Shutdown 优雅关闭。
func (s *Server) Start(mux *asynq.ServeMux) error {
	if err := s.server.Start(mux); err != nil {
		return fmt.Errorf("tasks: server start: %w", err)
	}
	return nil
}

// Shutdown 优雅关闭 asynq Server,等待进行中的任务完成。
func (s *Server) Shutdown() {
	s.server.Shutdown()
}
