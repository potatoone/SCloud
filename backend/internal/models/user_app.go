// Package models 定义用户自定义应用数据模型。
// 对应 sc_user_apps 表,见 docs/architecture/data-model.md。
//
// 注意:models/* 归 CONTRACT 独占,本文件按文档定义创建,待 CONTRACT 确认。
package models

import "time"

// UserApp 对应 sc_user_apps 表,用户在 KodBox 风格工作台添加的 iframe 应用。
type UserApp struct {
	ID            string    `gorm:"column:id;primaryKey;size:64"`         // 前端生成/uuid
	UserID        int64     `gorm:"column:user_id;not null"`              // 所属用户
	Name          string    `gorm:"column:name;size:64;not null"`         // 应用名称
	Icon          string    `gorm:"column:icon;size:256"`                 // lucide 图标名或图片 URL
	URL           string    `gorm:"column:url;size:1024;not null"`        // iframe src
	EnableFileAPI bool      `gorm:"column:enable_file_api;default:false"` // 是否注入云盘文件能力
	SortOrder     int       `gorm:"column:sort_order;not null;default:0"` // 排序
	CreatedAt     time.Time `gorm:"column:created_at;autoCreateTime"`
	UpdatedAt     time.Time `gorm:"column:updated_at;autoUpdateTime"`
}

// TableName 指定表名为 sc_user_apps。
func (UserApp) TableName() string {
	return "sc_user_apps"
}
