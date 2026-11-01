package models

import "time"

// NodeVersion 对应 sc_node_versions 表,存储文件历史版本。
type NodeVersion struct {
	ID          int64     `gorm:"column:id;primaryKey"`
	NodeID      int64     `gorm:"column:node_id;not null;index:idx_versions_node,priority:1"`
	SHA256      string    `gorm:"column:sha256;size:64;not null"`
	StoragePath string    `gorm:"column:storage_path;size:512;not null"`
	SizeBytes   *int64    `gorm:"column:size_bytes"`
	Mime        *string   `gorm:"column:mime;size:128"`
	Ext         *string   `gorm:"column:ext;size:32"`
	CreatedBy   *int64    `gorm:"column:created_by"`
	CreatedAt   time.Time `gorm:"column:created_at;autoCreateTime;index:idx_versions_node,priority:2"`
}

// TableName 指定表名为 sc_node_versions。
func (NodeVersion) TableName() string {
	return "sc_node_versions"
}
