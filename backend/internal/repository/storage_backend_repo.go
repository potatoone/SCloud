// Package repository 的 StorageBackendRepository GORM 实现。
//
// storage_backend_repo.go 实现 sc_storage_backends 表的 CRUD。
// 该实现原先内联在 cmd/scloud/main.go(包级私有),统计守护进程
// (cmd/scloud-stats)需要同一份数据生成"各存储后端用量"却无法引用,
// 故挪入 repository 包,主进程与统计进程共用。
package repository

import (
	"context"
	"fmt"

	"gorm.io/gorm"

	"scloud/internal/models"
)

// storageBackendRepo 是 StorageBackendRepository 的 GORM 实现。
type storageBackendRepo struct {
	db *gorm.DB
}

// NewStorageBackendRepo 创建 StorageBackendRepository 实例。
func NewStorageBackendRepo(db *gorm.DB) StorageBackendRepository {
	return &storageBackendRepo{db: db}
}

func (r *storageBackendRepo) FindByID(ctx context.Context, id string) (*models.StorageBackend, error) {
	var sb models.StorageBackend
	if err := r.db.WithContext(ctx).Where("id = ?", id).First(&sb).Error; err != nil {
		if err == gorm.ErrRecordNotFound {
			return nil, gorm.ErrRecordNotFound
		}
		return nil, fmt.Errorf("storageBackendRepo: FindByID: %w", err)
	}
	return &sb, nil
}

func (r *storageBackendRepo) FindAll(ctx context.Context) ([]*models.StorageBackend, error) {
	var list []*models.StorageBackend
	if err := r.db.WithContext(ctx).Find(&list).Error; err != nil {
		return nil, fmt.Errorf("storageBackendRepo: FindAll: %w", err)
	}
	return list, nil
}

func (r *storageBackendRepo) FindDefault(ctx context.Context) (*models.StorageBackend, error) {
	var sb models.StorageBackend
	if err := r.db.WithContext(ctx).Where("is_default = ?", true).First(&sb).Error; err != nil {
		if err == gorm.ErrRecordNotFound {
			return nil, gorm.ErrRecordNotFound
		}
		return nil, fmt.Errorf("storageBackendRepo: FindDefault: %w", err)
	}
	return &sb, nil
}

func (r *storageBackendRepo) Create(ctx context.Context, sb *models.StorageBackend) error {
	return r.db.WithContext(ctx).Create(sb).Error
}

func (r *storageBackendRepo) Update(ctx context.Context, sb *models.StorageBackend) error {
	return r.db.WithContext(ctx).Save(sb).Error
}

func (r *storageBackendRepo) Delete(ctx context.Context, id string) error {
	return r.db.WithContext(ctx).Where("id = ?", id).Delete(&models.StorageBackend{}).Error
}

// 编译期接口实现检查。
var _ StorageBackendRepository = (*storageBackendRepo)(nil)
