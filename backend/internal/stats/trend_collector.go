package stats

import (
	"context"
	"strconv"
	"time"

	"scloud/internal/cache"
	"scloud/internal/pkg/logger"

	"go.uber.org/zap"
)

// TrendPoint 趋势图上单个数据点(管理后台 GET /admin/stats/trend)。
// 字段与前端 TrendPoint(date/uploadBytes/uploadCount/activeUsers)一一对应。
type TrendPoint struct {
	Date        string `json:"date"`
	UploadBytes int64  `json:"uploadBytes"`
	UploadCount int64  `json:"uploadCount"`
	ActiveUsers int64  `json:"activeUsers"`
}

// trendDaysRange 趋势图支持的窗口(天)。
//
// 与 handler 侧的白名单(system_handler.go trendDays: 1/7/30)严格一致 ——
// 收集器只为这些窗口产出数据,k 不在白名单里时接口直接 400,不会读到空键。
// 两个集合必须一起改,否则会出现"UI 能选 30 天但收集器只写了 7 天"的静默空白。
var trendDaysRange = []int{1, 7, 30}

// trendTypesRange 趋势图支持的指标类型,同样与 handler 白名单一致。
//
// 三类指标在同一次聚合里一起算出来(upload 与 active 都是按天分组的单条
// GROUP BY),因此两种 key 写入的是同一份完整数据 —— type 维度保留在 key 上
// 是为了与既有接口契约兼容(前端按 type 请求、按字段取用),不是筛选。
var trendTypesRange = []string{"upload", "active"}

// TrendStatsCollector 趋势图数据收集器。
//
// 该键此前**全仓无任何写入方**(handler 只读 Redis),管理后台"近 N 天趋势"
// 永远显示"暂无趋势数据"(R8 P2-7)。本收集器补上生产者:按天聚合上传量与
// 活跃用户,补齐空缺日,按 (type, days) 窗口各写一份。
type TrendStatsCollector struct {
	deps *Deps
}

func NewTrendStatsCollector(deps *Deps) *TrendStatsCollector {
	return &TrendStatsCollector{deps: deps}
}

func (c *TrendStatsCollector) Name() string { return "trend" }

func (c *TrendStatsCollector) Run(ctx context.Context) error {
	now := time.Now()
	// 一次聚合覆盖最大窗口(30 天),小窗口从这里切片 —— 避免按窗口各查一遍库。
	since := startOfDay(now).AddDate(0, 0, -maxTrendDays+1)

	uploadRows, err := c.deps.NodeRepo.AggregateUploadTrend(ctx, since)
	if err != nil {
		logger.Warn("trend stats: aggregate upload failed", zap.Error(err))
		return err
	}
	activeRows, err := c.deps.SecurityLogRepo.AggregateActiveTrend(ctx, since)
	if err != nil {
		// 活跃用户取不到时降级为 0 而不是整体失败:上传量才是趋势图的主指标,
		// 一次日志查询失败不该让整张图变空。
		logger.Warn("trend stats: aggregate active users failed, degrade to 0", zap.Error(err))
		activeRows = nil
	}

	uploadByDay := make(map[string]UploadAgg, len(uploadRows))
	for _, row := range uploadRows {
		uploadByDay[row.Day] = UploadAgg{Count: row.Count, Bytes: row.Bytes}
	}
	activeByDay := make(map[string]int64, len(activeRows))
	for _, row := range activeRows {
		activeByDay[row.Day] = row.ActiveUsers
	}

	for _, days := range trendDaysRange {
		points := buildTrendPoints(now, days, uploadByDay, activeByDay)
		for _, trendType := range trendTypesRange {
			key := cache.KeyStatsTrend + ":" + trendType + ":" + strconv.Itoa(days)
			// 窗口越长数据越静态:短窗口 2h 过期保证当天数据新鲜,
			// 30 天窗口放宽到 8h(历史日的数据已经不会再变)。
			ttl := 2 * time.Hour
			if days >= 30 {
				ttl = 8 * time.Hour
			}
			if err := c.deps.Redis.SetJSON(ctx, key, points, ttl); err != nil {
				logger.Warn("trend stats: write redis failed",
					zap.String("key", key), zap.Error(err))
				return err
			}
		}
	}

	logger.Info("trend stats collected",
		zap.Int("windows", len(trendDaysRange)),
		zap.Int("days", maxTrendDays))
	return nil
}

// UploadAgg 单日上传聚合的中间结构。
type UploadAgg struct {
	Count int64
	Bytes int64
}

// maxTrendDays 单次聚合覆盖的最大窗口,取白名单里的最大值。
const maxTrendDays = 30

// buildTrendPoints 生成 days 窗口内的连续日序列(缺口补零)。
//
// 图表需要连续时间轴:若只返回"有数据的天",中间的空白日会被前端连成一条
// 斜线,视觉上表现为"每天都在上传",与事实不符。这里按自然日逐日铺满。
func buildTrendPoints(now time.Time, days int, upload map[string]UploadAgg, active map[string]int64) []TrendPoint {
	points := make([]TrendPoint, 0, days)
	day := startOfDay(now).AddDate(0, 0, -(days - 1))
	for i := 0; i < days; i++ {
		key := day.Format("2006-01-02")
		agg := upload[key]
		points = append(points, TrendPoint{
			Date:        key,
			UploadBytes: agg.Bytes,
			UploadCount: agg.Count,
			ActiveUsers: active[key],
		})
		day = day.AddDate(0, 0, 1)
	}
	return points
}

// startOfDay 返回当天 00:00:00(本地时区),保证"按自然日"切窗口。
func startOfDay(t time.Time) time.Time {
	return time.Date(t.Year(), t.Month(), t.Day(), 0, 0, 0, 0, t.Location())
}
