package models

import "time"

// Group 对应 sc_groups 表,存储用户组信息。
type Group struct {
	ID        int64     `gorm:"column:id;primaryKey"`
	Name      string    `gorm:"column:name;size:64;uniqueIndex;not null"`
	CreatedAt time.Time `gorm:"column:created_at;autoCreateTime"`
}

// TableName 指定表名为 sc_groups。
func (Group) TableName() string {
	return "sc_groups"
}
