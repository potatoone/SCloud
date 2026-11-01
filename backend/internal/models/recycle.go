package models

import "time"

// Recycle 对应 sc_recycle 表,回收站(节点快照)。
// 删除时 node 被物理删除,回收记录保存完整节点快照以支持还原。
// 还原时从快照重建 node(复用原 node_id),恢复路径与父子关系。
type Recycle struct {
	ID     int64  `gorm:"column:id;primaryKey"`
	NodeID int64  `gorm:"column:node_id;not null;index:idx_recycle_node"`
	Path   string `gorm:"column:path;size:1024;not null"`
	// DeletedBy / OwnerID 的检索索引是"归属列 + deleted_at DESC + id DESC"复合索引
	// (idx_recycle_deleted_by_time / idx_recycle_owner_time,见迁移 000022):
	// DESC 排序无法用 GORM tag 表达,故不在此声明;
	// 原先的单列索引 idx_recycle_user 已被复合索引前缀覆盖并在该迁移中删除。
	DeletedBy int64      `gorm:"column:deleted_by;not null"`
	DeletedAt time.Time  `gorm:"column:deleted_at;autoCreateTime"`
	ExpireAt  *time.Time `gorm:"column:expire_at;index:idx_recycle_expire"`

	// ---- 节点快照(删除时拷贝,还原时用于重建 node)----
	Name        string  `gorm:"column:name;size:255"`
	IsDir       bool    `gorm:"column:is_dir;not null;default:false"`
	SizeBytes   int64   `gorm:"column:size_bytes;not null;default:0"`
	SHA256      *string `gorm:"column:sha256;size:64"`
	StoragePath *string `gorm:"column:storage_path;size:512"`
	StorageID   string  `gorm:"column:storage_id;size:32"`
	Mime        *string `gorm:"column:mime;size:128"`
	Ext         *string `gorm:"column:ext;size:32"`
	OwnerID     int64   `gorm:"column:owner_id"`
	ParentID    *int64  `gorm:"column:parent_id"`
}

// TableName 指定表名为 sc_recycle。
func (Recycle) TableName() string {
	return "sc_recycle"
}
