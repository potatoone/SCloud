package scanner

import (
	"context"
	"fmt"
	"time"

	"scloud/internal/models"
	"scloud/internal/pkg/logger"
	"scloud/internal/repository"
	"scloud/internal/storage"

	"go.uber.org/zap"
	"gorm.io/gorm"
)

// VersionScanner 版本控制清理扫描器。
type VersionScanner struct {
	versionRepo repository.VersionRepository
	nodeRepo    repository.NodeRepository
	storageMgr  storage.Manager
	maxPerNode  int
	ttlHours    int
	dryRun      bool
}

func NewVersionScanner(
	versionRepo repository.VersionRepository,
	nodeRepo repository.NodeRepository,
	storageMgr storage.Manager,
	maxPerNode int,
	ttlHours int,
	dryRun bool,
) *VersionScanner {
	if maxPerNode <= 0 {
		maxPerNode = 5
	}
	return &VersionScanner{
		versionRepo: versionRepo,
		nodeRepo:    nodeRepo,
		storageMgr:  storageMgr,
		maxPerNode:  maxPerNode,
		ttlHours:    ttlHours,
		dryRun:      dryRun,
	}
}

func (s *VersionScanner) Name() string { return "version" }

func (s *VersionScanner) Run(ctx context.Context) error {
	deleted := 0
	errors := 0

	// 逐节点调用 DeleteOldVersions 清理超量版本
	opts := repository.ListOptions{Page: 1, PageSize: 200, Sort: "created_at", Order: "desc"}

	for {
		versions, total, err := s.versionRepo.FindByNodeID(ctx, 0, opts)
		if err != nil {
			logger.Error("version scanner: query failed", zap.Error(err))
			return err
		}
		if len(versions) == 0 {
			break
		}

		// 本页实际删除的行数:offset 分页在删行后会漂移(后续记录整体前移,
		// 直接 Page++ 会跳过若干条),有删除时保持当前页重取,保证不漏删;
		// 已保留的记录会被重复检查(TTL/引用判断幂等)。
		deletedThisPage := 0
		for _, v := range versions {
			if s.dryRun {
				logger.Info("dry-run: would check version",
					zap.Int64("version_id", v.ID),
					zap.Int64("node_id", v.NodeID))
				continue
			}

			// TTL 检查:在 TTL 内的不删
			if s.ttlHours > 0 && time.Since(v.CreatedAt) < time.Duration(s.ttlHours)*time.Hour {
				continue
			}

			// 版本记录里只有 StoragePath,没有 StorageID,需先查节点获取 storageID。
			// 节点可能已被软删除(FindByID 默认 scope 查不到),此时 blob 仍被
			// 版本自身引用,只删 version 行,blob 交给 BlobGC。
			node, _ := s.nodeRepo.FindByID(ctx, v.NodeID)

			// 引用计数:
			//   1) sc_node_versions 自身:同 sha256 的其他版本也引用同一 blob;
			//   2) 存活节点:FindBySha256 必须传入节点所属的 storageID
			//      (此前传空串,查询条件 storage_id='' 恒为空,引用计数完全失效)。
			if v.SHA256 != "" {
				verRefs, cntErr := s.versionRepo.CountBySha256Excluding(ctx, v.SHA256, v.ID)
				if cntErr != nil {
					logger.Warn("version scanner: count version refs failed",
						zap.Int64("version_id", v.ID), zap.Error(cntErr))
					errors++
					continue
				}
				if verRefs > 0 {
					// blob 仍被其他版本引用,只删 version 行
					if delErr := s.versionRepo.Delete(ctx, v.ID); delErr != nil {
						logger.Warn("version scanner: delete version record failed",
							zap.Int64("version_id", v.ID), zap.Error(delErr))
						errors++
						continue
					}
					deleted++
					deletedThisPage++
					continue
				}
				if node != nil {
					refNode, refErr := s.nodeRepo.FindBySha256(ctx, v.SHA256, node.StorageID)
					if refErr == nil && refNode != nil && refNode.ID != v.NodeID {
						// blob 被其他存活节点引用,只删 version 行
						if delErr := s.versionRepo.Delete(ctx, v.ID); delErr != nil {
							logger.Warn("version scanner: delete version record failed",
								zap.Int64("version_id", v.ID), zap.Error(delErr))
							errors++
							continue
						}
						deleted++
						deletedThisPage++
						continue
					}
				}
			}

			// 无任何引用:删 blob + version 行
			if node != nil {
				st, stErr := s.storageMgr.Get(node.StorageID)
				if stErr == nil {
					if delErr := st.Delete(ctx, v.StoragePath); delErr != nil {
						logger.Warn("version scanner: delete blob failed",
							zap.String("path", v.StoragePath), zap.Error(delErr))
						errors++
						continue
					}
				}
			}
			if delErr := s.versionRepo.Delete(ctx, v.ID); delErr != nil {
				logger.Warn("version scanner: delete version record failed",
					zap.Int64("version_id", v.ID), zap.Error(delErr))
				errors++
				continue
			}
			deleted++
			deletedThisPage++
		}

		if deletedThisPage > 0 {
			// 本页有删除:offset 分页已漂移,保持当前页重取,避免跳过记录。
			continue
		}
		// 当前页已覆盖到末尾则结束,否则前进(原实现先 Page++ 再比较,
		// 当 total 落在 (Page*PageSize, (Page+1)*PageSize] 时会提前结束漏扫)。
		if int64(opts.Page)*int64(opts.PageSize) >= total {
			break
		}
		opts.Page++
	}

	// 按"每节点保留最近 N 个"清理超量版本记录(SETTINGS: SCANNER_VERSION_MAX_PER_NODE)。
	// 此前该配置仅在日志里出现、从未生效,磁盘上的版本只增不减。
	pruned, pruneFailed := s.pruneExcessVersions(ctx)
	errors += pruneFailed

	logger.Info("version scan summary",
		zap.Int("deleted", deleted),
		zap.Int("pruned_nodes", pruned),
		zap.Int("errors", errors),
		zap.Int("max_per_node", s.maxPerNode),
		zap.Int("ttl_hours", s.ttlHours))
	return nil
}

// pruneExcessVersions 按"每节点保留最近 maxPerNode 个版本"清理超量记录,
// 返回(被清理的节点数, 失败数)。
//
// 实现说明:
//   - 先分页聚合每个节点的版本数量,再对超量节点调用 DeleteOldVersions(按
//     created_at DESC 保留最近 N 个),不依赖新的仓储方法;
//   - 只删记录,不在此处删存储对象:版本对象(.versions/<nodeID>/<sha>)的统一回收
//     交给 BlobGC(已纳入 .versions/ 前缀,按引用集合判定),避免"路径→sha→引用计数"
//     的反推逻辑出错导致误删共享内容;
//   - maxPerNode <= 0 时跳过;dry-run 只记日志不删。
func (s *VersionScanner) pruneExcessVersions(ctx context.Context) (int, int) {
	if s.maxPerNode <= 0 {
		return 0, 0
	}

	// 1. 分页聚合每节点版本数(只统计,不删除,避免分页漂移影响计数)
	counts := make(map[int64]int)
	opts := repository.ListOptions{Page: 1, PageSize: 500, Sort: "created_at", Order: "desc"}
	for {
		versions, total, err := s.versionRepo.FindByNodeID(ctx, 0, opts)
		if err != nil {
			logger.Error("version scanner: aggregate versions failed", zap.Error(err))
			return 0, 1
		}
		if len(versions) == 0 {
			break
		}
		for _, v := range versions {
			counts[v.NodeID]++
		}
		if int64(opts.Page)*int64(opts.PageSize) >= total {
			break
		}
		opts.Page++
	}

	// 2. 逐超量节点清理(保持最近 maxPerNode 个)
	pruned := 0
	failed := 0
	for nodeID, n := range counts {
		if n <= s.maxPerNode {
			continue
		}
		if s.dryRun {
			logger.Info("dry-run: would prune excess versions",
				zap.Int64("node_id", nodeID),
				zap.Int("count", n),
				zap.Int("keep", s.maxPerNode))
			continue
		}
		if err := s.versionRepo.DeleteOldVersions(ctx, nodeID, s.maxPerNode); err != nil {
			logger.Warn("version scanner: prune excess versions failed",
				zap.Int64("node_id", nodeID), zap.Int("count", n), zap.Error(err))
			failed++
			continue
		}
		logger.Info("version scanner: pruned excess versions",
			zap.Int64("node_id", nodeID), zap.Int("count", n), zap.Int("keep", s.maxPerNode))
		pruned++
	}

	return pruned, failed
}

var _ Scanner = (*VersionScanner)(nil)

// ============================================================================
// 版本记录 + 存储对象清理辅助(供 recycle / consistency 扫描器复用)
// ============================================================================

// deleteVersionRecordsAndBlobs 删除指定节点的全部版本记录,并对被删版本的存储路径
// 做引用计数(存活 sc_nodes + 剩余 sc_node_versions 双计数),无引用时才物理删除
// .versions/ 下的存储对象;计数失败保守跳过并告警。
//
// 背景:DeleteOldVersions 只删记录,版本 blob 永久残留(存储泄漏)。
// 仅当 versionRepo 实现了 repository.VersionCleanupRepository 时才收集被删路径;
// 否则回退旧接口(只删记录,blob 交由 BlobGC 兜底)。
//
// 说明:版本记录没有 StorageID 列,故沿用节点所属存储后端 storageID。
// excludeNodeID/excludeRecycleID:调用方即将删除的节点与回收站记录 ID,
// 从引用计数中排除(它们对 blob 的引用随本次删除一起消失),传 0 表示不排除。
func deleteVersionRecordsAndBlobs(
	ctx context.Context,
	db *gorm.DB,
	versionRepo repository.VersionRepository,
	storageMgr storage.Manager,
	storageID string,
	nodeID int64,
	logPrefix string,
	excludeRecycleID int64,
) {
	cleaner, ok := versionRepo.(repository.VersionCleanupRepository)
	if !ok {
		// 回退:旧接口仅删记录。
		if err := versionRepo.DeleteOldVersions(ctx, nodeID, 0); err != nil {
			logger.Warn(logPrefix+": delete version records failed",
				zap.Int64("node_id", nodeID), zap.Error(err))
		}
		return
	}

	paths, err := cleaner.DeleteOldVersionsReturnPaths(ctx, nodeID, 0)
	if err != nil {
		logger.Warn(logPrefix+": delete version records failed",
			zap.Int64("node_id", nodeID), zap.Error(err))
		return
	}
	if len(paths) == 0 {
		return
	}
	if storageID == "" {
		logger.Warn(logPrefix+": version blobs skipped (empty storage_id)",
			zap.Int64("node_id", nodeID), zap.Int("paths", len(paths)))
		return
	}

	st, stErr := storageMgr.Get(storageID)
	if stErr != nil {
		logger.Warn(logPrefix+": get storage for version blobs failed",
			zap.String("storage_id", storageID), zap.Error(stErr))
		return
	}
	for _, p := range paths {
		if !isBlobUnreferenced(ctx, db, storageID, p, nodeID, excludeRecycleID) {
			continue
		}
		if delErr := st.Delete(ctx, p); delErr != nil {
			logger.Warn(logPrefix+": delete version blob failed",
				zap.String("path", p), zap.Error(delErr))
		}
	}
}

// isBlobUnreferenced 判断指定存储后端上的某个存储路径是否已无任何引用。
// 口径:Unscoped 节点(含软删节点,排除即将删除的自身节点)+ 版本记录 + 其他回收站记录,
// 且**限定同一 storageID** —— 内容寻址路径(blobs/<sha[:2]>/<sha>)在不同后端上是
// 两个不同对象,只按路径计数会把另一后端的同名路径算作引用(对象永不回收);
// 调用方必须传对象所属的后端。storageID 为空表示不做后端过滤(保守侧)。
// storage_id 缺失的历史行(NULL/空串)一律计入:宁可留孤儿对象也不能误删待还原内容。
// 返回 true 表示可安全物理删除。任一计数查询失败时保守返回 false(不删除)。
func isBlobUnreferenced(ctx context.Context, db *gorm.DB, storageID, storagePath string, excludeNodeID, excludeRecycleID int64) bool {
	withStorage := func(q *gorm.DB, column string) *gorm.DB {
		if storageID == "" {
			return q
		}
		// 只有一个占位符 `?`:"IS NULL" 与 "= ''" 是 SQL 字面量,不绑定参数。
		// 多传参数会让 PostgreSQL 报 "could not determine data type of parameter",
		// 与 recycle_repo.withStorageMatch 同源(详见那里的注释)。
		return q.Where(fmt.Sprintf("(%s = ? OR %s IS NULL OR %s = '')", column, column, column),
			storageID)
	}

	var nodeRefs int64
	nodeQ := withStorage(db.WithContext(ctx).Unscoped().Model(&models.Node{}).
		Where("storage_path = ?", storagePath), "storage_id")
	if excludeNodeID > 0 {
		nodeQ = nodeQ.Where("id != ?", excludeNodeID)
	}
	if err := nodeQ.Count(&nodeRefs).Error; err != nil {
		logger.Warn("scanner: count node refs failed, skip blob delete",
			zap.String("path", storagePath), zap.Error(err))
		return false
	}

	// 版本表无 storage_id 列:JOIN sc_nodes 取所属后端;显式表名以绕过软删 scope
	// (软删节点的版本仍是真实引用)。
	verQ := withStorage(db.WithContext(ctx).Table("sc_node_versions AS v").
		Joins("JOIN sc_nodes AS n ON n.id = v.node_id").
		Where("v.storage_path = ?", storagePath), "n.storage_id")
	var verRefs int64
	if err := verQ.Count(&verRefs).Error; err != nil {
		logger.Warn("scanner: count version refs failed, skip blob delete",
			zap.String("path", storagePath), zap.Error(err))
		return false
	}

	// 其他回收站记录的快照引用(还原需要 blob 存在;自身记录由调用方排除)。
	recQ := withStorage(db.WithContext(ctx).Model(&models.Recycle{}).
		Where("storage_path = ?", storagePath), "storage_id")
	if excludeRecycleID > 0 {
		recQ = recQ.Where("id != ?", excludeRecycleID)
	}
	var recRefs int64
	if err := recQ.Count(&recRefs).Error; err != nil {
		logger.Warn("scanner: count recycle refs failed, skip blob delete",
			zap.String("path", storagePath), zap.Error(err))
		return false
	}
	return nodeRefs == 0 && verRefs == 0 && recRefs == 0
}
