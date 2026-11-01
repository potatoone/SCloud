package models

import (
	"time"

	"gorm.io/datatypes"
)

// StorageBackend 对应 sc_storage_backends 表,存储后端配置。
type StorageBackend struct {
	ID        string         `gorm:"column:id;size:32;primaryKey"`
	Name      string         `gorm:"column:name;size:64;not null"`
	Driver    string         `gorm:"column:driver;size:16;not null"`
	Config    datatypes.JSON `gorm:"column:config;type:jsonb;not null"`
	MountPath string         `gorm:"column:mount_path;size:256;not null"`
	IsDefault bool           `gorm:"column:is_default;default:false"`
	CreatedAt time.Time      `gorm:"column:created_at;autoCreateTime"`
	UpdatedAt time.Time      `gorm:"column:updated_at;autoUpdateTime"`
}

// TableName 指定表名为 sc_storage_backends。
func (StorageBackend) TableName() string {
	return "sc_storage_backends"
}
