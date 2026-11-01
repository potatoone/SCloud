package stats

import (
	"context"
	"sort"
	"time"

	"scloud/internal/cache"
	"scloud/internal/pkg/logger"

	"go.uber.org/zap"
)

// FileTypeDist 单个扩展名的文件数量与总大小(管理后台 GET /admin/stats/filetypes)。
// 字段与前端 FileTypeDistItem 一一对应(ext/count/size):此前产出的是
// MIME 归类桶(type=image/video/...,used_bytes),与前端期望的扩展名分布
// 结构不匹配,卡片永远"暂无数据"(R8 P1-1)。
type FileTypeDist struct {
	Ext   string `json:"ext"`
	Count int64  `json:"count"`
	Size  int64  `json:"size"`
}

// fileTypeDistTopN 分布图保留的扩展名数量(按大小降序取前 N)。
// 与用户排行 Top10 同理:扩展名可能上百,全量铺开卡片会不可读。
const fileTypeDistTopN = 20

// FileTypeStatsCollector 文件类型分布统计收集器。
// 单条 GROUP BY ext 聚合(sc_nodes),ext 去点、空值归 unknown 的口径在
// repo 层处理;这里只做排序与截断。
type FileTypeStatsCollector struct {
	deps *Deps
}

func NewFileTypeStatsCollector(deps *Deps) *FileTypeStatsCollector {
	return &FileTypeStatsCollector{deps: deps}
}

func (c *FileTypeStatsCollector) Name() string { return "filetype" }

func (c *FileTypeStatsCollector) Run(ctx context.Context) error {
	rows, err := c.deps.NodeRepo.AggregateExtUsage(ctx)
	if err != nil {
		logger.Warn("filetype stats: aggregate ext usage failed", zap.Error(err))
		return err
	}

	dist := make([]FileTypeDist, 0, len(rows))
	for _, row := range rows {
		dist = append(dist, FileTypeDist{
			Ext:   row.Ext,
			Count: row.Count,
			Size:  row.Bytes,
		})
	}
	// 按大小降序(与卡片条形图视觉一致),同量按扩展名升序保证输出稳定。
	sort.Slice(dist, func(i, j int) bool {
		if dist[i].Size != dist[j].Size {
			return dist[i].Size > dist[j].Size
		}
		return dist[i].Ext < dist[j].Ext
	})
	if len(dist) > fileTypeDistTopN {
		dist = dist[:fileTypeDistTopN]
	}

	_ = c.deps.Redis.SetJSON(ctx, cache.KeyStatsFileTypes, dist, 7*time.Hour)

	logger.Info("filetype stats collected", zap.Int("exts", len(dist)))
	return nil
}
