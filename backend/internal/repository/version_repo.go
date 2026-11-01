// Package repository 的 VersionRepository GORM 实现。
//
// version_repo.go 实现 sc_node_versions 表的 CRUD,
// 用于文件历史版本管理与还原。
package repository

import (
	"context"
	"errors"
	"fmt"

	"gorm.io/gorm"

	"scloud/internal/models"
)

// ============================================================================
// versionRepo — VersionRepository 实现
// ============================================================================

// versionRepo 是 VersionRepository 接口的 GORM 实现。
type versionRepo struct {
	db *gorm.DB
}

// NewVersionRepo 创建 VersionRepository 实例。
func NewVersionRepo(db *gorm.DB) VersionRepository {
	return &versionRepo{db: db}
}

// conn 返回当前 context 关联的 *gorm.DB(事务或基础连接)。
func (r *versionRepo) conn(ctx context.Context) *gorm.DB {
	return txFrom(ctx, r.db).WithContext(ctx)
}

// ============================================================================
// 查询方法
// ============================================================================

// FindByID 按 ID 查询单个版本记录。
func (r *versionRepo) FindByID(ctx context.Context, id int64) (*models.NodeVersion, error) {
	var v models.NodeVersion
	if err := r.conn(ctx).First(&v, "id = ?", id).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, gorm.ErrRecordNotFound
		}
		return nil, fmt.Errorf("version_repo: FindByID %d: %w", id, err)
	}
	return &v, nil
}

// FindByNodeID 查询指定节点的历史版本(分页,按创建时间倒序)。
// nodeID <= 0 表示不限节点(全量),供 VersionScanner 的全局版本清理使用;
// 此前无此分支时传 0 会生成 "node_id = 0" 恒空条件,扫描器每轮空转。
func (r *versionRepo) FindByNodeID(ctx context.Context, nodeID int64, opts ListOptions) ([]*models.NodeVersion, int64, error) {
	db := r.conn(ctx).Model(&models.NodeVersion{})
	if nodeID > 0 {
		db = db.Where("node_id = ?", nodeID)
	}

	var total int64
	if err := db.Count(&total).Error; err != nil {
		return nil, 0, fmt.Errorf("version_repo: FindByNodeID count: %w", err)
	}

	// 按创建时间倒序
	db = db.Order("created_at DESC")
	if opts.Page > 0 && opts.PageSize > 0 {
		offset := (opts.Page - 1) * opts.PageSize
		db = db.Offset(offset).Limit(opts.PageSize)
	}

	var versions []*models.NodeVersion
	if err := db.Find(&versions).Error; err != nil {
		return nil, 0, fmt.Errorf("version_repo: FindByNodeID query: %w", err)
	}
	return versions, total, nil
}

// CountBySha256Excluding 统计除 excludeID 外,sha256 相同的版本记录数量。
// 供版本清理前的引用计数使用:同一 sha 的其他版本(可能属于其他节点)
// 也引用同一 blob,引用数 >0 时不得物理删除 blob。
func (r *versionRepo) CountBySha256Excluding(ctx context.Context, sha256 string, excludeID int64) (int64, error) {
	var count int64
	if err := r.conn(ctx).Model(&models.NodeVersion{}).
		Where("sha256 = ? AND id != ?", sha256, excludeID).
		Count(&count).Error; err != nil {
		return 0, fmt.Errorf("version_repo: CountBySha256Excluding: %w", err)
	}
	return count, nil
}

// ============================================================================
// 写入方法
// ============================================================================

// Create 创建新版本记录。
func (r *versionRepo) Create(ctx context.Context, v *models.NodeVersion) error {
	if err := r.conn(ctx).Create(v).Error; err != nil {
		return fmt.Errorf("version_repo: Create: %w", err)
	}
	return nil
}

// Delete 按 ID 删除版本记录。
func (r *versionRepo) Delete(ctx context.Context, id int64) error {
	if err := r.conn(ctx).Delete(&models.NodeVersion{}, "id = ?", id).Error; err != nil {
		return fmt.Errorf("version_repo: Delete %d: %w", id, err)
	}
	return nil
}

// DeleteOldVersions 删除指定节点的旧版本,仅保留最近 keep 个。
// 按创建时间倒序排列,删除排名 > keep 的记录。
func (r *versionRepo) DeleteOldVersions(ctx context.Context, nodeID int64, keep int) error {
	if keep <= 0 {
		// keep <= 0 表示全部删除
		if err := r.conn(ctx).
			Where("node_id = ?", nodeID).
			Delete(&models.NodeVersion{}).Error; err != nil {
			return fmt.Errorf("version_repo: DeleteOldVersions all: %w", err)
		}
		return nil
	}

	// 子查询:找出要保留的版本 ID(按创建时间倒序前 keep 个)
	// DELETE FROM sc_node_versions WHERE node_id = ? AND id NOT IN (
	//   SELECT id FROM sc_node_versions WHERE node_id = ? ORDER BY created_at DESC LIMIT ?
	// )
	subQuery := r.conn(ctx).
		Model(&models.NodeVersion{}).
		Where("node_id = ?", nodeID).
		Order("created_at DESC").
		Limit(keep).
		Select("id")

	if err := r.conn(ctx).
		Where("node_id = ? AND id NOT IN (?)", nodeID, subQuery).
		Delete(&models.NodeVersion{}).Error; err != nil {
		return fmt.Errorf("version_repo: DeleteOldVersions keep=%d: %w", keep, err)
	}
	return nil
}

// DeleteOldVersionsReturnPaths 删除指定节点的旧版本(仅保留最近 keep 个),
// 并返回被删除版本对应的存储路径(storage_path 非空、已去重)。
//
// 背景:DeleteOldVersions 只删除 sc_node_versions 记录,.versions/<nodeID>/<sha>
// 下的存储对象会永久残留,造成存储泄漏。本方法在删除记录前收集将被删除版本的
// storage_path 返回给调用方,由调用方在删除记录后清理存储对象。
//
// 调用方清理约束(重要):
//   - 同一 sha256 的版本可能被其他节点/版本共享(内容寻址去重),因此不能直接
//     删除返回路径对应的 blob;需先做引用计数判断(参照 CountBySha256Excluding
//     与 recycleRepo.CountBlobReferences),仅当无其他版本/存活节点引用时才物理删除。
//   - select 与 delete 之间存在并发窗口(期间新增的版本不在此返回列表内),但不会
//     误删仍被引用的 blob——调用方清理前仍以引用计数为准。
//
// 注:当前 scloud-scanner 的版本清理与回收站清理仍调用 DeleteOldVersions
// (只删记录,blob 交由 BlobGC 兜底);如需在本扫描链路直接回收 .versions/ 对象,
// 调用方应改用本方法并按上述约束清理。
func (r *versionRepo) DeleteOldVersionsReturnPaths(ctx context.Context, nodeID int64, keep int) ([]string, error) {
	q := r.conn(ctx).Model(&models.NodeVersion{}).Where("node_id = ?", nodeID)
	if keep > 0 {
		subQuery := r.conn(ctx).
			Model(&models.NodeVersion{}).
			Where("node_id = ?", nodeID).
			Order("created_at DESC").
			Limit(keep).
			Select("id")
		q = q.Where("id NOT IN (?)", subQuery)
	}

	var rows []models.NodeVersion
	if err := q.Select("id", "storage_path").Find(&rows).Error; err != nil {
		return nil, fmt.Errorf("version_repo: DeleteOldVersionsReturnPaths select: %w", err)
	}
	if len(rows) == 0 {
		return nil, nil
	}

	ids := make([]int64, 0, len(rows))
	paths := make([]string, 0, len(rows))
	seen := make(map[string]struct{}, len(rows))
	for _, v := range rows {
		ids = append(ids, v.ID)
		if v.StoragePath == "" {
			continue
		}
		if _, ok := seen[v.StoragePath]; ok {
			continue
		}
		seen[v.StoragePath] = struct{}{}
		paths = append(paths, v.StoragePath)
	}

	if err := r.conn(ctx).Where("id IN ?", ids).Delete(&models.NodeVersion{}).Error; err != nil {
		return nil, fmt.Errorf("version_repo: DeleteOldVersionsReturnPaths delete: %w", err)
	}
	return paths, nil
}

// 确保 versionRepo 实现扩展接口(编译期检查)。
var _ VersionCleanupRepository = (*versionRepo)(nil)
