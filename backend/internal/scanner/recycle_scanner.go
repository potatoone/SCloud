package scanner

import (
	"context"
	"errors"
	"fmt"
	"time"

	"scloud/internal/models"
	"scloud/internal/pkg/logger"
	"scloud/internal/repository"
	"scloud/internal/storage"

	"go.uber.org/zap"
	"gorm.io/gorm"
)

// RecycleScanner 回收站过期清理扫描器。
type RecycleScanner struct {
	db          *gorm.DB
	recycleRepo repository.RecycleRepository
	nodeRepo    repository.NodeRepository
	versionRepo repository.VersionRepository
	userRepo    repository.UserRepository
	storageMgr  storage.Manager
	batch       int
	expireDays  int
	dryRun      bool
}

func NewRecycleScanner(
	db *gorm.DB,
	recycleRepo repository.RecycleRepository,
	nodeRepo repository.NodeRepository,
	versionRepo repository.VersionRepository,
	userRepo repository.UserRepository,
	storageMgr storage.Manager,
	batchSize int,
	expireDays int,
	dryRun bool,
) *RecycleScanner {
	if batchSize <= 0 {
		batchSize = 500
	}
	if expireDays <= 0 {
		expireDays = 30
	}
	return &RecycleScanner{
		db:          db,
		recycleRepo: recycleRepo,
		nodeRepo:    nodeRepo,
		versionRepo: versionRepo,
		userRepo:    userRepo,
		storageMgr:  storageMgr,
		batch:       batchSize,
		expireDays:  expireDays,
		dryRun:      dryRun,
	}
}

func (s *RecycleScanner) Name() string { return "recycle" }

func (s *RecycleScanner) Run(ctx context.Context) error {
	// expire_at 在删除时写入 now+30d,本身就是"到期时间",
	// 直接与当前时间比较(此前 cutoff=now-30d 导致实际 60 天才到期)。
	cutoff := time.Now()
	deleted := 0
	failed := 0

	// 分批拉取:FindExpired 带 limit,回收站积压时不再一次性载入全部明细。
	// 终止条件靠"已处理 ID 集合 + 无进展收尾":
	//   - 清理失败的条目下一轮查询仍会返回,不防重会死循环;
	//   - FindExpired 无 ORDER BY,失败条目可能反复占据整批,此时立即收尾,
	//     剩余条目交给下一轮(6h 后)继续,保证进程不空转。
	seen := make(map[int64]bool, s.batch)
	for {
		limit := s.batch
		if s.dryRun {
			// dry-run 不删任何数据,分批会因"重复返回"提前终止,
			// 退化为单次全量预览(只读场景,与旧行为一致)。
			limit = 0
		}
		items, err := s.recycleRepo.FindExpired(ctx, cutoff, limit)
		if err != nil {
			logger.Error("recycle scanner: query failed", zap.Error(err))
			return err
		}
		if len(items) == 0 {
			break
		}

		progressed := false
		for _, item := range items {
			if seen[item.ID] {
				continue
			}
			seen[item.ID] = true
			progressed = true

			if s.dryRun {
				logger.Info("dry-run: would delete recycle item",
					zap.Int64("id", item.ID),
					zap.Int64("node_id", item.NodeID))
				continue
			}

			// 查原始节点元数据(StorageID/StoragePath/OwnerID/SizeBytes)。
			// 回收站节点处于软删除状态,必须用 Unscoped 查询,
			// 否则默认 scope 过滤 deleted_at 后永远查不到 → 过期项永不清理。
			node, err := s.nodeRepo.FindByIDUnscoped(ctx, item.NodeID)
			if err != nil {
				if errors.Is(err, gorm.ErrRecordNotFound) {
					// 节点行已不存在(如已被服务端 Purge 清掉而回收记录残留):
					// 仍须清理记录并按快照退配额,否则该记录每轮都被 FindExpired 取到、
					// 每轮失败一次,永久堆积。
					if settleErr := s.settleWithoutNode(ctx, item); settleErr != nil {
						logger.Warn("recycle scanner: settle orphan recycle record failed",
							zap.Int64("recycle_id", item.ID), zap.Error(settleErr))
						failed++
						continue
					}
					deleted++
					continue
				}
				logger.Warn("recycle scanner: find node failed",
					zap.Int64("node_id", item.NodeID), zap.Error(err))
				failed++
				continue
			}

			if err := s.purgeItem(ctx, item, node); err != nil {
				// 失败条目保留在回收站,下一轮重试(整体幂等)。
				logger.Warn("recycle scanner: purge item failed, will retry next round",
					zap.Int64("recycle_id", item.ID),
					zap.Int64("node_id", item.NodeID),
					zap.Error(err))
				failed++
				continue
			}
			deleted++
		}

		if len(items) < s.batch || !progressed {
			break
		}
	}

	logger.Info("recycle scan summary",
		zap.Int("deleted", deleted),
		zap.Int("failed", failed),
		zap.Int("expire_days", s.expireDays))
	return nil
}

// purgeItem 彻底清理一条过期回收项。执行顺序:
//
//  1. 版本记录 + .versions/ 对象(必须在删节点之前,见函数内注释);
//  2. 事务:删回收记录 + 物理删节点 + 按快照退配额 + 判定待删 blob 路径;
//  3. 提交后:删除内容对象(引用计数已归零才删)。
//
// 元数据三步必须在同一事务内:此前它们各自独立且错误被丢弃,任一步失败都会留下
// "记录已删、节点仍软删、配额未退"(或反向)的幽灵数据,且不会被任何一轮扫描覆盖
// —— 用户看不到、也没有 API 能再清理它。存储对象的物理删除则留在事务提交之后,
// 提前删除遇上回滚就是不可逆的数据丢失(与 RecycleService.Purge 同一口径)。
//
// 失败返回错误,调用方保留该条目等待下一轮重试;成功路径幂等。
func (s *RecycleScanner) purgeItem(ctx context.Context, item *models.Recycle, node *models.Node) error {
	// 版本记录与 .versions/ 对象必须在删除节点**之前**处理:
	// sc_node_versions.node_id 上有 ON DELETE CASCADE,节点一旦被物理删除,
	// 版本记录会被数据库直接级联移除,函数就再也拿不到"哪些版本对象需要清理"
	// 的信息,版本 blob 只能等 BlobGC(且仅 local 后端)兜底。
	// 该辅助函数内部做保守引用计数,并显式排除即将删除的节点与回收记录,
	// 因此此时三者的引用关系仍算得正确。
	deleteVersionRecordsAndBlobs(ctx, s.db, s.versionRepo, s.storageMgr, node.StorageID, item.NodeID, "recycle scanner", item.ID)

	var pendingBlob string

	err := s.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		txCtx := repository.WithTx(ctx, tx)

		if _, err := s.recycleRepo.Delete(txCtx, item.ID); err != nil {
			return fmt.Errorf("delete recycle record: %w", err)
		}

		// 物理删除节点:此前误用软删 Delete,而节点本就处于软删状态(影响 0 行),
		// 结果节点行永久残留在 sc_nodes,并指向一个已被删除的 blob。
		if err := s.nodeRepo.HardDelete(txCtx, item.NodeID); err != nil {
			return fmt.Errorf("hard delete node: %w", err)
		}

		// 按快照(回收记录)回退属主配额,与 RecycleService.Purge 同源:
		// 节点行缺失时也能正确结算;IncrementUsedBytes 内部有 0 下界钳制。
		if item.SizeBytes > 0 && item.OwnerID > 0 {
			if err := s.userRepo.IncrementUsedBytes(txCtx, item.OwnerID, -item.SizeBytes); err != nil {
				return fmt.Errorf("refund quota: %w", err)
			}
		}

		// blob 引用判定必须在同一事务内进行:计数要看到"记录与节点都已删除"的状态,
		// 否则自身永远算作引用(旧实现靠手写 id != 自身 规避,口径容易漏)。
		// 同时限定同一存储后端:同名内容寻址路径在别的后端上是另一个对象。
		// 这里只记录待删路径,提交后再删对象。
		if node.StoragePath != nil && *node.StoragePath != "" {
			if isBlobUnreferenced(ctx, tx, node.StorageID, *node.StoragePath, item.NodeID, item.ID) {
				pendingBlob = *node.StoragePath
			} else {
				logger.Info("recycle scanner: blob still referenced, skipping deletion",
					zap.String("storage_path", *node.StoragePath))
			}
		}
		return nil
	})
	if err != nil {
		return err
	}

	// 事务已提交:删除内容对象。先 Stat 确认仍存在,避免与版本清理重复删除
	// 同一路径时刷出无意义的告警。
	if pendingBlob != "" {
		st, stErr := s.storageMgr.Get(node.StorageID)
		if stErr != nil {
			logger.Warn("recycle scanner: get storage failed, blob kept",
				zap.String("storage_id", node.StorageID), zap.Error(stErr))
			return nil
		}
		if _, statErr := st.Stat(ctx, pendingBlob); statErr != nil {
			return nil // 已被版本清理或其它路径删除
		}
		if delErr := st.Delete(ctx, pendingBlob); delErr != nil {
			logger.Warn("recycle scanner: delete blob failed (tolerated, BlobGC will retry)",
				zap.String("path", pendingBlob), zap.Error(delErr))
		}
	}
	return nil
}

// settleWithoutNode 清理"节点行已不存在、回收记录残留"的孤儿记录:
// 单事务内删记录 + 按快照退配额。节点缺失时无法判定 blob 归属,
// 其存储对象交由 BlobGC 兜底。
func (s *RecycleScanner) settleWithoutNode(ctx context.Context, item *models.Recycle) error {
	return s.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		txCtx := repository.WithTx(ctx, tx)

		if _, err := s.recycleRepo.Delete(txCtx, item.ID); err != nil {
			return fmt.Errorf("delete orphan recycle record: %w", err)
		}
		if item.SizeBytes > 0 && item.OwnerID > 0 {
			if err := s.userRepo.IncrementUsedBytes(txCtx, item.OwnerID, -item.SizeBytes); err != nil {
				return fmt.Errorf("refund quota for orphan record: %w", err)
			}
		}
		return nil
	})
}

var _ Scanner = (*RecycleScanner)(nil)
