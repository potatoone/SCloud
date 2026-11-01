// Package repository 的 FavoriteRepository GORM 实现。
//
// favorite_repo.go 实现 sc_favorites 表的 CRUD,包括:
//   - 按用户分页查询收藏列表
//   - 收藏/取消收藏
//   - 按节点 ID 批量清理(节点删除时联动)
package repository

import (
	"context"
	"fmt"

	"gorm.io/gorm"

	"scloud/internal/models"
)

// ============================================================================
// favoriteRepo — FavoriteRepository 实现
// ============================================================================

// favoriteRepo 是 FavoriteRepository 接口的 GORM 实现。
type favoriteRepo struct {
	db *gorm.DB
}

// NewFavoriteRepo 创建 FavoriteRepository 实例。
func NewFavoriteRepo(db *gorm.DB) FavoriteRepository {
	return &favoriteRepo{db: db}
}

// conn 返回当前 context 关联的 *gorm.DB(事务或基础连接)。
func (r *favoriteRepo) conn(ctx context.Context) *gorm.DB {
	return txFrom(ctx, r.db).WithContext(ctx)
}

// FindByUserID 按用户 ID 分页查询收藏列表(按创建时间倒序)。
func (r *favoriteRepo) FindByUserID(ctx context.Context, userID int64, opts ListOptions) ([]*models.Favorite, int64, error) {
	db := r.conn(ctx).Model(&models.Favorite{}).Where("user_id = ?", userID)

	var total int64
	if err := db.Count(&total).Error; err != nil {
		return nil, 0, fmt.Errorf("favorite_repo: FindByUserID count: %w", err)
	}

	db = db.Order("created_at DESC")
	if opts.Page > 0 && opts.PageSize > 0 {
		offset := (opts.Page - 1) * opts.PageSize
		db = db.Offset(offset).Limit(opts.PageSize)
	}

	var favorites []*models.Favorite
	if err := db.Find(&favorites).Error; err != nil {
		return nil, 0, fmt.Errorf("favorite_repo: FindByUserID query: %w", err)
	}
	return favorites, total, nil
}

// Create 创建收藏记录。
// (user_id, node_id) 为联合主键,重复收藏时返回唯一约束冲突错误。
func (r *favoriteRepo) Create(ctx context.Context, f *models.Favorite) error {
	if err := r.conn(ctx).Create(f).Error; err != nil {
		return fmt.Errorf("favorite_repo: Create: %w", err)
	}
	return nil
}

// Delete 删除指定用户对指定节点的收藏。
func (r *favoriteRepo) Delete(ctx context.Context, userID, nodeID int64) error {
	result := r.conn(ctx).
		Where("user_id = ? AND node_id = ?", userID, nodeID).
		Delete(&models.Favorite{})
	if result.Error != nil {
		return fmt.Errorf("favorite_repo: Delete user=%d node=%d: %w", userID, nodeID, result.Error)
	}
	if result.RowsAffected == 0 {
		return gorm.ErrRecordNotFound
	}
	return nil
}

// DeleteByNodeID 按 node ID 删除所有用户的收藏(节点被彻底删除时联动清理)。
func (r *favoriteRepo) DeleteByNodeID(ctx context.Context, nodeID int64) error {
	if err := r.conn(ctx).
		Where("node_id = ?", nodeID).
		Delete(&models.Favorite{}).Error; err != nil {
		return fmt.Errorf("favorite_repo: DeleteByNodeID %d: %w", nodeID, err)
	}
	return nil
}
