package models

import "time"

// ExternalIdentity 对应 sc_external_identities 表,OAuth 外部身份绑定。
type ExternalIdentity struct {
	ID         int64     `gorm:"column:id;primaryKey"`
	UserID     int64     `gorm:"column:user_id;not null;index:idx_ext_user"`
	Provider   string    `gorm:"column:provider;size:32;not null;uniqueIndex:uniq_ext_provider_external_id"`
	ExternalID string    `gorm:"column:external_id;size:128;not null;uniqueIndex:uniq_ext_provider_external_id"`
	CreatedAt  time.Time `gorm:"column:created_at;autoCreateTime"`
}

// TableName 指定表名为 sc_external_identities。
func (ExternalIdentity) TableName() string {
	return "sc_external_identities"
}
