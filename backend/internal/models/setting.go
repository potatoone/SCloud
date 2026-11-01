package models

import "gorm.io/datatypes"

// Setting 对应 sc_settings 表,系统设置 KV 存储。
type Setting struct {
	Key   string         `gorm:"column:key;size:64;primaryKey"`
	Value datatypes.JSON `gorm:"column:value;type:jsonb"`
}

// TableName 指定表名为 sc_settings。
func (Setting) TableName() string {
	return "sc_settings"
}
