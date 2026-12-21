package database

import (
	"testing"

	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
)

// TestSQLiteMigrate_SoftDeleteAndDedup 验证 SQLite 完整迁移后:
//  1. 软删除节点不再阻止同目录同名新建;
//  2. 同一 (sha256, storage_id) 可被多个存活节点共享(秒传/去重依赖)。
func TestSQLiteMigrate_SoftDeleteAndDedup(t *testing.T) {
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	if err := Migrate(db, "sqlite"); err != nil {
		t.Fatalf("migrate sqlite: %v", err)
	}

	if err := db.Exec(`INSERT INTO sc_users (id, username, password) VALUES (1, 'u', 'x')`).Error; err != nil {
		t.Fatalf("insert user: %v", err)
	}
	if err := db.Exec(`INSERT INTO sc_nodes (id, parent_id, name, path, is_dir, storage_id, owner_id) VALUES (10, NULL, 'dir', '/dir', true, 's1', 1)`).Error; err != nil {
		t.Fatalf("insert dir: %v", err)
	}
	if err := db.Exec(`INSERT INTO sc_nodes (id, parent_id, name, path, is_dir, storage_id, owner_id, sha256) VALUES (11, 10, 'a.txt', '/dir/a.txt', false, 's1', 1, 'abc')`).Error; err != nil {
		t.Fatalf("insert file1: %v", err)
	}
	if err := db.Exec(`UPDATE sc_nodes SET deleted_at = CURRENT_TIMESTAMP WHERE id = 11`).Error; err != nil {
		t.Fatalf("soft delete: %v", err)
	}
	if err := db.Exec(`INSERT INTO sc_nodes (id, parent_id, name, path, is_dir, storage_id, owner_id, sha256) VALUES (12, 10, 'a.txt', '/dir/a.txt', false, 's1', 1, 'abc')`).Error; err != nil {
		t.Fatalf("recreate after soft delete should succeed, got: %v", err)
	}
	if err := db.Exec(`INSERT INTO sc_nodes (id, parent_id, name, path, is_dir, storage_id, owner_id, sha256) VALUES (13, 10, 'b.txt', '/dir/b.txt', false, 's1', 1, 'abc')`).Error; err != nil {
		t.Fatalf("second node sharing same sha should succeed, got: %v", err)
	}

	// 存活节点之间仍受部分唯一索引保护。
	if err := db.Exec(`INSERT INTO sc_nodes (id, parent_id, name, path, is_dir, storage_id, owner_id) VALUES (14, 10, 'a.txt', '/dir/a.txt', false, 's1', 1)`).Error; err == nil {
		t.Fatalf("duplicate live name should fail")
	}
	if err := db.Exec(`INSERT INTO sc_nodes (id, parent_id, name, path, is_dir, storage_id, owner_id) VALUES (15, 10, 'c.txt', '/dir/a.txt', false, 's1', 1)`).Error; err == nil {
		t.Fatalf("duplicate live path should fail")
	}
}
