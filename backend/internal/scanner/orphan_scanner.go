package scanner

import (
	"context"
	"time"

	"scloud/internal/cache"
	"scloud/internal/pkg/logger"
	"scloud/internal/storage"

	"github.com/redis/go-redis/v9"
	"go.uber.org/zap"
)

// OrphanScanner 孤儿临时分片清理扫描器。
//
// 扫描 Redis 中超 24h 未 complete 的分片上传会话,
// 清理存储临时分片(.uploads/pending/<uploadID>) + 删除 Redis 记录。
// 会话结构统一使用 cache.UploadSession(与写入方 upload_service 共用);
// 解析失败的 key 必须跳过,避免误删进行中的上传。
type OrphanScanner struct {
	storageMgr storage.Manager
	redis      *cache.Redis
	batch      int
	dryRun     bool
	// userQuota 可选:注入后为放弃/超时的上传会话返还 Init 预扣的配额
	// (由 cleanup_task 的 WithUserQuota 同款适配器提供,见 cmd/scloud-scanner)。
	userQuota quotaRefunder
}

// quotaRefunder 返还预扣配额的最小接口(实现为 user_repo 的 IncrementUsedBytes)。
type quotaRefunder interface {
	IncrementUsedBytes(ctx context.Context, userID int64, delta int64) error
}

func NewOrphanScanner(
	storageMgr storage.Manager,
	redis *cache.Redis,
	batchSize int,
	dryRun bool,
	userQuota ...quotaRefunder,
) *OrphanScanner {
	if batchSize <= 0 {
		batchSize = 100
	}
	s := &OrphanScanner{
		storageMgr: storageMgr,
		redis:      redis,
		batch:      batchSize,
		dryRun:     dryRun,
	}
	if len(userQuota) > 0 {
		s.userQuota = userQuota[0]
	}
	return s
}

func (s *OrphanScanner) Name() string { return "orphan" }

func (s *OrphanScanner) Run(ctx context.Context) error {
	pattern := cache.KeyUpload + ":*"
	cutoff := 24 * time.Hour

	rdb := s.redis.Client()
	// 使用 SCAN 增量遍历,避免 KEYS 阻塞 Redis。
	iter := rdb.Scan(ctx, 0, pattern, int64(s.batch*10)).Iterator()

	deleted := 0
	scanned := 0
	now := time.Now()

	for iter.Next(ctx) {
		key := iter.Val()
		scanned++

		// 解析会话(统一结构 cache.UploadSession);失败必须跳过。
		var data cache.UploadSession
		if err := s.redis.GetJSON(ctx, key, &data); err != nil {
			continue
		}

		// 超时判断(CreatedAt 为 Unix 秒)。
		if data.CreatedAt > 0 && now.Unix()-data.CreatedAt < int64(cutoff/time.Second) {
			continue
		}

		if s.dryRun {
			logger.Info("dry-run: would delete orphan upload",
				zap.String("upload_id", data.UploadID))
			continue
		}

		// 删除临时分片(真实路径:.uploads/pending/<uploadID>,按驱动清理)。
		if data.StorageID != "" {
			if st, stErr := s.storageMgr.Get(data.StorageID); stErr == nil {
				_ = st.AbortMultipart(ctx, data.UploadID, cache.UploadPendingPath(data.UploadID))
			}
		}

		// Del 原子删除且删除计数 > 0 才返还配额:与 cleanup_task 并发清理同一会话时,
		// key 已被对方删除会返回 (0, nil),此时对方已完成返还,再返还即配额双倍回退。
		deletedKeys, err := s.redis.Del(ctx, key)
		if err != nil {
			continue
		}
		if deletedKeys == 0 {
			continue // 已被其它清理器删除并返还配额
		}
		deleted++

		// 返还 Init 时原子预扣的配额(未注入时不返还)。
		if s.userQuota != nil && data.UserID > 0 && data.Size > 0 {
			if err := s.userQuota.IncrementUsedBytes(ctx, data.UserID, -data.Size); err != nil {
				logger.Warn("orphan scanner: refund quota failed",
					zap.String("upload_id", data.UploadID),
					zap.Int64("user_id", data.UserID),
					zap.Int64("size", data.Size), zap.Error(err))
			}
		}
	}

	if err := iter.Err(); err != nil {
		if err == redis.Nil {
			return nil
		}
		logger.Error("orphan scanner: scan keys failed", zap.Error(err))
		return err
	}

	logger.Info("orphan scan summary",
		zap.Int("deleted", deleted),
		zap.Int("scanned", scanned))
	return nil
}

var _ Scanner = (*OrphanScanner)(nil)
