package models

// ACLUser 对应 sc_acl_users 表,用户级权限控制列表。
type ACLUser struct {
	ID     int64 `gorm:"column:id;primaryKey"`
	NodeID int64 `gorm:"column:node_id;not null;uniqueIndex:uniq_acl_users_node_user"`
	UserID int64 `gorm:"column:user_id;not null;uniqueIndex:uniq_acl_users_node_user"`
	Perm   int16 `gorm:"column:perm;not null"`
}

// TableName 指定表名为 sc_acl_users。
func (ACLUser) TableName() string {
	return "sc_acl_users"
}
