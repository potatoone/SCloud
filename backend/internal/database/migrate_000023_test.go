package database

import (
	"strings"
	"testing"

	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"

	"scloud/internal/models"
)

// MIG-023: 000023 子树前缀索引迁移的双方言可执行性。
//
// 该迁移在 PostgreSQL 侧使用 varchar_pattern_ops 操作符类(前导 LIKE 能否走索引
// 的分水岭),而 SQLite 没有操作符类概念 —— 靠 translateForSQLite 剥离。这里用
// SQLite 实际执行一遍 up/down,把"SQL 写错 / 翻译漏了"在启动前就暴露出来:
// 迁移失败的代价是服务起不来,不是报错就完事。
func TestMigration000023_IndexLifecycle(t *testing.T) {
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{
		Logger: logger.Default.LogMode(logger.Silent),
	})
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	if err := db.AutoMigrate(&models.Node{}); err != nil {
		t.Fatalf("AutoMigrate: %v", err)
	}

	execMigration(t, db, "migrations/000023_perf_subtree_path_index.up.sql")

	if !indexExists(t, db, "idx_nodes_path_pattern") {
		t.Error("up 迁移后索引 idx_nodes_path_pattern 不存在")
	}

	execMigration(t, db, "migrations/000023_perf_subtree_path_index.down.sql")

	if indexExists(t, db, "idx_nodes_path_pattern") {
		t.Error("down 迁移后索引 idx_nodes_path_pattern 仍存在")
	}
}

// MIG-024: 确保 PG 的操作符类修饰符在 SQLite 侧被剥离。
// 只测 translateForSQLite 的文本变换:漏了这条,000023 在 SQLite 上是语法错误。
func TestTranslateForSQLite_StripsPatternOps(t *testing.T) {
	cases := []struct {
		name string
		in   string
		want string
	}{
		{
			name: "varchar_pattern_ops",
			in:   "CREATE INDEX idx ON sc_nodes (path varchar_pattern_ops);",
			want: "CREATE INDEX idx ON sc_nodes (path);",
		},
		{
			name: "text_pattern_ops",
			in:   "CREATE INDEX idx ON sc_nodes (path text_pattern_ops);",
			want: "CREATE INDEX idx ON sc_nodes (path);",
		},
		{
			name: "大小写与上排无关",
			in:   "CREATE INDEX idx ON t (c VARCHAR_PATTERN_OPS);",
			want: "CREATE INDEX idx ON t (c);",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := translateForSQLite(tc.in)
			if !strings.EqualFold(strings.TrimSpace(got), strings.TrimSpace(tc.want)) {
				t.Errorf("translateForSQLite(%q) = %q, want %q", tc.in, got, tc.want)
			}
		})
	}
}
