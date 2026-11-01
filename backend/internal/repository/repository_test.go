package repository

import (
	"context"
	"testing"

	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"

	"scloud/internal/models"
	"scloud/internal/pkg/id"
)

// newTestDB 创建 SQLite 内存数据库并 AutoMigrate 所有模型。
// initSnowflake 初始化全局 Snowflake 生成器（仅测试中调用一次）。
var snowflakeInitialized bool

func initSnowflake(t *testing.T) {
	t.Helper()
	if !snowflakeInitialized {
		if err := id.Init(0); err != nil {
			t.Fatalf("id.Init: %v", err)
		}
		snowflakeInitialized = true
	}
}

func newTestDB(t *testing.T) *gorm.DB {
	t.Helper()
	initSnowflake(t)
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{
		Logger: logger.Default.LogMode(logger.Silent),
	})
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	if err := db.AutoMigrate(
		&models.User{}, &models.Node{}, &models.Session{},
		&models.Share{}, &models.ShareVisit{},
		&models.AppPassword{}, &models.ExternalIdentity{},
		&models.SecurityLog{}, &models.Group{}, &models.Recycle{},
	); err != nil {
		t.Fatalf("AutoMigrate: %v", err)
	}
	return db
}

// ============================================================================
// UserRepository 测试 (REPO-001 ~ REPO-005)
// ============================================================================

// REPO-001: 创建用户,返回带 ID 的 User
func TestUserRepo_Create(t *testing.T) {
	db := newTestDB(t)
	repo := NewUserRepository(db)
	ctx := context.Background()

	u := &models.User{Username: "test", Password: "hashed", Status: 1, Role: "user"}
	if err := repo.Create(ctx, u); err != nil {
		t.Fatalf("Create: %v", err)
	}
	if u.ID == 0 {
		t.Fatal("ID should be set after Create")
	}
}

// REPO-002: 按用户名查询
func TestUserRepo_FindByUsername(t *testing.T) {
	db := newTestDB(t)
	repo := NewUserRepository(db)
	ctx := context.Background()

	u := &models.User{Username: "alice", Password: "hashed", Status: 1, Role: "user"}
	if err := repo.Create(ctx, u); err != nil {
		t.Fatalf("Create: %v", err)
	}

	found, err := repo.FindByUsername(ctx, "alice")
	if err != nil {
		t.Fatalf("FindByUsername: %v", err)
	}
	if found.Username != "alice" {
		t.Errorf("Username: got %s, want alice", found.Username)
	}
	if found.ID != u.ID {
		t.Errorf("ID: got %d, want %d", found.ID, u.ID)
	}
}

// REPO-003: 用户不存在返回 ErrRecordNotFound
func TestUserRepo_FindByUsername_NotFound(t *testing.T) {
	db := newTestDB(t)
	repo := NewUserRepository(db)
	ctx := context.Background()

	_, err := repo.FindByUsername(ctx, "nobody")
	if err == nil {
		t.Fatal("should return error for non-existent user")
	}
	if err != gorm.ErrRecordNotFound {
		t.Errorf("expected ErrRecordNotFound, got %v", err)
	}
}

// REPO-004: 更新用户
func TestUserRepo_Update(t *testing.T) {
	db := newTestDB(t)
	repo := NewUserRepository(db)
	ctx := context.Background()

	u := &models.User{Username: "bob", Password: "hashed", Status: 1, Role: "user"}
	_ = repo.Create(ctx, u)

	nickname := "Bobby"
	u.Nickname = &nickname
	if err := repo.Update(ctx, u); err != nil {
		t.Fatalf("Update: %v", err)
	}

	found, _ := repo.FindByID(ctx, u.ID)
	if found.Nickname == nil || *found.Nickname != "Bobby" {
		t.Errorf("Nickname: got %v, want Bobby", found.Nickname)
	}
}

// REPO-005: 禁用用户状态
func TestUserRepo_Delete(t *testing.T) {
	db := newTestDB(t)
	repo := NewUserRepository(db)
	ctx := context.Background()

	u := &models.User{Username: "delme", Password: "hashed", Status: 1, Role: "user"}
	if err := repo.Create(ctx, u); err != nil {
		t.Fatalf("Create: %v", err)
	}

	// 禁用用户
	if err := repo.UpdateStatus(ctx, u.ID, 0); err != nil {
		t.Fatalf("UpdateStatus: %v", err)
	}
	found, err := repo.FindByID(ctx, u.ID)
	if err != nil {
		t.Fatalf("FindByID: %v", err)
	}
	if found.Status != 0 {
		t.Errorf("Status: got %d, want 0 (disabled)", found.Status)
	}
}

// REPO-014: Create 必须尊重显式传入的 Status=0(禁用)。
//
// 回归用例,对应 models.User.Status 曾经带 `gorm:"default:1"` 的陷阱:
// GORM 在 Create 时会把"带 default 标签且为零值"的字段替换成标签里的默认值,
// 于是 `Create(&User{Status: 0})` 静默建出 status = 1 的**启用**账号 ——
// 要求禁用却得到启用,且没有任何报错(fail-open)。
//
// 定向更新(UpdateStatus,见 REPO-005)走 UPDATE 语句,当时并不受影响,
// 所以这个陷阱只在创建路径上暴露,更不容易被发现。
func TestUserRepo_CreatePersistsExplicitDisabledStatus(t *testing.T) {
	db := newTestDB(t)
	repo := NewUserRepository(db)
	ctx := context.Background()

	disabled := &models.User{Username: "pre-disabled", Password: "hashed", Status: 0, Role: "user"}
	if err := repo.Create(ctx, disabled); err != nil {
		t.Fatalf("Create: %v", err)
	}

	found, err := repo.FindByID(ctx, disabled.ID)
	if err != nil {
		t.Fatalf("FindByID: %v", err)
	}
	if found.Status != 0 {
		t.Errorf("显式 Status=0 应落库为禁用,got %d —— 创建路径不得把零值替换成 default 标签的值", found.Status)
	}

	// 反向确认未受影响:显式 1 仍为启用
	enabled := &models.User{Username: "enabled", Password: "hashed", Status: 1, Role: "user"}
	if err := repo.Create(ctx, enabled); err != nil {
		t.Fatalf("Create: %v", err)
	}
	found, err = repo.FindByID(ctx, enabled.ID)
	if err != nil {
		t.Fatalf("FindByID: %v", err)
	}
	if found.Status != 1 {
		t.Errorf("Status: got %d, want 1", found.Status)
	}
}

// ============================================================================
// NodeRepository 测试 (REPO-006 ~ REPO-010)
// ============================================================================

// REPO-006: 创建节点
func TestNodeRepo_Create(t *testing.T) {
	db := newTestDB(t)
	repo := NewNodeRepo(db)
	ctx := context.Background()

	n := &models.Node{Name: "file.txt", Path: "/docs/file.txt", StorageID: "local", OwnerID: 1}
	if err := repo.Create(ctx, n); err != nil {
		t.Fatalf("Create: %v", err)
	}
	if n.ID == 0 {
		t.Fatal("ID should be set")
	}
}

// REPO-007: 按路径查询
func TestNodeRepo_FindByPath(t *testing.T) {
	db := newTestDB(t)
	repo := NewNodeRepo(db)
	ctx := context.Background()

	n := &models.Node{Name: "report.pdf", Path: "/docs/report.pdf", StorageID: "local", OwnerID: 1}
	_ = repo.Create(ctx, n)

	found, err := repo.FindByPath(ctx, "/docs/report.pdf")
	if err != nil {
		t.Fatalf("FindByPath: %v", err)
	}
	if found.Name != "report.pdf" {
		t.Errorf("Name: got %s, want report.pdf", found.Name)
	}
}

// REPO-008: 按父 ID 查询子节点
func TestNodeRepo_FindByParent(t *testing.T) {
	db := newTestDB(t)
	repo := NewNodeRepo(db)
	ctx := context.Background()

	parentID := int64(100)
	_ = repo.Create(ctx, &models.Node{Name: "child1", Path: "/parent/child1", ParentID: &parentID, StorageID: "local", OwnerID: 1})
	_ = repo.Create(ctx, &models.Node{Name: "child2", Path: "/parent/child2", ParentID: &parentID, StorageID: "local", OwnerID: 1})

	nodes, total, err := repo.FindByParent(ctx, &parentID, ListOptions{Page: 1, PageSize: 50})
	if err != nil {
		t.Fatalf("FindByParent: %v", err)
	}
	if total != 2 {
		t.Errorf("total: got %d, want 2", total)
	}
	if len(nodes) != 2 {
		t.Errorf("nodes count: got %d, want 2", len(nodes))
	}
}

// REPO-009: 软删除节点
func TestNodeRepo_SoftDelete(t *testing.T) {
	db := newTestDB(t)
	repo := NewNodeRepo(db)
	ctx := context.Background()

	n := &models.Node{Name: "todelete", Path: "/todelete", StorageID: "local", OwnerID: 1}
	_ = repo.Create(ctx, n)

	if err := repo.Delete(ctx, n.ID); err != nil {
		t.Fatalf("Delete: %v", err)
	}

	// 软删除后正常查询应找不到
	_, err := repo.FindByID(ctx, n.ID)
	if err == nil {
		t.Fatal("should not find soft-deleted node")
	}
}

// REPO-011: 病毒隔离 —— 软删除 + 退配额,且重试不退第二次、不进回收站。
//
// 覆盖 K3 的修复:隔离内容已搬去 .quarantine/<nodeID> 且源对象可能已被删除,
// 所以不能写 sc_recycle(否则还原出来的节点要么 404、要么把带毒内容放回用户
// 空间);而不写回收记录就意味着 Purge 那条退配额路径走不到,必须在此退配额。
func TestNodeRepo_QuarantineNode(t *testing.T) {
	db := newTestDB(t)
	nodeRepo := NewNodeRepo(db)
	userRepo := NewUserRepository(db)
	ctx := context.Background()

	u := &models.User{Username: "quarantined", Password: "hashed", Status: 1, Role: "user"}
	if err := userRepo.Create(ctx, u); err != nil {
		t.Fatalf("create user: %v", err)
	}
	if err := userRepo.IncrementUsedBytes(ctx, u.ID, 4096); err != nil {
		t.Fatalf("seed used_bytes: %v", err)
	}

	n := &models.Node{Name: "evil.exe", Path: "/evil.exe", StorageID: "local", OwnerID: u.ID, SizeBytes: 4096}
	if err := nodeRepo.Create(ctx, n); err != nil {
		t.Fatalf("create node: %v", err)
	}

	if err := nodeRepo.QuarantineNode(ctx, n.ID, "Eicar-Test-Signature", "blobs/deadbeef"); err != nil {
		t.Fatalf("QuarantineNode: %v", err)
	}

	// 1) 节点被软删除
	if _, err := nodeRepo.FindByPath(ctx, "/evil.exe"); err == nil {
		t.Fatal("quarantined node should no longer be visible")
	}

	// 2) 配额已退回(K3 的核心:不被永久占用)
	usedBytes := func() int64 {
		var v int64
		db.Model(&models.User{}).Where("id = ?", u.ID).Select("used_bytes").Scan(&v)
		return v
	}
	if got := usedBytes(); got != 0 {
		t.Errorf("used_bytes after quarantine: got %d, want 0", got)
	}

	// 3) 幂等:asynq 重试再调一次,不能二次退配额(也不能把 used_bytes 打成负数)
	if err := nodeRepo.QuarantineNode(ctx, n.ID, "Eicar-Test-Signature", "blobs/deadbeef"); err != nil {
		t.Fatalf("QuarantineNode (retry): %v", err)
	}
	if got := usedBytes(); got != 0 {
		t.Errorf("used_bytes after retry: got %d, want 0 (must not double-refund)", got)
	}

	// 4) 安全日志只写一条
	var logCount int64
	db.Model(&models.SecurityLog{}).Where("action = ?", "virus_quarantine").Count(&logCount)
	if logCount != 1 {
		t.Errorf("virus_quarantine security log: got %d, want 1 (retry must not duplicate)", logCount)
	}

	// 5) 不写回收站记录:隔离不可逆,不能给用户还原入口
	var recycleCount int64
	db.Model(&models.Recycle{}).Count(&recycleCount)
	if recycleCount != 0 {
		t.Errorf("recycle records: got %d, want 0 (quarantine must not be restorable)", recycleCount)
	}
}

// REPO-010: 恢复软删除
func TestNodeRepo_Restore(t *testing.T) {
	db := newTestDB(t)
	repo := NewNodeRepo(db)
	ctx := context.Background()

	n := &models.Node{Name: "restore", Path: "/restore", StorageID: "local", OwnerID: 1}
	_ = repo.Create(ctx, n)
	_ = repo.Delete(ctx, n.ID)

	// 恢复
	if err := repo.Restore(ctx, n.ID); err != nil {
		t.Fatalf("Restore: %v", err)
	}

	// 恢复后应能查到
	found, err := repo.FindByID(ctx, n.ID)
	if err != nil {
		t.Fatalf("FindByID after restore: %v", err)
	}
	if found.ID != n.ID {
		t.Errorf("ID: got %d, want %d", found.ID, n.ID)
	}
}

// ============================================================================
// ShareRepository 测试 (REPO-011 ~ REPO-012)
// ============================================================================

// REPO-011: 创建分享
func TestShareRepo_Create(t *testing.T) {
	db := newTestDB(t)
	repo := NewShareRepo(db)
	ctx := context.Background()

	s := &models.Share{NodeID: 1, OwnerID: 1, Token: "abc123"}
	if err := repo.Create(ctx, s); err != nil {
		t.Fatalf("Create: %v", err)
	}
	if s.ID == 0 {
		t.Fatal("ID should be set")
	}
}

// REPO-012: 按 Token 查询
func TestShareRepo_FindByToken(t *testing.T) {
	db := newTestDB(t)
	repo := NewShareRepo(db)
	ctx := context.Background()

	s := &models.Share{NodeID: 1, OwnerID: 1, Token: "share-token-xyz"}
	_ = repo.Create(ctx, s)

	found, err := repo.FindByToken(ctx, "share-token-xyz")
	if err != nil {
		t.Fatalf("FindByToken: %v", err)
	}
	if found.Token != "share-token-xyz" {
		t.Errorf("Token: got %s, want share-token-xyz", found.Token)
	}
}

// ============================================================================
// SessionRepository 测试 (REPO-013)
// ============================================================================

// REPO-013: Session 生命周期 — 创建→查询→删除
func TestSessionRepo_CreateDelete(t *testing.T) {
	db := newTestDB(t)
	repo := NewSessionRepository(db)
	ctx := context.Background()

	s := &models.Session{ID: "session-123", UserID: 1}
	if err := repo.Create(ctx, s); err != nil {
		t.Fatalf("Create: %v", err)
	}

	// 查询
	found, err := repo.FindByID(ctx, "session-123")
	if err != nil {
		t.Fatalf("FindByID: %v", err)
	}
	if found.UserID != 1 {
		t.Errorf("UserID: got %d, want 1", found.UserID)
	}

	// 删除
	if err := repo.Delete(ctx, "session-123"); err != nil {
		t.Fatalf("Delete: %v", err)
	}

	// 删除后查询应失败
	_, err = repo.FindByID(ctx, "session-123")
	if err == nil {
		t.Fatal("should not find deleted session")
	}
}
