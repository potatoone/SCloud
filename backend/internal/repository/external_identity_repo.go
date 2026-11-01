// Package repository 的 OAuth 外部身份数据访问实现。
//
// 对应 sc_external_identities 表,实现 ExternalIdentityRepository 接口。
// 用于 OAuth/IM 登录时按 (provider, external_id) 匹配本地用户。
package repository

import (
	"context"
	"fmt"

	"gorm.io/gorm"

	"scloud/internal/models"
	"scloud/internal/pkg/id"
)

// externalIdentityRepository ExternalIdentityRepository 接口的 GORM 实现。
type externalIdentityRepository struct {
	db *gorm.DB
}

// NewExternalIdentityRepository 创建 ExternalIdentityRepository 实例。
func NewExternalIdentityRepository(db *gorm.DB) ExternalIdentityRepository {
	return &externalIdentityRepository{db: db}
}

// FindByID 按 ID 查询外部身份记录。
func (r *externalIdentityRepository) FindByID(ctx context.Context, id int64) (*models.ExternalIdentity, error) {
	var ei models.ExternalIdentity
	if err := txFrom(ctx, r.db).First(&ei, id).Error; err != nil {
		return nil, err
	}
	return &ei, nil
}

// FindByProviderAndExternalID 按 (provider, external_id) 查询外部身份。
// OAuth/IM 登录时使用此方法匹配本地用户。
func (r *externalIdentityRepository) FindByProviderAndExternalID(ctx context.Context, provider, externalID string) (*models.ExternalIdentity, error) {
	var ei models.ExternalIdentity
	if err := txFrom(ctx, r.db).
		Where("provider = ? AND external_id = ?", provider, externalID).
		First(&ei).Error; err != nil {
		return nil, err
	}
	return &ei, nil
}

// FindByUserID 查询指定用户绑定的全部外部身份。
func (r *externalIdentityRepository) FindByUserID(ctx context.Context, userID int64) ([]*models.ExternalIdentity, error) {
	var identities []*models.ExternalIdentity
	if err := txFrom(ctx, r.db).
		Where("user_id = ?", userID).
		Order("created_at DESC").
		Find(&identities).Error; err != nil {
		return nil, err
	}
	return identities, nil
}

// FindByProvider 查询某 provider 下绑定的全部外部身份。
// 供组织同步(org_sync)做缺失用户对比:本地已绑定但源端本轮未出现 → 禁用。
func (r *externalIdentityRepository) FindByProvider(ctx context.Context, provider string) ([]*models.ExternalIdentity, error) {
	var identities []*models.ExternalIdentity
	if err := txFrom(ctx, r.db).
		Where("provider = ?", provider).
		Find(&identities).Error; err != nil {
		return nil, err
	}
	return identities, nil
}

// Create 创建外部身份绑定记录。若 ID 未设置则自动生成 Snowflake ID。
func (r *externalIdentityRepository) Create(ctx context.Context, ei *models.ExternalIdentity) error {
	if ei.ID == 0 {
		newID, err := id.Next()
		if err != nil {
			return err
		}
		ei.ID = newID
	}
	return txFrom(ctx, r.db).Create(ei).Error
}

// Delete 删除(解绑)指定外部身份记录。
func (r *externalIdentityRepository) Delete(ctx context.Context, id int64) error {
	return txFrom(ctx, r.db).Delete(&models.ExternalIdentity{}, id).Error
}

// CreateUserAndIdentity 在同一数据库事务内创建用户并绑定外部身份。
//
// 供 OAuth 自动建号使用,避免"用户创建成功、身份绑定失败"时留下
// 无法通过 OAuth 再次登录、又占用用户名的孤儿用户(数据一致性缺口)。
// user.ID / ei.ID 未设置时自动生成 Snowflake ID,并在事务内把
// ei.UserID 指向 user.ID,保证 user 先行插入以满足外键约束。
//
// 该方法不改变 ExternalIdentityRepository 接口,由具备事务能力的
// GORM 实现额外提供,服务层以可选接口断言使用(测试桩可继续用分步路径)。
func (r *externalIdentityRepository) CreateUserAndIdentity(
	ctx context.Context, user *models.User, ei *models.ExternalIdentity,
) error {
	return txFrom(ctx, r.db).Transaction(func(tx *gorm.DB) error {
		if user.ID == 0 {
			newID, err := id.Next()
			if err != nil {
				return fmt.Errorf("external_identity_repo: generate user id: %w", err)
			}
			user.ID = newID
		}
		if err := tx.Create(user).Error; err != nil {
			return fmt.Errorf("external_identity_repo: create user: %w", err)
		}

		if ei.ID == 0 {
			newID, err := id.Next()
			if err != nil {
				return fmt.Errorf("external_identity_repo: generate identity id: %w", err)
			}
			ei.ID = newID
		}
		ei.UserID = user.ID
		if err := tx.Create(ei).Error; err != nil {
			return fmt.Errorf("external_identity_repo: create identity: %w", err)
		}
		return nil
	})
}
