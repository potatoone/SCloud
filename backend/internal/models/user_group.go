package models

// UserGroup 对应 sc_user_groups 表,用户与组的关联(多对多)。
type UserGroup struct {
	UserID  int64 `gorm:"column:user_id;primaryKey"`
	GroupID int64 `gorm:"column:group_id;primaryKey;index:idx_ug_group"`
}

// TableName 指定表名为 sc_user_groups。
func (UserGroup) TableName() string {
	return "sc_user_groups"
}
