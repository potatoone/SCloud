package models

import "time"

// Session 对应 sc_sessions 表,存储 refresh token 会话信息。
type Session struct {
	ID        string    `gorm:"column:id;size:64;primaryKey"`
	UserID    int64     `gorm:"column:user_id;not null;index:idx_sessions_user"`
	IP        *string   `gorm:"column:ip;size:64"`
	UA        *string   `gorm:"column:ua;size:256"`
	CreatedAt time.Time `gorm:"column:created_at;autoCreateTime"`
	ExpiresAt time.Time `gorm:"column:expires_at;not null"`
}

// TableName 指定表名为 sc_sessions。
func (Session) TableName() string {
	return "sc_sessions"
}
