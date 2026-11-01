// Package tasks 封装 asynq(Redis 任务队列)的 Client / Server / Scheduler,
// 为 SCloud 后端提供异步任务能力。
//
// - client.go:   asynq Client 封装,供 service 层投递任务。
// - server.go:   asynq Server 封装,注册 worker handler。
// - scheduler.go: asynq Scheduler 封装,注册周期性定时任务。
//
// 具体任务类型与 Handler 定义在子包 internal/tasks/tasks 中,
// 本包通过别名 taskdefs 引用。
package tasks

import (
	"context"
	"encoding/json"
	"fmt"
	"time"

	"github.com/hibiken/asynq"

	"scloud/internal/config"
	taskdefs "scloud/internal/tasks/tasks"
)

// =============================================================================
// 任务超时策略
// =============================================================================

// 为什么每个任务都必须显式设置 asynq.Timeout:
// asynq 的默认超时是 30 分钟(defaultTimeout),超时会取消传给 handler 的 ctx。
// 而转码/视频抽帧 handler 内部各自声明了 2 小时的内层超时
// (transcodeTimeout / videoThumbTimeout),外层 30 分钟意味着**内层永远等不到**:
// 大视频刚跑到一半就被外层取消,反复重试后进入失败归档 —— 表现为"转码功能时好时坏"。
//
// 分层职责:内层超时负责杀 ffmpeg 等子进程并给出明确错误,外层超时只做兜底,
// 因此外层必须比内层留出余量。
const (
	// thumbnailTaskTimeout 缩略图任务(内层视频抽帧 2h)的外层兜底。
	thumbnailTaskTimeout = 2*time.Hour + 30*time.Minute
	// transcodeTaskTimeout 转码任务(内层 transcodeTimeout=2h)的外层兜底。
	transcodeTaskTimeout = 2*time.Hour + 30*time.Minute
	// virusScanTaskTimeout ClamAV INSTREAM 扫描上限(与原有 30 分钟量级一致,现为显式声明)。
	virusScanTaskTimeout = 30 * time.Minute
	// cleanupTaskTimeout 清理任务逐条处理会话/孤儿分片,积压时耗时较长。
	cleanupTaskTimeout = time.Hour
	// orgSyncTaskTimeout LDAP/SCIM 全量同步(逐页拉取并写库)。
	orgSyncTaskTimeout = time.Hour
)

// =============================================================================
// Client 封装
// =============================================================================

// Client 封装 asynq.Client,提供类型安全的任务投递方法。
//
// 由 cmd/scloud 主进程创建,注入到 service 层使用。
// 各 Enqueue* 方法将负载序列化为 JSON,创建 asynq.Task 并投递到 Redis 队列。
// 失败重试由 asynq 内置指数退避处理;调用方可通过 opts 覆盖默认选项。
type Client struct {
	client *asynq.Client
}

// NewClient 创建 asynq Client。
//
// 内部使用 asynq.RedisClientOpt 连接 Redis,与 Server / Scheduler 共享同一 Redis 实例。
func NewClient(redisCfg config.RedisConfig) *Client {
	client := asynq.NewClient(asynq.RedisClientOpt{
		Addr:     redisCfg.Addr,
		Password: redisCfg.Password,
		DB:       redisCfg.DB,
	})
	return &Client{client: client}
}

// Close 关闭 asynq Client 连接。
func (c *Client) Close() error {
	if c.client != nil {
		return c.client.Close()
	}
	return nil
}

// =============================================================================
// 任务投递方法
// =============================================================================

// EnqueueThumbnail 投递缩略图生成任务。
//
// 队列: default(常规用户可感知任务)。
// 默认 MaxRetry=3(缩略图失败不影响主流程)、Timeout=thumbnailTaskTimeout。
// 调用方传入的 opts 在最后,可覆盖任一项(asynq 后置选项生效)。
func (c *Client) EnqueueThumbnail(ctx context.Context, p taskdefs.ThumbnailPayload, opts ...asynq.Option) error {
	return c.enqueue(ctx, taskdefs.ThumbnailTaskType, p,
		append([]asynq.Option{
			asynq.Queue(QueueDefault),
			asynq.MaxRetry(3),
			asynq.Timeout(thumbnailTaskTimeout),
		}, opts...)...,
	)
}

// EnqueueTranscode 投递媒体转码任务。
//
// 队列: default(常规用户可感知任务)。
// 默认 MaxRetry=3(转码为可选功能,失败不影响主流程)、Timeout=transcodeTaskTimeout。
func (c *Client) EnqueueTranscode(ctx context.Context, p taskdefs.TranscodePayload, opts ...asynq.Option) error {
	return c.enqueue(ctx, taskdefs.TranscodeTaskType, p,
		append([]asynq.Option{
			asynq.Queue(QueueDefault),
			asynq.MaxRetry(3),
			asynq.Timeout(transcodeTaskTimeout),
		}, opts...)...,
	)
}

// EnqueueVirusScan 投递病毒扫描任务。
//
// 队列: critical(安全相关,最高优先级)。
// 默认 MaxRetry=5(安全相关,适当重试)、Timeout=virusScanTaskTimeout。
func (c *Client) EnqueueVirusScan(ctx context.Context, p taskdefs.VirusScanPayload, opts ...asynq.Option) error {
	return c.enqueue(ctx, taskdefs.VirusScanTaskType, p,
		append([]asynq.Option{
			asynq.Queue(QueueCritical),
			asynq.MaxRetry(5),
			asynq.Timeout(virusScanTaskTimeout),
		}, opts...)...,
	)
}

// EnqueueCleanup 投递定时清理任务。
//
// 队列: low(后台维护类,可延迟执行)。
// 默认 MaxRetry=5(清理失败下次重试)、Timeout=cleanupTaskTimeout。
// 清理任务通常由 Scheduler 周期性投递,也可手动调用。
func (c *Client) EnqueueCleanup(ctx context.Context, opts ...asynq.Option) error {
	return c.enqueue(ctx, taskdefs.CleanupTaskType, taskdefs.CleanupPayload{},
		append([]asynq.Option{
			asynq.Queue(QueueLow),
			asynq.MaxRetry(5),
			asynq.Timeout(cleanupTaskTimeout),
		}, opts...)...,
	)
}

// EnqueueOrgSync 投递组织架构同步任务。
//
// 队列: low(后台维护类,可延迟执行)。
// 默认 MaxRetry=3(同步失败下次定时再跑)、Timeout=orgSyncTaskTimeout。
func (c *Client) EnqueueOrgSync(ctx context.Context, p taskdefs.OrgSyncPayload, opts ...asynq.Option) error {
	return c.enqueue(ctx, taskdefs.OrgSyncTaskType, p,
		append([]asynq.Option{
			asynq.Queue(QueueLow),
			asynq.MaxRetry(3),
			asynq.Timeout(orgSyncTaskTimeout),
		}, opts...)...,
	)
}

// =============================================================================
// 内部方法
// =============================================================================

// enqueue 序列化负载、创建 Task 并投递到 Redis 队列。
func (c *Client) enqueue(ctx context.Context, taskType string, payload any, opts ...asynq.Option) error {
	data, err := json.Marshal(payload)
	if err != nil {
		return fmt.Errorf("tasks: marshal payload for %s: %w", taskType, err)
	}
	task := asynq.NewTask(taskType, data, opts...)
	if _, err := c.client.EnqueueContext(ctx, task); err != nil {
		return fmt.Errorf("tasks: enqueue %s: %w", taskType, err)
	}
	return nil
}
