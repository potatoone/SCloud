// Package database 提供 PostgreSQL 与 SQLite 双驱动的数据库连接与迁移能力。
//
// 连接基于 GORM,迁移基于内嵌 SQL 文件(见 migrations/ 目录)。
// 调用方通过 NewDB 按 cfg.Driver 自动选择驱动,再调用 Migrate 执行迁移。
package database

import (
	"fmt"

	"gorm.io/driver/postgres"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"

	"scloud/internal/config"
)

// NewPostgres 创建 PostgreSQL 连接并应用连接池参数。
//
// cfg.DSN 支持两种格式:
//   - URL: postgres://user:password@host:5432/dbname?sslmode=disable
//   - 键值: host=localhost port=5432 user=postgres dbname=scloud sslmode=disable
func NewPostgres(cfg config.DBConfig) (*gorm.DB, error) {
	db, err := gorm.Open(postgres.Open(cfg.DSN), &gorm.Config{
		Logger: logger.Default.LogMode(logger.Warn),
	})
	if err != nil {
		return nil, fmt.Errorf("database: 连接 PostgreSQL 失败: %w", err)
	}

	sqlDB, err := db.DB()
	if err != nil {
		return nil, fmt.Errorf("database: 获取底层 sql.DB 失败: %w", err)
	}

	if cfg.MaxOpen > 0 {
		sqlDB.SetMaxOpenConns(cfg.MaxOpen)
	}
	if cfg.MaxIdle > 0 {
		sqlDB.SetMaxIdleConns(cfg.MaxIdle)
	}

	return db, nil
}
