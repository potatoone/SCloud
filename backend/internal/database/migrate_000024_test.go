package database

import (
	"testing"

	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"
)

// MIG-025: 000024 团队空间图标列的生命周期（在 SQLite 上实际跑一遍 up/down）。
//
// 这条迁移只是一句 ADD COLUMN，看似不会出错，但有两处真实风险：
//  1. SQLite 要求新增列带默认值（NOT NULL DEFAULT 不可省），漏了会在**启动迁移**时炸，
//     代价是服务起不来；
//  2. down 用 DROP COLUMN，SQLite < 3.35 不支持 —— 具体取决于驱动内置版本，
//     跑一遍才能在回滚现场之前发现问题。
func TestMigration000024_TeamSpaceIconLifecycle(t *testing.T) {
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{
		Logger: logger.Default.LogMode(logger.Silent),
	})
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}

	// 先建 000016 的基础表，再单跑 000024 —— 复刻真实升级路径（老库补列）。
	execMigration(t, db, "migrations/000016_team_spaces.up.sql")
	if teamSpaceColumnExists(t, db, "icon") {
		t.Fatal("基线表（000016 之后）不应已有 icon 列")
	}

	execMigration(t, db, "migrations/000024_team_space_icon.up.sql")
	if !teamSpaceColumnExists(t, db, "icon") {
		t.Error("up 迁移后 sc_team_spaces.icon 不存在")
	}

	execMigration(t, db, "migrations/000024_team_space_icon.down.sql")
	if teamSpaceColumnExists(t, db, "icon") {
		t.Error("down 迁移后 sc_team_spaces.icon 仍存在")
	}
}

// teamSpaceColumnExists 通过 PRAGMA table_info 判断列是否存在。
func teamSpaceColumnExists(t *testing.T, db *gorm.DB, column string) bool {
	t.Helper()
	var rows []struct {
		Name string
	}
	if err := db.Raw("PRAGMA table_info(sc_team_spaces)").Scan(&rows).Error; err != nil {
		t.Fatalf("pragma table_info: %v", err)
	}
	for _, r := range rows {
		if r.Name == column {
			return true
		}
	}
	return false
}
