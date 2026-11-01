// Package repository 的 WebDAV 应用密码数据访问实现。
//
// 对应 sc_app_passwords 表,实现 AppPasswordRepository 接口。
// 应用密码以 bcrypt 哈希存储,仅创建时返回明文。
package repository

import (
	"context"
	"time"

	"gorm.io/gorm"

	"scloud/internal/models"
	"scloud/internal/pkg/id"
)

// appPasswordRepository AppPasswordRepository 接口的 GORM 实现。
type appPasswordRepository struct {
	db *gorm.DB
}

// NewAppPasswordRepository 创建 AppPasswordRepository 实例。
func NewAppPasswordRepository(db *gorm.DB) AppPasswordRepository {
	return &appPasswordRepository{db: db}
}

// FindByID 按 ID 查询应用密码。
func (r *appPasswordRepository) FindByID(ctx context.Context, id int64) (*models.AppPassword, error) {
	var ap models.AppPassword
	if err := txFrom(ctx, r.db).First(&ap, id).Error; err != nil {
		return nil, err
	}
	return &ap, nil
}

// FindByUserID 查询指定用户的全部应用密码。
func (r *appPasswordRepository) FindByUserID(ctx context.Context, userID int64) ([]*models.AppPassword, error) {
	var passwords []*models.AppPassword
	if err := txFrom(ctx, r.db).
		Where("user_id = ?", userID).
		Order("created_at DESC").
		Find(&passwords).Error; err != nil {
		return nil, err
	}
	return passwords, nil
}

// Create 创建应用密码记录。若 ID 未设置则自动生成 Snowflake ID。
func (r *appPasswordRepository) Create(ctx context.Context, ap *models.AppPassword) error {
	if ap.ID == 0 {
		newID, err := id.Next()
		if err != nil {
			return err
		}
		ap.ID = newID
	}
	return txFrom(ctx, r.db).Create(ap).Error
}

// Delete 删除(撤销)指定应用密码。
func (r *appPasswordRepository) Delete(ctx context.Context, id int64) error {
	return txFrom(ctx, r.db).Delete(&models.AppPassword{}, id).Error
}

// UpdateLastUsed 更新应用密码的最后使用时间。
func (r *appPasswordRepository) UpdateLastUsed(ctx context.Context, id int64, t time.Time) error {
	return txFrom(ctx, r.db).Model(&models.AppPassword{}).
		Where("id = ?", id).
		Update("last_used_at", t).Error
}
