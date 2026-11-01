// Package repository 的会话数据访问实现。
//
// 对应 sc_sessions 表,实现 SessionRepository 接口。
// refresh token 主存 Redis,此表用于审计与多端管理。
package repository

import (
	"context"

	"gorm.io/gorm"

	"scloud/internal/models"
)

// sessionRepository SessionRepository 接口的 GORM 实现。
type sessionRepository struct {
	db *gorm.DB
}

// NewSessionRepository 创建 SessionRepository 实例。
func NewSessionRepository(db *gorm.DB) SessionRepository {
	return &sessionRepository{db: db}
}

// Create 创建会话记录。ID 为 refresh token 字符串,由 service 层生成。
func (r *sessionRepository) Create(ctx context.Context, s *models.Session) error {
	return txFrom(ctx, r.db).Create(s).Error
}

// FindByID 按 ID(即 refresh token)查询会话。
func (r *sessionRepository) FindByID(ctx context.Context, id string) (*models.Session, error) {
	var s models.Session
	if err := txFrom(ctx, r.db).Where("id = ?", id).First(&s).Error; err != nil {
		return nil, err
	}
	return &s, nil
}

// Delete 删除指定会话。
func (r *sessionRepository) Delete(ctx context.Context, id string) error {
	return txFrom(ctx, r.db).Where("id = ?", id).Delete(&models.Session{}).Error
}

// DeleteByUserID 删除指定用户的全部会话(用于强制下线所有设备)。
func (r *sessionRepository) DeleteByUserID(ctx context.Context, userID int64) error {
	return txFrom(ctx, r.db).Where("user_id = ?", userID).Delete(&models.Session{}).Error
}

// FindByUserID 查询指定用户的全部会话(用于多端管理列表)。
func (r *sessionRepository) FindByUserID(ctx context.Context, userID int64) ([]*models.Session, error) {
	var sessions []*models.Session
	if err := txFrom(ctx, r.db).
		Where("user_id = ?", userID).
		Order("created_at DESC").
		Find(&sessions).Error; err != nil {
		return nil, err
	}
	return sessions, nil
}
