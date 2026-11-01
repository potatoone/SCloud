package models

import "time"

// Share 对应 sc_shares 表,存储文件/目录分享信息。
type Share struct {
	ID           int64      `gorm:"column:id;primaryKey"`
	NodeID       int64      `gorm:"column:node_id;not null"`
	OwnerID      int64      `gorm:"column:owner_id;not null;index:idx_shares_owner"`
	Token        string     `gorm:"column:token;size:64;uniqueIndex;not null"`
	Password     *string    `gorm:"column:password;size:128"`
	ExpireAt     *time.Time `gorm:"column:expire_at"`
	MaxDownloads *int32     `gorm:"column:max_downloads"`
	Downloads    int32      `gorm:"column:downloads;default:0"`
	IsDir        *bool      `gorm:"column:is_dir"`
	// Remark 分享备注(必填)。分享链接独立于 ACL 权限体系,改权限不影响已发出的
	// 链接,因此备注是用户辨认"这条链接给谁、为何发"的唯一线索,也是管理端检索的
	// 主要依据。长度上限 100 由 request 层 binding 与迁移列宽共同约束。
	Remark    string    `gorm:"column:remark;size:100;not null;default:''"`
	CreatedAt time.Time `gorm:"column:created_at;autoCreateTime"`
	UpdatedAt time.Time `gorm:"column:updated_at;autoUpdateTime"`
}

// TableName 指定表名为 sc_shares。
func (Share) TableName() string {
	return "sc_shares"
}
