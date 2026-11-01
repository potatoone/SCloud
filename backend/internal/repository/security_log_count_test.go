package repository

import (
	"context"
	"testing"
	"time"

	"gorm.io/gorm"

	"scloud/internal/models"
)

// ============================================================================
// 安全日志有界计数(性能 #5:管理端计数反噬)
// ============================================================================

// seedLogsBulk 批量写入 n 条日志,createdAt 全部相同 —— 只测计数,不测排序。
func seedLogsBulk(t *testing.T, db *gorm.DB, n int, createdAt time.Time) {
	t.Helper()
	logs := make([]*models.SecurityLog, 0, n)
	for i := 0; i < n; i++ {
		logs = append(logs, &models.SecurityLog{
			UserID:    int64(1000 + i),
			Username:  "user",
			Action:    "login",
			Status:    "success",
			CreatedAt: createdAt,
		})
	}
	if err := db.Create(&logs).Error; err != nil {
		t.Fatalf("seed logs: %v", err)
	}
}

// SECLOG-001:计数触顶 —— 真实条数超过扫描上限时,total 报告上限(下界)而非全表行数。
//
// 双侧验证:既不能"该封顶时返回真实值"(成本失控),也不能"没到上限就封顶"
// (总数变成谎话)。
func TestSecurityLogList_CountCapped(t *testing.T) {
	db := newTestDB(t)
	repo := NewSecurityLogRepository(db)
	ctx := context.Background()

	const cap = 25
	old := countScanLimit
	countScanLimit = cap
	defer func() { countScanLimit = old }()

	seedLogsBulk(t, db, cap+10, time.Now())

	_, total, err := repo.List(ctx, 1, 50, SecurityLogFilter{})
	if err != nil {
		t.Fatalf("List: %v", err)
	}
	if total != cap {
		t.Errorf("触顶时 total: got %d, want %d(扫描上限)", total, cap)
	}

	// 未触顶:total 必须是精确值。
	if err := db.Exec("DELETE FROM sc_security_logs").Error; err != nil {
		t.Fatalf("clear logs: %v", err)
	}
	seedLogsBulk(t, db, cap-5, time.Now())
	if _, total, err = repo.List(ctx, 1, 50, SecurityLogFilter{}); err != nil {
		t.Fatalf("List: %v", err)
	}
	if total != cap-5 {
		t.Errorf("未触顶时 total: got %d, want %d(精确值)", total, cap-5)
	}
}

// SECLOG-002:计数与筛选一致 —— 有界计数不能把 WHERE 丢掉(子查询复用同一
// 套 Filter 构造,历史上"Count 与 Find 条件漂移"是本文件明确防范的陷阱)。
func TestSecurityLogList_CountRespectsFilter(t *testing.T) {
	db := newTestDB(t)
	repo := NewSecurityLogRepository(db)
	ctx := context.Background()
	now := time.Now()

	logs := []*models.SecurityLog{
		{UserID: 1, Username: "alice", Action: "login", Status: "failed", CreatedAt: now},
		{UserID: 2, Username: "bob", Action: "login", Status: "success", CreatedAt: now},
		{UserID: 3, Username: "carol", Action: "logout", Status: "success", CreatedAt: now},
	}
	if err := db.Create(&logs).Error; err != nil {
		t.Fatalf("seed logs: %v", err)
	}

	items, total, err := repo.List(ctx, 1, 50, SecurityLogFilter{Action: "login", Status: "failed"})
	if err != nil {
		t.Fatalf("List: %v", err)
	}
	if total != 1 {
		t.Errorf("filtered total: got %d, want 1", total)
	}
	if len(items) != 1 || items[0].Username != "alice" {
		t.Errorf("filtered items: got %v, want [alice]", items)
	}
}
