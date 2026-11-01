package stats

import (
	"context"
	"time"

	"scloud/internal/pkg/logger"
	"scloud/internal/repository"

	"go.uber.org/zap"
)

// SystemStats 系统全局统计结果。
//
// JSON tag 使用 camelCase,与全仓 handler/前端类型(admin-types.ts SystemStats)
// 的口径一致。此前这里是 snake_case,而前端 client 无键名转换,导致管理后台
// 六张统计卡片全部显示 0(R8 P1-1)。
type SystemStats struct {
	TotalUsers      int64 `json:"totalUsers"`
	ActiveUsers     int64 `json:"activeUsers"`
	TotalFiles      int64 `json:"totalFiles"`
	TotalDirs       int64 `json:"totalDirs"`
	TotalUsedBytes  int64 `json:"totalUsedBytes"`
	RecycleBytes    int64 `json:"recycleBytes"`
	RecycleCount    int64 `json:"recycleCount"`
	VersionBytes    int64 `json:"versionBytes"`
	VersionCount    int64 `json:"versionCount"`
	ActiveShares    int64 `json:"activeShares"`
	StorageBackends int64 `json:"storageBackends"`
}

// activeUsersWindow 活跃用户统计窗口:近 7 天有成功登录即视为活跃
// (与前端卡片"活跃用户数(近 7 天)"口径一致)。
const activeUsersWindow = 7 * 24 * time.Hour

// SystemStatsCollector 系统全局统计收集器。
type SystemStatsCollector struct {
	deps *Deps
}

func NewSystemStatsCollector(deps *Deps) *SystemStatsCollector {
	return &SystemStatsCollector{deps: deps}
}

func (c *SystemStatsCollector) Name() string { return "system" }

func (c *SystemStatsCollector) Run(ctx context.Context) error {
	stats := SystemStats{}

	// 用户统计
	total, err := c.deps.UserRepo.Count(ctx)
	if err == nil {
		stats.TotalUsers = total
	}

	// 活跃用户(近 7 天有成功登录的去重用户数)。
	// 该指标此前只有 struct 字段、无任何赋值方,管理后台"活跃用户"恒为 0。
	if active, err := c.deps.SecurityLogRepo.CountActiveUsers(ctx, time.Now().Add(-activeUsersWindow)); err == nil {
		stats.ActiveUsers = active
	} else {
		logger.Warn("system stats: count active users failed", zap.Error(err))
	}

	// 节点统计:单条 GROUP BY mime 聚合得到文件总数与总占用空间
	// (替代空转;目录数沿用 CountByParent 根目录口径)。
	if rows, err := c.deps.NodeRepo.AggregateMimeUsage(ctx); err == nil {
		for _, row := range rows {
			stats.TotalFiles += row.Count
			stats.TotalUsedBytes += row.Bytes
		}
	} else {
		logger.Warn("system stats: aggregate mime usage failed", zap.Error(err))
	}

	subDirs, err := c.deps.NodeRepo.CountByParent(ctx, nil)
	if err == nil {
		stats.TotalDirs = subDirs
	}

	// 回收站统计:聚合全部回收项(数量 + 占用空间),单条 SQL 不载入明细。
	// 此前用 FindExpired 载入过期明细逐条累加:既把口径错成"只有已过期项"
	// (仍可还原的未过期项被漏计,K20),又在积压时把整表拖进内存。
	if count, bytes, err := c.deps.RecycleRepo.AggregateAll(ctx); err == nil {
		stats.RecycleCount = count
		stats.RecycleBytes = bytes
	} else {
		logger.Warn("system stats: aggregate recycle failed", zap.Error(err))
	}

	// 有效分享统计(未过期的分享数量)
	if active, err := c.deps.ShareRepo.CountActive(ctx); err == nil {
		stats.ActiveShares = active
	} else {
		logger.Warn("system stats: count active shares failed", zap.Error(err))
	}

	// 存储后端数量(管理后台"存储后端"卡片)。口径同 storage collector:
	// config.yaml 中实际注册的后端数。
	stats.StorageBackends = int64(len(c.deps.Backends))

	// 写 Redis
	_ = c.deps.Redis.SetJSON(ctx, "scloud:stats:system", stats, 2*time.Hour)

	logger.Info("system stats collected",
		zap.Int64("users", stats.TotalUsers),
		zap.Int64("files", stats.TotalFiles),
		zap.Int64("dirs", stats.TotalDirs),
		zap.Int64("used_bytes", stats.TotalUsedBytes),
		zap.Int64("recycle_items", stats.RecycleCount),
		zap.Int64("active_shares", stats.ActiveShares))

	return nil
}

// 引用 repository 以避免 unused import
var _ = repository.ListOptions{}
