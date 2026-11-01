package models

import (
	"time"

	"gorm.io/gorm"
)

// Node 对应 sc_nodes 表,存储文件/目录节点元数据。
// 使用 GORM 软删除(deleted_at),删除时仅标记而非物理删除,
// 回收站还原时清除 deleted_at 即可恢复,无需从快照重建节点。
type Node struct {
	ID          int64   `gorm:"column:id;primaryKey"`
	ParentID    *int64  `gorm:"column:parent_id;uniqueIndex:uniq_nodes_parent_name_alive"`
	Name        string  `gorm:"column:name;size:255;not null;uniqueIndex:uniq_nodes_parent_name_alive"`
	Path        string  `gorm:"column:path;size:1024;not null;index:idx_nodes_path;uniqueIndex:uniq_nodes_path_alive"`
	IsDir       bool    `gorm:"column:is_dir;not null;default:false"`
	SizeBytes   int64   `gorm:"column:size_bytes;default:0"`
	StoragePath *string `gorm:"column:storage_path;size:512"`
	// 注意: 不对 (sha256, storage_id) 建唯一索引——hash 去重模型下多节点共享同一
	// blob(秒传/Copy 复用),唯一约束由内容寻址的 storage_path 承担。
	// 原 uniq_nodes_sha_storage_alive 已由迁移 000010 删除。
	StorageID string         `gorm:"column:storage_id;size:32;not null"`
	Mime      *string        `gorm:"column:mime;size:128"`
	Ext       *string        `gorm:"column:ext;size:32"`
	SHA256    *string        `gorm:"column:sha256;size:64;index:idx_nodes_sha256"`
	HasThumb  bool           `gorm:"column:has_thumb;not null;default:false"`
	OwnerID   int64          `gorm:"column:owner_id;not null;index:idx_nodes_owner"`
	CreatedAt time.Time      `gorm:"column:created_at;autoCreateTime"`
	UpdatedAt time.Time      `gorm:"column:updated_at;autoUpdateTime"`
	DeletedAt gorm.DeletedAt `gorm:"column:deleted_at;index:idx_nodes_deleted_at"`
}

// TableName 指定表名为 sc_nodes。
func (Node) TableName() string {
	return "sc_nodes"
}
