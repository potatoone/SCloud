package models

import "time"

// ShareVisit 对应 sc_share_visits 表,记录分享访问日志。
type ShareVisit struct {
	ID        int64     `gorm:"column:id;primaryKey"`
	ShareID   int64     `gorm:"column:share_id;not null;index:idx_share_visits_share,priority:1"`
	IP        *string   `gorm:"column:ip;size:64"`
	UA        *string   `gorm:"column:ua;size:256"`
	VisitedAt time.Time `gorm:"column:visited_at;autoCreateTime;index:idx_share_visits_share,priority:2"`
}

// TableName 指定表名为 sc_share_visits。
func (ShareVisit) TableName() string {
	return "sc_share_visits"
}
