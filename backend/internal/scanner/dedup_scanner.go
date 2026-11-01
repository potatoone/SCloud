package scanner

import (
	"context"
	"strings"

	"scloud/internal/models"
	"scloud/internal/pkg/crypto"
	"scloud/internal/pkg/logger"
	"scloud/internal/storage"

	"go.uber.org/zap"
	"gorm.io/gorm"
)

// DedupScanner 文件去重扫描器。
//
// 扫描 sc_nodes 中 storage_path 不符合 Hash-based 内容寻址规范的文件节点,
// 读取磁盘内容计算 SHA-256, 将文件迁移到 blobs/<sha[:2]>/<sha> 路径,
// 并将同内容的多个节点统一指向同一 blob(去重)。
//
// 适用场景:
//   - 从旧版虚拟路径存储升级到 Hash-based CAS 后, 旧文件仍使用原始路径存储
//   - 手动通过 WebDAV 等途径上传的文件未经过秒传去重
//   - 数据库损坏恢复后可能存在重复 blob
//
// 扫描逻辑:
//  1. 逐批查询 storage_path 不以 "blobs/" 开头的文件节点
//  2. 从存储后端读取文件内容, 计算 SHA-256
//  3. 构造 blobPath(sha)(不含扩展名)并移动/删除旧文件
//  4. 更新节点的 storage_path 和 sha256 字段
//  5. 若 blob 已存在(被其他节点引用), 则直接复用, 删除旧文件
//
// 安全性:
//   - 同一 blob 被多个节点共享时不会误删
//   - dryRun 模式下仅报告不执行
//   - 移动失败时回退保持原路径
type DedupScanner struct {
	db         *gorm.DB
	storageMgr storage.Manager
	batch      int
	dryRun     bool
}

// NewDedupScanner 创建文件去重扫描器。
func NewDedupScanner(
	db *gorm.DB,
	storageMgr storage.Manager,
	batchSize int,
	dryRun bool,
) *DedupScanner {
	if batchSize <= 0 {
		batchSize = 100
	}
	return &DedupScanner{
		db:         db,
		storageMgr: storageMgr,
		batch:      batchSize,
		dryRun:     dryRun,
	}
}

func (s *DedupScanner) Name() string { return "dedup" }

func (s *DedupScanner) Run(ctx context.Context) error {
	scanned := 0
	migrated := 0
	deduped := 0 // 去重命中(复用已有 blob)
	errCount := 0

	offset := 0
	for {
		var nodes []*models.Node
		if err := s.db.WithContext(ctx).
			Where("is_dir = ? AND storage_path IS NOT NULL AND storage_path != ''", false).
			Order("id ASC").
			Offset(offset).
			Limit(s.batch).
			Find(&nodes).Error; err != nil {
			logger.Error("dedup scanner: query nodes failed", zap.Error(err))
			return err
		}

		if len(nodes) == 0 {
			break
		}

		for _, node := range nodes {
			storagePath := ptrToStr(node.StoragePath)
			if storagePath == "" {
				continue
			}

			// 跳过已符合 blob 路径规范的节点
			if strings.HasPrefix(storagePath, "blobs/") {
				continue
			}

			scanned++

			// 跳过临时路径
			if strings.HasPrefix(storagePath, ".uploads/") ||
				strings.HasPrefix(storagePath, ".versions/") ||
				strings.HasPrefix(storagePath, ".thumbnails/") {
				logger.Debug("dedup scanner: skipping temp/system path",
					zap.Int64("node_id", node.ID),
					zap.String("storage_path", storagePath))
				continue
			}

			if err := s.dedupNode(ctx, node, &migrated, &deduped); err != nil {
				logger.Error("dedup scanner: dedup node failed",
					zap.Int64("node_id", node.ID),
					zap.String("path", node.Path),
					zap.String("storage_path", storagePath),
					zap.Error(err))
				errCount++
			}
		}

		offset += len(nodes)
		if len(nodes) < s.batch {
			break
		}
	}

	logger.Info("dedup scan summary",
		zap.Int("scanned", scanned),
		zap.Int("migrated", migrated),
		zap.Int("deduped", deduped),
		zap.Int("errors", errCount),
		zap.Bool("dry_run", s.dryRun))
	return nil
}

// dedupNode 对单个非 blob 路径的文件节点执行去重迁移。
func (s *DedupScanner) dedupNode(ctx context.Context, node *models.Node, migrated, deduped *int) error {
	storagePath := ptrToStr(node.StoragePath)

	// 1. 获取存储后端
	st, err := s.storageMgr.Get(node.StorageID)
	if err != nil {
		return err
	}

	// 2. 读取文件内容并计算 SHA-256
	rc, _, err := st.Get(ctx, storagePath)
	if err != nil {
		return err
	}
	sha, err := crypto.SHA256Reader(rc)
	_ = rc.Close()
	if err != nil {
		return err
	}

	// 3. 构造 blob 路径(不含扩展名,与 upload_service 保持同一映射)
	newPath := blobPath(sha)

	// 如果新旧路径相同(不太可能但防御性检查), 仅更新 sha256
	if newPath == storagePath {
		if node.SHA256 == nil || *node.SHA256 != sha {
			if !s.dryRun {
				node.SHA256 = &sha
				if err := s.db.WithContext(ctx).Model(node).
					Update("sha256", sha).Error; err != nil {
					return err
				}
			}
		}
		return nil
	}

	logger.Info("dedup scanner: migrating file to blob path",
		zap.Int64("node_id", node.ID),
		zap.String("old_path", storagePath),
		zap.String("new_path", newPath),
		zap.String("sha256", sha))

	if s.dryRun {
		logger.Info("dry-run: would migrate file",
			zap.Int64("node_id", node.ID),
			zap.String("old_path", storagePath),
			zap.String("new_path", newPath))
		return nil
	}

	// 4. 检查 blob 是否已存在
	blobExists := false
	if _, statErr := st.Stat(ctx, newPath); statErr == nil {
		blobExists = true
	}

	if blobExists {
		// blob 已存在: 复用既有 blob。顺序必须是「先改 DB 指向 → 再删旧对象」:
		// 旧实现先删旧对象再更新 DB,DB 更新失败时节点就指向了一个已删除的路径
		// (blobExists 分支没有回滚,内容不可恢复)。
		if err := s.db.WithContext(ctx).Model(node).
			Updates(map[string]any{
				"storage_path": newPath,
				"sha256":       sha,
			}).Error; err != nil {
			return err
		}
		// 删除旧对象前必须做引用计数:DB 恢复/历史副本下可能有其他节点仍指向
		// 同一旧路径,盲目删除会让那些节点 404(随后被一致性扫描清节点、扣配额)。
		if isBlobUnreferenced(ctx, s.db, node.StorageID, storagePath, node.ID, 0) {
			if delErr := st.Delete(ctx, storagePath); delErr != nil {
				logger.Warn("dedup scanner: delete old file failed (blob reused, non-critical)",
					zap.Int64("node_id", node.ID),
					zap.String("old_path", storagePath),
					zap.Error(delErr))
			}
		} else {
			logger.Info("dedup scanner: old file still referenced, keeping it",
				zap.Int64("node_id", node.ID),
				zap.String("old_path", storagePath))
		}
		*deduped++
		return nil
	} else {
		// blob 不存在: 移动旧文件到 blob 路径
		if moveErr := st.Move(ctx, storagePath, newPath); moveErr != nil {
			logger.Warn("dedup scanner: move to blob path failed, keeping original",
				zap.Int64("node_id", node.ID),
				zap.String("from", storagePath),
				zap.String("to", newPath),
				zap.Error(moveErr))
			// 移动失败, 仅更新 sha256, 保持原路径
			node.SHA256 = &sha
			_ = s.db.WithContext(ctx).Model(node).
				Update("sha256", sha).Error
			return moveErr
		}
		*migrated++
	}

	// 5. 更新数据库: storage_path + sha256。
	// 只有"移动到新路径"分支会走到这里(blobExists 分支已提前 return)。
	if err := s.db.WithContext(ctx).Model(node).
		Updates(map[string]any{
			"storage_path": newPath,
			"sha256":       sha,
		}).Error; err != nil {
		// 数据库更新失败但文件已移动 — 移回原路径,避免节点指向不存在的新路径。
		logger.Error("dedup scanner: db update failed after file move, attempting rollback",
			zap.Int64("node_id", node.ID),
			zap.String("new_path", newPath),
			zap.Error(err))
		_ = st.Move(ctx, newPath, storagePath)
		return err
	}

	return nil
}

// blobPath 返回内容寻址存储路径: blobs/<sha[:2]>/<sha>。
// 不含扩展名:同一 sha 恒同路径。与 upload_service.go 中的同名函数保持一致。
func blobPath(sha string) string {
	if len(sha) >= 2 {
		return "blobs/" + sha[:2] + "/" + sha
	}
	return "blobs/" + sha
}

var _ Scanner = (*DedupScanner)(nil)
