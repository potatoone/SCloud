package models

import "time"

// SecurityLog 安全日志,记录认证/授权/管理操作等安全事件。
type SecurityLog struct {
	ID        int64     `gorm:"column:id;primaryKey;autoIncrement"`
	UserID    int64     `gorm:"column:user_id;index:idx_seclog_user"`
	Username  string    `gorm:"column:username;size:64"`
	Action    string    `gorm:"column:action;size:32;not null;index:idx_seclog_action"`
	Resource  string    `gorm:"column:resource;size:256"`
	IP        string    `gorm:"column:ip;size:64"`
	UA        string    `gorm:"column:ua;size:256"`
	Status    string    `gorm:"column:status;size:16;not null"`
	Detail    string    `gorm:"column:detail;type:text"`
	CreatedAt time.Time `gorm:"column:created_at;autoCreateTime;index:idx_seclog_created"`
}

// TableName 指定表名为 sc_security_logs。
func (SecurityLog) TableName() string {
	return "sc_security_logs"
}
