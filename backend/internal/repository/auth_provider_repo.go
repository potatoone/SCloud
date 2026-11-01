// Package repository 的认证提供商数据访问实现。
package repository

import (
	"context"
	"fmt"

	"gorm.io/gorm"

	"scloud/internal/models"
)

// AuthProviderRepository 认证提供商数据访问接口。
type AuthProviderRepository interface {
	List(ctx context.Context) ([]*models.AuthProvider, error)
	ListByType(ctx context.Context, typ string) ([]*models.AuthProvider, error)
	ListEnabled(ctx context.Context, typ string) ([]*models.AuthProvider, error)
	GetByID(ctx context.Context, id string) (*models.AuthProvider, error)
	Create(ctx context.Context, p *models.AuthProvider) error
	Update(ctx context.Context, p *models.AuthProvider) error
	Delete(ctx context.Context, id string) error
}

type authProviderRepository struct {
	db *gorm.DB
}

func NewAuthProviderRepository(db *gorm.DB) AuthProviderRepository {
	return &authProviderRepository{db: db}
}

func (r *authProviderRepository) List(ctx context.Context) ([]*models.AuthProvider, error) {
	var items []*models.AuthProvider
	if err := txFrom(ctx, r.db).Order("sort_order ASC, created_at ASC").Find(&items).Error; err != nil {
		return nil, err
	}
	return items, nil
}

func (r *authProviderRepository) ListByType(ctx context.Context, typ string) ([]*models.AuthProvider, error) {
	var items []*models.AuthProvider
	if err := txFrom(ctx, r.db).Where("type = ?", typ).Order("sort_order ASC").Find(&items).Error; err != nil {
		return nil, err
	}
	return items, nil
}

func (r *authProviderRepository) ListEnabled(ctx context.Context, typ string) ([]*models.AuthProvider, error) {
	var items []*models.AuthProvider
	if err := txFrom(ctx, r.db).Where("type = ? AND enabled = ?", typ, true).Order("sort_order ASC").Find(&items).Error; err != nil {
		return nil, err
	}
	return items, nil
}

func (r *authProviderRepository) GetByID(ctx context.Context, id string) (*models.AuthProvider, error) {
	var p models.AuthProvider
	if err := txFrom(ctx, r.db).Where("id = ?", id).First(&p).Error; err != nil {
		return nil, fmt.Errorf("auth_provider: not found: %w", err)
	}
	return &p, nil
}

func (r *authProviderRepository) Create(ctx context.Context, p *models.AuthProvider) error {
	return txFrom(ctx, r.db).Create(p).Error
}

// Update 定向更新认证提供商的可变字段(name/enabled/config/sort_order),
// 而非 Save 全字段。Select + Updates 会包含 Enabled 的零值(false),
// 与 service 层"显式传入 enabled=false 即停用"的语义一致。
func (r *authProviderRepository) Update(ctx context.Context, p *models.AuthProvider) error {
	return txFrom(ctx, r.db).Model(p).
		Select("name", "enabled", "config", "sort_order").
		Updates(p).Error
}

func (r *authProviderRepository) Delete(ctx context.Context, id string) error {
	return txFrom(ctx, r.db).Where("id = ?", id).Delete(&models.AuthProvider{}).Error
}
