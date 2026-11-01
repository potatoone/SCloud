// Package indexsignal 提供主进程向独立索引进程(scloud-indexer)广播
// "某路径子树的索引文档已过期"的最小信号机制。
//
// 为什么需要它:索引增量同步按 updated_at/deleted_at 拉取节点变化,但有几类
// 变更**不会**体现在这两个时间戳上 ——
//   - ACL 变更(授权/撤权/收窄):不写任何节点行,但文档的 groupIds/userIds 已失真;
//   - 目录重命名/移动:子树路径经 `UPDATE ... path = ? || SUBSTR(...)` 批量改写,
//     是裸 SQL,不触发 GORM 的 updated_at 自动更新;
//   - (部分)权限收窄后文档若不刷新,索引搜索会把无权用户仍然算作可见。
//
// 若不处理,上述变更要等"该节点下次被修改"或人工全量重建才会在索引中生效。
//
// 机制取舍:Redis LIST 而非 DB 表 —— 信号允许丢失(Redis 清空/宕机时退化回
// "等节点变更或全量重建",与引入本机制前的行为一致),不值得为它建表与迁移;
// 而路径重同步是幂等的,重复入队/丢失入队都只会影响生效时延,不会产生错误结果。
//
// 队列元素是**子树根路径**(不含节点 ID):ACL 变更与重命名都天然是子树语义。
// 队列用 LTRIM 封顶(maxQueueLen),极端风暴下丢弃最旧条目 —— 保新弃旧,
// 因为新条目大概率覆盖了旧条目的子树(如连续两次重命名同一目录)。
package indexsignal

import (
	"context"
	"strings"

	"scloud/internal/cache"
	"scloud/internal/pkg/logger"

	"go.uber.org/zap"
)

// queueKey 脏子树队列的 Redis key。仅由本包与 indexer 包(消费端)使用,
// 命名遵循 cache/keys.go 的 scloud:<category>:<identifier> 规范。
const queueKey = "scloud:indexer:dirty_paths"

// maxQueueLen 队列长度上界。超出即裁掉最旧条目(见包注释的取舍说明)。
const maxQueueLen = 1000

// MarkSubtree 把一个子树根路径标记为"索引待重同步"。
//
// 语义说明:
//   - rootPath 应为规范化的绝对路径(与 sc_nodes.path 同一口径);
//   - redis 为 nil(无缓存模式)时静默跳过 —— 索引进程此时也无法工作,
//     信号没有接收方;
//   - 信号是尽力而为的优化,不能让权限校验、重命名等主流程因它失败;
//   - 但 Redis 瞬时抖动不应直接丢信号:LPush 失败后做有限次重试,
//     提高 ACL/重命名变更最终落到索引的概率(修复"indexsignal 失败不重投")。
func MarkSubtree(ctx context.Context, redis *cache.Redis, rootPath string) {
	if redis == nil || rootPath == "" {
		return
	}
	const maxAttempts = 3
	var lastErr error
	for attempt := 1; attempt <= maxAttempts; attempt++ {
		if err := redis.LPush(ctx, queueKey, rootPath); err != nil {
			lastErr = err
			continue
		}
		// 封顶:保留最新的 maxQueueLen 条(LPush 队头是新元素)。
		// 裁剪失败不致命:队列无界增长只影响 Redis 内存,下轮 Drain 会清空。
		if err := redis.LTrim(ctx, queueKey, 0, maxQueueLen-1); err != nil {
			logger.Warn("indexsignal: trim queue failed", zap.Error(err))
		}
		return
	}
	if lastErr != nil {
		logger.Warn("indexsignal: mark subtree failed after retries",
			zap.String("path", rootPath), zap.Int("attempts", maxAttempts), zap.Error(lastErr))
	}
}

// DrainSubtrees 取出并清空整个脏子树队列(供 indexer 消费端每轮调用)。
// LRANGE + DEL 非原子:极端情况下,取出与清空之间新入队的路径可能被 DEL 一起
// 丢掉,或旧路径被重复投递 —— 两者都只影响生效时延,重同步幂等,可接受。
func DrainSubtrees(ctx context.Context, redis *cache.Redis) []string {
	if redis == nil {
		return nil
	}
	paths, err := redis.LRange(ctx, queueKey, 0, -1)
	if err != nil {
		logger.Warn("indexsignal: drain queue failed", zap.Error(err))
		return nil
	}
	if _, err := redis.Del(ctx, queueKey); err != nil {
		logger.Warn("indexsignal: clear queue failed", zap.Error(err))
		// 清空失败:返回已读到的路径继续处理;队列里残留的会在下一轮重复
		// 处理(幂等),不会丢。
	}
	out := make([]string, 0, len(paths))
	for _, p := range paths {
		p = strings.TrimSpace(p)
		if p != "" {
			out = append(out, p)
		}
	}
	return out
}
