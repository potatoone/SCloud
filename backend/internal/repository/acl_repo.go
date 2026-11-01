// Package repository 的 ACLRepository GORM 实现。
//
// acl_repo.go 实现 sc_acl_users / sc_acl_groups 表的 CRUD,
// 并提供 HasAnyACL 方法用于权限继承计算(查找最近有 ACL 的祖先节点)。
package repository

import (
	"context"
	"errors"
	"fmt"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"scloud/internal/models"
)

// ============================================================================
// aclRepo — ACLRepository 实现
// ============================================================================

// ACLRepositoryExt 扩展 ACLRepository 接口,增加 HasAnyACL 方法。
// NewACLRepo 返回此接口,使 PermissionService 可通过扩展接口调用 HasAnyACL。
type ACLRepositoryExt interface {
	ACLRepository
	// HasAnyACL 检查指定节点是否存在任何 ACL 记录(用户级或组级)。
	HasAnyACL(ctx context.Context, nodeID int64) (bool, error)
}

// aclRepo 是 ACLRepository 接口的 GORM 实现。
type aclRepo struct {
	db *gorm.DB
}

// NewACLRepo 创建 ACLRepository 实例,返回扩展接口 ACLRepositoryExt。
func NewACLRepo(db *gorm.DB) ACLRepositoryExt {
	return &aclRepo{db: db}
}

// conn 返回当前 context 关联的 *gorm.DB(事务或基础连接)。
func (r *aclRepo) conn(ctx context.Context) *gorm.DB {
	return txFrom(ctx, r.db).WithContext(ctx)
}

// ============================================================================
// 用户级 ACL
// ============================================================================

// FindUserACL 查询指定节点上指定用户的 ACL。
// 无记录时返回 gorm.ErrRecordNotFound。
func (r *aclRepo) FindUserACL(ctx context.Context, nodeID, userID int64) (*models.ACLUser, error) {
	var acl models.ACLUser
	err := r.conn(ctx).
		First(&acl, "node_id = ? AND user_id = ?", nodeID, userID).
		Error
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, gorm.ErrRecordNotFound
		}
		return nil, fmt.Errorf("acl_repo: FindUserACL node=%d user=%d: %w", nodeID, userID, err)
	}
	return &acl, nil
}

// FindUserACLsByNodeIDs 批量查询多个节点上指定用户的 ACL。
// 用于权限计算时一次性获取祖先链上的所有用户 ACL。
func (r *aclRepo) FindUserACLsByNodeIDs(ctx context.Context, nodeIDs []int64, userID int64) ([]*models.ACLUser, error) {
	if len(nodeIDs) == 0 {
		return nil, nil
	}
	var acls []*models.ACLUser
	err := r.conn(ctx).
		Where("node_id IN ? AND user_id = ?", nodeIDs, userID).
		Find(&acls).Error
	if err != nil {
		return nil, fmt.Errorf("acl_repo: FindUserACLsByNodeIDs: %w", err)
	}
	return acls, nil
}

// SetUserACL 设置或更新用户级 ACL(upsert)。
// 如果 (node_id, user_id) 已存在则更新 perm,否则插入新记录。
//
// 使用数据库原生 ON CONFLICT 单语句 upsert,消除 "先查后写" 在并发下的
// 竞态(两个并发请求都查不到记录 → 都尝试插入 → 其一触发唯一约束错误)。
func (r *aclRepo) SetUserACL(ctx context.Context, acl *models.ACLUser) error {
	if err := r.conn(ctx).Clauses(clause.OnConflict{
		Columns:   []clause.Column{{Name: "node_id"}, {Name: "user_id"}},
		DoUpdates: clause.AssignmentColumns([]string{"perm"}),
	}).Create(acl).Error; err != nil {
		return fmt.Errorf("acl_repo: SetUserACL upsert: %w", err)
	}
	return nil
}

// ListUserACLs 列出指定节点上的全部用户级 ACL。
// 节点无用户级 ACL 时返回空切片(非错误),与 FindGroupACLs 的空组语义保持一致。
func (r *aclRepo) ListUserACLs(ctx context.Context, nodeID int64) ([]*models.ACLUser, error) {
	var acls []*models.ACLUser
	if err := r.conn(ctx).Where("node_id = ?", nodeID).Find(&acls).Error; err != nil {
		return nil, fmt.Errorf("acl_repo: ListUserACLs node=%d: %w", nodeID, err)
	}
	return acls, nil
}

// DeleteUserACL 删除指定节点上指定用户的 ACL。
func (r *aclRepo) DeleteUserACL(ctx context.Context, nodeID, userID int64) error {
	if err := r.conn(ctx).
		Where("node_id = ? AND user_id = ?", nodeID, userID).
		Delete(&models.ACLUser{}).Error; err != nil {
		return fmt.Errorf("acl_repo: DeleteUserACL: %w", err)
	}
	return nil
}

// ============================================================================
// 组级 ACL
// ============================================================================

// FindGroupACLs 查询指定节点上多个用户组的 ACL。
// groupIDs 为空时返回 nil,无错误。
func (r *aclRepo) FindGroupACLs(ctx context.Context, nodeID int64, groupIDs []int64) ([]*models.ACLGroup, error) {
	if len(groupIDs) == 0 {
		return nil, nil
	}
	var acls []*models.ACLGroup
	err := r.conn(ctx).
		Where("node_id = ? AND group_id IN ?", nodeID, groupIDs).
		Find(&acls).Error
	if err != nil {
		return nil, fmt.Errorf("acl_repo: FindGroupACLs: %w", err)
	}
	return acls, nil
}

// FindGroupACLsByNodeIDs 批量查询多个节点上多个用户组的 ACL。
// 用于权限计算时一次性获取祖先链上的所有组级 ACL。
func (r *aclRepo) FindGroupACLsByNodeIDs(ctx context.Context, nodeIDs []int64, groupIDs []int64) ([]*models.ACLGroup, error) {
	if len(nodeIDs) == 0 || len(groupIDs) == 0 {
		return nil, nil
	}
	var acls []*models.ACLGroup
	err := r.conn(ctx).
		Where("node_id IN ? AND group_id IN ?", nodeIDs, groupIDs).
		Find(&acls).Error
	if err != nil {
		return nil, fmt.Errorf("acl_repo: FindGroupACLsByNodeIDs: %w", err)
	}
	return acls, nil
}

// SetGroupACL 设置或更新组级 ACL(upsert)。
//
// 使用数据库原生 ON CONFLICT 单语句 upsert,消除并发下的 "先查后写" 竞态
// (同 SetUserACL)。
func (r *aclRepo) SetGroupACL(ctx context.Context, acl *models.ACLGroup) error {
	if err := r.conn(ctx).Clauses(clause.OnConflict{
		Columns:   []clause.Column{{Name: "node_id"}, {Name: "group_id"}},
		DoUpdates: clause.AssignmentColumns([]string{"perm"}),
	}).Create(acl).Error; err != nil {
		return fmt.Errorf("acl_repo: SetGroupACL upsert: %w", err)
	}
	return nil
}

// ListGroupACLs 列出指定节点上的全部组级 ACL。
func (r *aclRepo) ListGroupACLs(ctx context.Context, nodeID int64) ([]*models.ACLGroup, error) {
	var acls []*models.ACLGroup
	if err := r.conn(ctx).Where("node_id = ?", nodeID).Find(&acls).Error; err != nil {
		return nil, fmt.Errorf("acl_repo: ListGroupACLs node=%d: %w", nodeID, err)
	}
	return acls, nil
}

// FindGrantedNodeIDs 查询某用户被显式授予 ACL 的全部节点 ID(用户级 ∪ 组级去重)。
//
// 注意这只覆盖"显式授予"的节点;实际可访问范围还包含这些节点的整个子树,
// 并且会被子树内更近的 ACL 收窄。两件事都由调用方按 path 前缀处理
// (见 service.PgSearcher.sharedSearchScopeOf / shadowedSubtrees)。
func (r *aclRepo) FindGrantedNodeIDs(ctx context.Context, userID int64, groupIDs []int64) ([]int64, error) {
	seen := make(map[int64]bool)
	out := make([]int64, 0, 8)

	var userNodeIDs []int64
	if err := r.conn(ctx).Model(&models.ACLUser{}).
		Where("user_id = ?", userID).
		Pluck("node_id", &userNodeIDs).Error; err != nil {
		return nil, fmt.Errorf("acl_repo: FindGrantedNodeIDs user acls: %w", err)
	}
	for _, id := range userNodeIDs {
		if !seen[id] {
			seen[id] = true
			out = append(out, id)
		}
	}

	if len(groupIDs) > 0 {
		var groupNodeIDs []int64
		if err := r.conn(ctx).Model(&models.ACLGroup{}).
			Where("group_id IN ?", groupIDs).
			Pluck("node_id", &groupNodeIDs).Error; err != nil {
			return nil, fmt.Errorf("acl_repo: FindGrantedNodeIDs group acls: %w", err)
		}
		for _, id := range groupNodeIDs {
			if !seen[id] {
				seen[id] = true
				out = append(out, id)
			}
		}
	}

	return out, nil
}

// DeleteGroupACL 删除指定节点上指定用户组的 ACL。
func (r *aclRepo) DeleteGroupACL(ctx context.Context, nodeID, groupID int64) error {
	if err := r.conn(ctx).
		Where("node_id = ? AND group_id = ?", nodeID, groupID).
		Delete(&models.ACLGroup{}).Error; err != nil {
		return fmt.Errorf("acl_repo: DeleteGroupACL: %w", err)
	}
	return nil
}

// ============================================================================
// 扩展方法(不在 ACLRepository 接口中,供 PermissionService 通过扩展接口调用)
// ============================================================================

// HasAnyACL 检查指定节点是否存在任何 ACL 记录(用户级或组级)。
// 用于权限继承计算:判断当前节点是否有 ACL,无则继续向上查找祖先。
func (r *aclRepo) HasAnyACL(ctx context.Context, nodeID int64) (bool, error) {
	var count int64

	// 先查 sc_acl_users
	if err := r.conn(ctx).
		Model(&models.ACLUser{}).
		Where("node_id = ?", nodeID).
		Count(&count).Error; err != nil {
		return false, fmt.Errorf("acl_repo: HasAnyACL users: %w", err)
	}
	if count > 0 {
		return true, nil
	}

	// 再查 sc_acl_groups
	if err := r.conn(ctx).
		Model(&models.ACLGroup{}).
		Where("node_id = ?", nodeID).
		Count(&count).Error; err != nil {
		return false, fmt.Errorf("acl_repo: HasAnyACL groups: %w", err)
	}
	return count > 0, nil
}
