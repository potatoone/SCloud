// Package database 的 SQLite 驱动连接。
//
// 使用纯 Go 驱动 github.com/glebarez/sqlite(基于 modernc.org/sqlite),
// 无需 CGO,便于在 Windows 等无 C 编译器的环境交叉编译。
package database

import (
	"fmt"
	"strings"

	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"

	"scloud/internal/config"
)

// NewSQLite 创建 SQLite 连接并应用连接池参数。
//
// cfg.DSN 支持以下格式(自动归一化):
//   - sqlite://./db/scloud.db → ./db/scloud.db
//   - file:./db/scloud.db     → ./db/scloud.db
//   - ./db/scloud.db          → ./db/scloud.db(原样使用)
//
// 启用外键约束(PRAGMA foreign_keys=ON)与 WAL 模式以提升并发读性能。
func NewSQLite(cfg config.DBConfig) (*gorm.DB, error) {
	dsn := normalizeSQLiteDSN(cfg.DSN)

	db, err := gorm.Open(sqlite.Open(dsn), &gorm.Config{
		Logger: logger.Default.LogMode(logger.Warn),
	})
	if err != nil {
		return nil, fmt.Errorf("database: 连接 SQLite 失败: %w", err)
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

	// 启用外键约束与 WAL 模式
	pragmas := []string{
		"PRAGMA foreign_keys = ON;",
		"PRAGMA journal_mode = WAL;",
	}
	for _, p := range pragmas {
		if err := db.Exec(p).Error; err != nil {
			return nil, fmt.Errorf("database: 执行 SQLite PRAGMA 失败: %w", err)
		}
	}

	return db, nil
}

// normalizeSQLiteDSN 归一化 SQLite DSN,去除 scheme 前缀。
func normalizeSQLiteDSN(dsn string) string {
	switch {
	case strings.HasPrefix(dsn, "sqlite://"):
		return strings.TrimPrefix(dsn, "sqlite://")
	case strings.HasPrefix(dsn, "sqlite3://"):
		return strings.TrimPrefix(dsn, "sqlite3://")
	case strings.HasPrefix(dsn, "file:"):
		return strings.TrimPrefix(dsn, "file:")
	default:
		return dsn
	}
}
