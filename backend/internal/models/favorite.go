package models

import "time"

// Favorite 对应 sc_favorites 表,用户收藏的文件/目录。
type Favorite struct {
	UserID    int64     `gorm:"column:user_id;primaryKey"`
	NodeID    int64     `gorm:"column:node_id;primaryKey"`
	CreatedAt time.Time `gorm:"column:created_at;autoCreateTime"`
}

// TableName 指定表名为 sc_favorites。
func (Favorite) TableName() string {
	return "sc_favorites"
}
