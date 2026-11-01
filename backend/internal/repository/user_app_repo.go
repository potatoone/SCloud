// Package repository 的用户自定义应用数据访问实现。
//
// 对应 sc_user_apps 表,实现 UserAppRepository 接口。
// 注意:repository.go(接口)归 CONTRACT 独占,UserAppRepository 接口暂定义于此,待 CONTRACT 收口。
package repository

import (
	"context"
	"fmt"

	"gorm.io/gorm"

	"scloud/internal/models"
)

// UserAppPatch 用户应用部分更新字段(非 nil 字段参与更新)。
type UserAppPatch struct {
	Name          *string
	Icon          *string
	URL           *string
	EnableFileAPI *bool
}

// UserAppRepository 用户自定义应用数据访问接口。
//
// 注意:此接口按模块文档(docs/api/README.md)定义,
// 暂置于本文件,待 CONTRACT 在 repository.go 中收口。
type UserAppRepository interface {
	// ListByUser 查询指定用户的全部应用,按 sort_order 排序。
	ListByUser(ctx context.Context, userID int64) ([]*models.UserApp, error)
	// GetByID 按 ID 查询单个应用。
	GetByID(ctx context.Context, id string) (*models.UserApp, error)
	// Create 创建用户应用记录。
	Create(ctx context.Context, app *models.UserApp) error
	// Update 按 patch 更新指定应用的非空字段。
	Update(ctx context.Context, id string, patch UserAppPatch) error
	// Delete 删除指定应用。
	Delete(ctx context.Context, id string) error
	// Reorder 在单事务中按下标顺序批量更新 sort_order。
	// 调用方应确保 ids 全部属于指定用户。
	Reorder(ctx context.Context, userID int64, ids []string) error
}

// userAppRepository UserAppRepository 的 GORM 实现。
type userAppRepository struct {
	db *gorm.DB
}

// NewUserAppRepository 创建 UserAppRepository 实例。
func NewUserAppRepository(db *gorm.DB) UserAppRepository {
	return &userAppRepository{db: db}
}

// ListByUser 查询指定用户的全部应用,按 sort_order 排序。
func (r *userAppRepository) ListByUser(ctx context.Context, userID int64) ([]*models.UserApp, error) {
	var apps []*models.UserApp
	if err := txFrom(ctx, r.db).
		Where("user_id = ?", userID).
		Order("sort_order ASC, created_at ASC").
		Find(&apps).Error; err != nil {
		return nil, err
	}
	return apps, nil
}

// GetByID 按 ID 查询单个应用。
func (r *userAppRepository) GetByID(ctx context.Context, id string) (*models.UserApp, error) {
	var app models.UserApp
	if err := txFrom(ctx, r.db).Where("id = ?", id).First(&app).Error; err != nil {
		return nil, err
	}
	return &app, nil
}

// Create 创建用户应用记录。
func (r *userAppRepository) Create(ctx context.Context, app *models.UserApp) error {
	return txFrom(ctx, r.db).Create(app).Error
}

// Update 按 patch 更新指定应用的非空字段。
func (r *userAppRepository) Update(ctx context.Context, id string, patch UserAppPatch) error {
	updates := map[string]interface{}{}
	if patch.Name != nil {
		updates["name"] = *patch.Name
	}
	if patch.Icon != nil {
		updates["icon"] = *patch.Icon
	}
	if patch.URL != nil {
		updates["url"] = *patch.URL
	}
	if patch.EnableFileAPI != nil {
		updates["enable_file_api"] = *patch.EnableFileAPI
	}
	if len(updates) == 0 {
		return nil
	}
	result := txFrom(ctx, r.db).Model(&models.UserApp{}).
		Where("id = ?", id).
		Updates(updates)
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected == 0 {
		return gorm.ErrRecordNotFound
	}
	return nil
}

// Delete 删除指定应用。
func (r *userAppRepository) Delete(ctx context.Context, id string) error {
	result := txFrom(ctx, r.db).Where("id = ?", id).Delete(&models.UserApp{})
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected == 0 {
		return gorm.ErrRecordNotFound
	}
	return nil
}

// Reorder 在单事务中按下标顺序批量更新 sort_order。
// 调用方应确保 ids 全部属于指定用户,本方法仍以 user_id 做二次过滤。
func (r *userAppRepository) Reorder(ctx context.Context, userID int64, ids []string) error {
	return txFrom(ctx, r.db).Transaction(func(tx *gorm.DB) error {
		for i, id := range ids {
			result := tx.Model(&models.UserApp{}).
				Where("id = ? AND user_id = ?", id, userID).
				Update("sort_order", i)
			if result.Error != nil {
				return result.Error
			}
			if result.RowsAffected == 0 {
				return fmt.Errorf("user_app_repo: reorder: id %s not found for user %d", id, userID)
			}
		}
		return nil
	})
}
