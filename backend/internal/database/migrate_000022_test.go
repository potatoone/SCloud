package database

import (
	"strings"
	"testing"

	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"

	"scloud/internal/models"
)

// MIG-022: 000022 性能索引迁移的双方言可执行性。
//
// 迁移在 PostgreSQL 与 SQLite 两种驱动上都要能跑(SQLite 走 translateForSQLite,
// 而该翻译只处理少数几个 PG 专属片段 —— 本迁移用到的 DESC 复合索引与
// DROP INDEX IF EXISTS 必须本来就合法)。这里用 SQLite 实际执行一遍 up/down,
// 并断言索引的建立与回滚:SQL 写错(例如 DESC 位置、索引名冲突)在启动时才暴露
// 的代价是"服务起不来",用一条测试把风险前置。
func TestMigration000022_IndexLifecycle(t *testing.T) {
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{
		Logger: logger.Default.LogMode(logger.Silent),
	})
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	if err := db.AutoMigrate(&models.Recycle{}, &models.SecurityLog{}); err != nil {
		t.Fatalf("AutoMigrate: %v", err)
	}

	execMigration(t, db, "migrations/000022_perf_recycle_seclog_index.up.sql")

	for _, idx := range []string{
		"idx_recycle_deleted_by_time",
		"idx_recycle_owner_time",
		"idx_seclog_active_users",
	} {
		if !indexExists(t, db, idx) {
			t.Errorf("up 迁移后索引 %s 不存在", idx)
		}
	}
	// 冗余单列索引应在迁移中被删除
	if indexExists(t, db, "idx_recycle_user") {
		t.Error("up 迁移应删除冗余索引 idx_recycle_user")
	}

	execMigration(t, db, "migrations/000022_perf_recycle_seclog_index.down.sql")

	for _, idx := range []string{
		"idx_recycle_deleted_by_time",
		"idx_recycle_owner_time",
		"idx_seclog_active_users",
	} {
		if indexExists(t, db, idx) {
			t.Errorf("down 迁移后索引 %s 仍存在", idx)
		}
	}
	if !indexExists(t, db, "idx_recycle_user") {
		t.Error("down 迁移应恢复 idx_recycle_user")
	}
}

// execMigration 执行嵌入的迁移文件(按分号切分,忽略以 -- 开头的行注释)。
// 执行前先过 translateForSQLite —— 这才是生产上的真实路径(migrate.go 在 SQLite
// 驱动下翻译后再执行)。否则含 PG 专属语法的迁移(如 000023 的 *_pattern_ops)
// 在测试里会因语法错误失败,而生产上并不会。
func execMigration(t *testing.T, db *gorm.DB, path string) {
	t.Helper()
	raw, err := migrationsFS.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s: %v", path, err)
	}
	raw = []byte(translateForSQLite(string(raw)))
	var body strings.Builder
	for _, line := range strings.Split(string(raw), "\n") {
		if strings.HasPrefix(strings.TrimSpace(line), "--") {
			continue
		}
		body.WriteString(line)
		body.WriteString("\n")
	}
	for _, stmt := range strings.Split(body.String(), ";") {
		if strings.TrimSpace(stmt) == "" {
			continue
		}
		if err := db.Exec(stmt).Error; err != nil {
			t.Fatalf("exec %q: %v", stmt, err)
		}
	}
}

// indexExists 查询 sqlite_master 判定索引是否存在。
func indexExists(t *testing.T, db *gorm.DB, name string) bool {
	t.Helper()
	var count int64
	if err := db.Raw(
		"SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = ?", name,
	).Scan(&count).Error; err != nil {
		t.Fatalf("query sqlite_master: %v", err)
	}
	return count > 0
}
