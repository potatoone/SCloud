package models

// ACLGroup 对应 sc_acl_groups 表,组级权限控制列表。
type ACLGroup struct {
	ID      int64 `gorm:"column:id;primaryKey"`
	NodeID  int64 `gorm:"column:node_id;not null;uniqueIndex:uniq_acl_groups_node_group"`
	GroupID int64 `gorm:"column:group_id;not null;uniqueIndex:uniq_acl_groups_node_group"`
	Perm    int16 `gorm:"column:perm;not null"`
}

// TableName 指定表名为 sc_acl_groups。
func (ACLGroup) TableName() string {
	return "sc_acl_groups"
}
