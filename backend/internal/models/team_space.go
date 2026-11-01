package models

import "time"

// TeamSpace 对应 sc_team_spaces 表,存储管理员创建的团队空间(协作工作区)。
// 与 sc_groups(用户组)不同:用户组是权限授予载体,团队空间是管理员可创建的
// 具体协作单元(含名称/描述/归属),成员通过 sc_team_space_members 关联。
//
// RootPath 是空间在共享空间下的根目录(如 /shared/<name>),成员通过该目录节点上的
// 用户级 ACL 获得访问权。该路径**创建后不再变**:重命名空间只改 Name,不改目录 ——
// 移动目录需重写整棵子树的 path 并逐层失效权限缓存(见 operation_service.Rename),
// 在管理端重建这套逻辑极易漏失效。
type TeamSpace struct {
	ID          int64  `gorm:"column:id;primaryKey"`
	Name        string `gorm:"column:name;size:64;uniqueIndex;not null"`
	Description string `gorm:"column:description;size:255;not null;default:''"`
	// Icon 空间图标短名(与前端 createIcon 的 ICON_MAP 键同口径,如 folder_shared)。
	// 空串表示"用默认图标":图标集随前端增删,故不在库里做枚举约束(见 000024 迁移注释)。
	Icon      string    `gorm:"column:icon;size:64;not null;default:''"`
	OwnerID   int64     `gorm:"column:owner_id;index:idx_ts_owner"`
	RootPath  string    `gorm:"column:root_path;size:1024;not null;default:''"`
	CreatedAt time.Time `gorm:"column:created_at;autoCreateTime"`
	UpdatedAt time.Time `gorm:"column:updated_at;autoUpdateTime"`
}

// TableName 指定表名为 sc_team_spaces。
func (TeamSpace) TableName() string {
	return "sc_team_spaces"
}

// TeamSpaceMember 对应 sc_team_space_members 表,团队空间与成员的多对多关联。
// Perm 是授予该成员在空间根目录上的权限位掩码(与 sc_acl_users.perm 同口径)。
type TeamSpaceMember struct {
	TeamSpaceID int64 `gorm:"column:team_space_id;primaryKey"`
	UserID      int64 `gorm:"column:user_id;primaryKey;index:idx_tsm_user"`
	Perm        int16 `gorm:"column:perm;not null;default:51"`
}

// TableName 指定表名为 sc_team_space_members。
func (TeamSpaceMember) TableName() string {
	return "sc_team_space_members"
}
