// Package repository 的团队空间数据访问实现。
//
// 对应 sc_team_spaces / sc_team_space_members 表,实现 TeamSpaceRepository 接口。
// 成员管理范式与 group_repo.go 完全一致(分页 + 关键词搜索,page 从 1 开始)。
package repository

import (
	"context"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"scloud/internal/models"
	"scloud/internal/pkg/id"
)

// teamSpaceRepository TeamSpaceRepository 接口的 GORM 实现。
type teamSpaceRepository struct {
	db *gorm.DB
}

// NewTeamSpaceRepository 创建 TeamSpaceRepository 实例。
func NewTeamSpaceRepository(db *gorm.DB) TeamSpaceRepository {
	return &teamSpaceRepository{db: db}
}

// conn 返回当前 context 关联的 *gorm.DB(事务或基础连接)。
func (r *teamSpaceRepository) conn(ctx context.Context) *gorm.DB {
	return txFrom(ctx, r.db).WithContext(ctx)
}

// FindByID 按 ID 查询团队空间。
func (r *teamSpaceRepository) FindByID(ctx context.Context, id int64) (*models.TeamSpace, error) {
	var ts models.TeamSpace
	if err := r.conn(ctx).First(&ts, id).Error; err != nil {
		return nil, err
	}
	return &ts, nil
}

// FindByName 按名称查询团队空间。
func (r *teamSpaceRepository) FindByName(ctx context.Context, name string) (*models.TeamSpace, error) {
	var ts models.TeamSpace
	if err := r.conn(ctx).Where("name = ?", name).First(&ts).Error; err != nil {
		return nil, err
	}
	return &ts, nil
}

// FindAll 查询全部团队空间(不分页,通常数量有限),按名称升序。
func (r *teamSpaceRepository) FindAll(ctx context.Context) ([]*models.TeamSpace, error) {
	var list []*models.TeamSpace
	if err := r.conn(ctx).Order("name ASC").Find(&list).Error; err != nil {
		return nil, err
	}
	return list, nil
}

// Create 创建团队空间。若 ID 未设置则自动生成 Snowflake ID。
func (r *teamSpaceRepository) Create(ctx context.Context, ts *models.TeamSpace) error {
	if ts.ID == 0 {
		newID, err := id.Next()
		if err != nil {
			return err
		}
		ts.ID = newID
	}
	return r.conn(ctx).Create(ts).Error
}

// Update 更新团队空间的名称、描述与图标(部分字段)。
// 不含 root_path:根目录创建后不变,改名不改目录(见 models.TeamSpace 注释)。
func (r *teamSpaceRepository) Update(ctx context.Context, ts *models.TeamSpace) error {
	return r.conn(ctx).Model(ts).Updates(map[string]interface{}{
		"name":        ts.Name,
		"description": ts.Description,
		"icon":        ts.Icon,
	}).Error
}

// UpdateRootPath 单独更新空间根目录。
func (r *teamSpaceRepository) UpdateRootPath(ctx context.Context, id int64, rootPath string) error {
	return r.conn(ctx).Model(&models.TeamSpace{}).
		Where("id = ?", id).
		Update("root_path", rootPath).Error
}

// FindByRootPath 按根目录路径查询团队空间。
func (r *teamSpaceRepository) FindByRootPath(ctx context.Context, rootPath string) (*models.TeamSpace, error) {
	var ts models.TeamSpace
	if err := r.conn(ctx).Where("root_path = ?", rootPath).First(&ts).Error; err != nil {
		return nil, err
	}
	return &ts, nil
}

// Delete 删除团队空间。关联的 sc_team_space_members 由数据库 ON DELETE CASCADE 自动清理。
//
// 注意:本方法只删空间行,**不动目录与内容** —— 空间目录里的数据属于用户文件,
// 随空间删除而递归软删会连带产生回收站记录并影响属主配额,属于数据破坏。
// 成员的 ACL 回收由 service 层在调用本方法前完成。
func (r *teamSpaceRepository) Delete(ctx context.Context, id int64) error {
	return r.conn(ctx).Delete(&models.TeamSpace{}, id).Error
}

// SetMember 写入成员及其权限位掩码;已存在则更新掩码(upsert)。
func (r *teamSpaceRepository) SetMember(ctx context.Context, userID, spaceID int64, perm int16) error {
	m := &models.TeamSpaceMember{UserID: userID, TeamSpaceID: spaceID, Perm: perm}
	return r.conn(ctx).Clauses(clause.OnConflict{
		Columns:   []clause.Column{{Name: "team_space_id"}, {Name: "user_id"}},
		DoUpdates: clause.AssignmentColumns([]string{"perm"}),
	}).Create(m).Error
}

// RemoveUserFromSpace 将用户移出团队空间。
func (r *teamSpaceRepository) RemoveUserFromSpace(ctx context.Context, userID, spaceID int64) error {
	return r.conn(ctx).
		Where("user_id = ? AND team_space_id = ?", userID, spaceID).
		Delete(&models.TeamSpaceMember{}).Error
}

// FindMembers 分页查询团队空间成员(含用户基础信息),keyword 模糊匹配 username/nickname。
// page 从 1 开始,pageSize 默认 50、上限 500。
func (r *teamSpaceRepository) FindMembers(ctx context.Context, spaceID int64, page, pageSize int, keyword string) ([]*models.User, int64, error) {
	if page < 1 {
		page = 1
	}
	if pageSize < 1 {
		pageSize = 50
	} else if pageSize > 500 {
		pageSize = 500
	}

	base := func() *gorm.DB {
		q := r.conn(ctx).Model(&models.User{}).
			Joins("JOIN sc_team_space_members tsm ON tsm.user_id = sc_users.id").
			Where("tsm.team_space_id = ?", spaceID)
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

// FindPermsByUserIDs 批量取指定成员的权限位掩码(userID → perm)。
// userIDs 为空时直接返回空 map(避免生成 `IN ()` 这类非法 SQL)。
func (r *teamSpaceRepository) FindPermsByUserIDs(ctx context.Context, spaceID int64, userIDs []int64) (map[int64]int16, error) {
	perms := make(map[int64]int16, len(userIDs))
	if len(userIDs) == 0 {
		return perms, nil
	}
	var members []*models.TeamSpaceMember
	if err := r.conn(ctx).
		Where("team_space_id = ? AND user_id IN ?", spaceID, userIDs).
		Find(&members).Error; err != nil {
		return nil, err
	}
	for _, m := range members {
		perms[m.UserID] = m.Perm
	}
	return perms, nil
}

// CountMembersBySpaces 批量统计各空间的成员数。spaceIDs 为空时返回空 map。
func (r *teamSpaceRepository) CountMembersBySpaces(ctx context.Context, spaceIDs []int64) (map[int64]int64, error) {
	counts := make(map[int64]int64, len(spaceIDs))
	if len(spaceIDs) == 0 {
		return counts, nil
	}
	type row struct {
		SpaceID int64
		Cnt     int64
	}
	var rows []row
	if err := r.conn(ctx).
		Model(&models.TeamSpaceMember{}).
		Select("team_space_id AS space_id, COUNT(*) AS cnt").
		Where("team_space_id IN ?", spaceIDs).
		Group("team_space_id").
		Scan(&rows).Error; err != nil {
		return nil, err
	}
	for _, rr := range rows {
		counts[rr.SpaceID] = rr.Cnt
	}
	return counts, nil
}

// FindSpacesByUser 查询指定用户作为成员所属的团队空间,并返回其在每个空间根目录上的权限位掩码。
// 供成员视角列表(GET /me/team-spaces)使用:成员只能看到自己加入的空间,且附上本人的权限位。
func (r *teamSpaceRepository) FindSpacesByUser(ctx context.Context, userID int64) ([]*models.TeamSpace, map[int64]int16, error) {
	type spaceRow struct {
		models.TeamSpace
		Perm int16 `gorm:"column:perm"`
	}
	var rows []spaceRow
	if err := r.conn(ctx).
		Model(&models.TeamSpace{}).
		Joins("JOIN sc_team_space_members tsm ON tsm.team_space_id = sc_team_spaces.id").
		Where("tsm.user_id = ?", userID).
		Select("sc_team_spaces.*, tsm.perm AS perm").
		Order("sc_team_spaces.name ASC").
		Find(&rows).Error; err != nil {
		return nil, nil, err
	}

	// 拆成空间切片 + (spaceID → 本人权限) 映射。row 的 TeamSpace 是内嵌值,取地址前
	// 先拷出一份,避免后续遍历共用同一底层结构(嵌入结构体字段会随循环复用同一地址)。
	spaces := make([]*models.TeamSpace, 0, len(rows))
	perms := make(map[int64]int16, len(rows))
	for i := range rows {
		ts := rows[i].TeamSpace
		spaces = append(spaces, &ts)
		perms[ts.ID] = rows[i].Perm
	}
	return spaces, perms, nil
}

// FindMembersWithPerm 分页查询成员及其权限位掩码。
// 供"删除空间前逐一回收成员 ACL"使用:回收只需要 (user_id, perm),
// 不必 JOIN 用户表;pageSize 由调用方给定(服务层按 500 分批循环)。
func (r *teamSpaceRepository) FindMembersWithPerm(ctx context.Context, spaceID int64, page, pageSize int) ([]*models.TeamSpaceMember, error) {
	if page < 1 {
		page = 1
	}
	if pageSize < 1 {
		pageSize = 500
	}
	var members []*models.TeamSpaceMember
	if err := r.conn(ctx).
		Where("team_space_id = ?", spaceID).
		Order("user_id ASC").
		Offset((page - 1) * pageSize).
		Limit(pageSize).
		Find(&members).Error; err != nil {
		return nil, err
	}
	return members, nil
}

// IsMember 判断指定用户是否为某团队空间的成员。
func (r *teamSpaceRepository) IsMember(ctx context.Context, spaceID, userID int64) (bool, error) {
	var cnt int64
	if err := r.conn(ctx).Model(&models.TeamSpaceMember{}).
		Where("team_space_id = ? AND user_id = ?", spaceID, userID).
		Count(&cnt).Error; err != nil {
		return false, err
	}
	return cnt > 0, nil
}
