package stats

import (
	"context"
	"encoding/json"
	"fmt"
	"sort"
	"time"

	"scloud/internal/cache"
	"scloud/internal/pkg/logger"
	"scloud/internal/repository"

	"go.uber.org/zap"
)

// UserStats 用户空间统计结果(逐用户键 scloud:stats:user:<id>)。
// 标签口径与 SystemStats 一致(camelCase),前端虽未直接消费该键,
// 统一命名避免同一模块两种序列化风格。
type UserStats struct {
	UsedBytes int64 `json:"usedBytes"`
	FileCount int64 `json:"fileCount"`
	DirCount  int64 `json:"dirCount"`
}

// userStatsMSetBatch 用户统计批量写入 Redis 的每批条数(MSet pipeline)。
const userStatsMSetBatch = 500

// UserStatsCollector 用户空间统计收集器。
// 批量写入:每 batch 个用户通过一次 Redis MSet(pipeline)写回,
// 替代逐用户 SET 的 N 次网络往返。
type UserStatsCollector struct {
	deps *Deps
}

func NewUserStatsCollector(deps *Deps) *UserStatsCollector {
	return &UserStatsCollector{deps: deps}
}

func (c *UserStatsCollector) Name() string { return "user" }

func (c *UserStatsCollector) Run(ctx context.Context) error {
	batch := c.deps.BatchSize
	if batch <= 0 {
		batch = 100
	}

	page := 1
	processed := 0
	var ranking []userRankRow
	for {
		opts := repository.ListOptions{Page: page, PageSize: batch, Sort: "id", Order: "asc"}
		users, total, err := c.deps.UserRepo.FindAll(ctx, opts)
		if err != nil {
			return err
		}
		if len(users) == 0 {
			break
		}

		// MSet pairs: [key1, val1, key2, val2, ...](值需预序列化为 JSON 字符串)
		pairs := make([]any, 0, len(users)*2)
		for _, user := range users {
			stats := &UserStats{
				UsedBytes: user.UsedBytes,
			}
			data, err := json.Marshal(stats)
			if err != nil {
				logger.Warn("user stats: marshal failed", zap.Int64("user_id", user.ID), zap.Error(err))
				continue
			}
			key := fmt.Sprintf("%s:%d", cache.KeyStatsUser, user.ID)
			pairs = append(pairs, key, string(data))
			ranking = append(ranking, userRankRow{
				UserID:     user.ID,
				Username:   user.Username,
				Nickname:   derefString(user.Nickname),
				UsedBytes:  user.UsedBytes,
				QuotaBytes: user.QuotaBytes,
			})
		}

		// MSet 内部使用 pipeline,分批提交避免单次命令过大。
		for start := 0; start < len(pairs); start += userStatsMSetBatch * 2 {
			end := start + userStatsMSetBatch*2
			if end > len(pairs) {
				end = len(pairs)
			}
			// MSet pairs 为 key/value 交替,数量必为偶数。
			if err := c.deps.Redis.MSet(ctx, 2*time.Hour, pairs[start:end]...); err != nil {
				logger.Warn("user stats: mset batch failed",
					zap.Int("batch_items", (end-start)/2), zap.Error(err))
			}
		}

		processed += len(users)
		if int64(processed) >= total {
			break
		}
		page++
	}

	// 汇总排行写 cache.KeyStatsUsers(管理后台 GET /admin/stats/users 读取)。
	//
	// 该键此前**全仓无任何写入方**,后台"用户空间排行 Top N"永远"暂无数据" ——
	// 收集器只写了每个用户一个 scloud:stats:user:<id>,却没有任何聚合视图。
	c.writeRanking(ctx, ranking)

	logger.Info("user stats summary", zap.Int("users_processed", processed))
	return nil
}

// userRankRow 排行榜单行。
type userRankRow struct {
	UserID     int64  `json:"userId"`
	Username   string `json:"username"`
	UsedBytes  int64  `json:"usedBytes"`
	Nickname   string `json:"nickname"`
	QuotaBytes int64  `json:"quotaBytes"`
}

// userRankingTopN 排行榜保留的名次数量(管理后台卡片展示上限)。
const userRankingTopN = 10

// writeRanking 按已用空间降序取前 N 名写入 Redis。
func (c *UserStatsCollector) writeRanking(ctx context.Context, rows []userRankRow) {
	sort.Slice(rows, func(i, j int) bool {
		if rows[i].UsedBytes != rows[j].UsedBytes {
			return rows[i].UsedBytes > rows[j].UsedBytes
		}
		return rows[i].UserID < rows[j].UserID
	})
	if len(rows) > userRankingTopN {
		rows = rows[:userRankingTopN]
	}
	if err := c.deps.Redis.SetJSON(ctx, cache.KeyStatsUsers, rows, 2*time.Hour); err != nil {
		logger.Warn("user stats: write ranking failed", zap.Error(err))
	}
}

// derefString 解引用 *string;nil 时返回空串(用户未设置昵称的场景)。
func derefString(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}
