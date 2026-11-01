// Package repository 的用户组数据访问实现。
//
// 对应 sc_groups / sc_user_groups 表,实现 GroupRepository 接口。
package repository

import (
	"context"

	"gorm.io/gorm"

	"scloud/internal/models"
	"scloud/internal/pkg/id"
)

// groupRepository GroupRepository 接口的 GORM 实现。
type groupRepository struct {
	db *gorm.DB
}

// NewGroupRepository 创建 GroupRepository 实例。
func NewGroupRepository(db *gorm.DB) GroupRepository {
	return &groupRepository{db: db}
}

// conn 返回当前 context 关联的 *gorm.DB(事务或基础连接)。
func (r *groupRepository) conn(ctx context.Context) *gorm.DB {
	return txFrom(ctx, r.db).WithContext(ctx)
}

// FindByID 按 ID 查询用户组。
func (r *groupRepository) FindByID(ctx context.Context, id int64) (*models.Group, error) {
	var g models.Group
	if err := r.conn(ctx).First(&g, id).Error; err != nil {
		return nil, err
	}
	return &g, nil
}

// FindByName 按名称查询用户组。
func (r *groupRepository) FindByName(ctx context.Context, name string) (*models.Group, error) {
	var g models.Group
	if err := r.conn(ctx).Where("name = ?", name).First(&g).Error; err != nil {
		return nil, err
	}
	return &g, nil
}

// FindAll 查询全部用户组(不分页,通常组数量有限)。
func (r *groupRepository) FindAll(ctx context.Context) ([]*models.Group, error) {
	var groups []*models.Group
	if err := r.conn(ctx).Order("name ASC").Find(&groups).Error; err != nil {
		return nil, err
	}
	return groups, nil
}

// Create 创建用户组。若 ID 未设置则自动生成 Snowflake ID。
func (r *groupRepository) Create(ctx context.Context, g *models.Group) error {
	if g.ID == 0 {
		newID, err := id.Next()
		if err != nil {
			return err
		}
		g.ID = newID
	}
	return r.conn(ctx).Create(g).Error
}

// Delete 删除用户组。关联的 sc_user_groups 记录由数据库 ON DELETE CASCADE 自动清理。
func (r *groupRepository) Delete(ctx context.Context, id int64) error {
	return r.conn(ctx).Delete(&models.Group{}, id).Error
}

// FindGroupsByUserID 查询用户所属的全部用户组。
func (r *groupRepository) FindGroupsByUserID(ctx context.Context, userID int64) ([]*models.Group, error) {
	var groups []*models.Group
	if err := r.conn(ctx).
		Joins("JOIN sc_user_groups ug ON ug.group_id = sc_groups.id").
		Where("ug.user_id = ?", userID).
		Find(&groups).Error; err != nil {
		return nil, err
	}
	return groups, nil
}

// FindGroupIDsByUserID 查询用户所属的全部用户组 ID。
func (r *groupRepository) FindGroupIDsByUserID(ctx context.Context, userID int64) ([]int64, error) {
	var groupIDs []int64
	if err := r.conn(ctx).
		Table("sc_user_groups").
		Where("user_id = ?", userID).
		Pluck("group_id", &groupIDs).Error; err != nil {
		return nil, err
	}
	return groupIDs, nil
}

// AddUserToGroup 将用户加入用户组。
func (r *groupRepository) AddUserToGroup(ctx context.Context, userID, groupID int64) error {
	ug := &models.UserGroup{UserID: userID, GroupID: groupID}
	return r.conn(ctx).Create(ug).Error
}

// RemoveUserFromGroup 将用户移出用户组。
func (r *groupRepository) RemoveUserFromGroup(ctx context.Context, userID, groupID int64) error {
	return r.conn(ctx).
		Where("user_id = ? AND group_id = ?", userID, groupID).
		Delete(&models.UserGroup{}).Error
}

// FindMembers 分页查询组成员(含用户基础信息),keyword 模糊匹配 username/nickname。
// page 从 1 开始,pageSize 默认 50、上限 500。
func (r *groupRepository) FindMembers(ctx context.Context, groupID int64, page, pageSize int, keyword string) ([]*models.User, int64, error) {
	if page < 1 {
		page = 1
	}
	if pageSize < 1 {
		pageSize = 50
	} else if pageSize > 500 {
		pageSize = 500
	}

	// base 构造成员过滤条件;Count 与 Find 各自使用独立查询,避免复用被 Count 修改的语句。
	base := func() *gorm.DB {
		q := r.conn(ctx).Model(&models.User{}).
			Joins("JOIN sc_user_groups ug ON ug.user_id = sc_users.id").
			Where("ug.group_id = ?", groupID)
		if keyword != "" {
			like := "%" + keyword + "%"
			q = q.Where("sc_users.username LIKE ? OR sc_users.nickname LIKE ?", like, like)
		}
		return q
	}

	var total int64
	if err := base().Count(&total).Error; err != nil {
		return nil, 0, err
	}

	var users []*models.User
	if err := base().
		Order("sc_users.username ASC").
		Offset((page - 1) * pageSize).
		Limit(pageSize).
		Find(&users).Error; err != nil {
		return nil, 0, err
	}
	return users, total, nil
}
