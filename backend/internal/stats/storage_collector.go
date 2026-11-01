package stats

import (
	"context"
	"sort"
	"time"

	"scloud/internal/cache"
	"scloud/internal/pkg/logger"

	"go.uber.org/zap"
)

// StorageUsage 单个存储后端的用量(管理后台 GET /admin/stats/storage)。
// 字段与前端 StorageUsageItem 一一对应:此前只产出一个聚合对象
// {used_bytes, object_count},前端按数组逐行渲染"各存储后端",结构不匹配
// 导致该卡片永远"暂无数据"(R8 P1-1)。
type StorageUsage struct {
	StorageID string `json:"storageId"`
	Name      string `json:"name"`
	Type      string `json:"type"`
	UsedBytes int64  `json:"usedBytes"`
	FileCount int64  `json:"fileCount"`
}

// StorageStatsCollector 存储后端统计收集器。
// 产出每个已配置存储后端一行用量(sc_nodes 按 storage_id 聚合),
// 按已用空间降序,无用量的后端也保留(用量为 0),便于管理员发现空后端。
type StorageStatsCollector struct {
	deps *Deps
}

func NewStorageStatsCollector(deps *Deps) *StorageStatsCollector {
	return &StorageStatsCollector{deps: deps}
}

func (c *StorageStatsCollector) Name() string { return "storage" }

func (c *StorageStatsCollector) Run(ctx context.Context) error {
	// 后端清单来自 config.yaml(与主进程 storage.Manager 同一来源),
	// 而非 sc_storage_backends 表 —— 该表运行时无人读取,见 Deps.Backends 注释。
	backends := c.deps.Backends

	// 单条 GROUP BY storage_id 聚合,避免逐后端查询。
	type usage struct {
		count int64
		bytes int64
	}
	usageByID := make(map[string]usage, len(backends))
	if rows, err := c.deps.NodeRepo.AggregateByStorage(ctx); err == nil {
		for _, row := range rows {
			usageByID[row.StorageID] = usage{count: row.Count, bytes: row.Bytes}
		}
	} else {
		logger.Warn("storage stats: aggregate by storage failed", zap.Error(err))
	}

	rows := make([]StorageUsage, 0, len(backends))
	for _, sb := range backends {
		u := usageByID[sb.ID]
		rows = append(rows, StorageUsage{
			StorageID: sb.ID,
			Name:      sb.Name,
			Type:      sb.Driver,
			UsedBytes: u.bytes,
			FileCount: u.count,
		})
	}
	// 聚合结果里可能有没有对应配置的历史 storage_id(配置删改过的部署):
	// 以 ID 为名补行,避免这些节点的占用空间从卡片上悄悄消失。
	configured := make(map[string]struct{}, len(backends))
	for _, sb := range backends {
		configured[sb.ID] = struct{}{}
	}
	for id, u := range usageByID {
		if _, ok := configured[id]; ok {
			continue
		}
		rows = append(rows, StorageUsage{
			StorageID: id,
			Name:      id,
			Type:      "-",
			UsedBytes: u.bytes,
			FileCount: u.count,
		})
	}
	// 已用空间降序;同量按 ID 升序保证输出稳定。
	sort.Slice(rows, func(i, j int) bool {
		if rows[i].UsedBytes != rows[j].UsedBytes {
			return rows[i].UsedBytes > rows[j].UsedBytes
		}
		return rows[i].StorageID < rows[j].StorageID
	})

	// 键名必须与消费方一致(cache.KeyStatsStorage = "scloud:stats:storage",
	// 管理后台 GET /admin/stats/storage 读取)。注意:不能写成
	// "scloud:stats:<collector name>",那会与 runOnce 的锁键
	// (scloud:stats:lock:<name>)以及 system 收集器的数据键混淆。
	_ = c.deps.Redis.SetJSON(ctx, cache.KeyStatsStorage, rows, 2*time.Hour)

	logger.Info("storage stats collected", zap.Int("backends", len(rows)))
	return nil
}
