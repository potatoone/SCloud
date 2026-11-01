package repository

import (
	"context"
	"testing"
	"time"

	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"

	"scloud/internal/models"
)

// newRecycleTestDB 建一个只含 sc_recycle 的内存库。
// 与 newTestDB 分开:回收站查询的用例不需要其它模型,单独建库更快也更聚焦。
func newRecycleTestDB(t *testing.T) *gorm.DB {
	t.Helper()
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{
		Logger: logger.Default.LogMode(logger.Silent),
	})
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	if err := db.AutoMigrate(&models.Recycle{}); err != nil {
		t.Fatalf("AutoMigrate: %v", err)
	}
	return db
}

// seedRecycleFixtures 造出并集口径的四种组合:
//   - 1001: 用户 1 删除自己的文件(同时命中 deleted_by 与 owner_id 两条谓词)
//   - 1002: 用户 1 删除用户 2 的文件
//   - 1003: 用户 2 删除用户 1 的文件
//   - 1004: 与用户 1 无关
func seedRecycleFixtures(t *testing.T, db *gorm.DB) {
	t.Helper()
	ctx := context.Background()
	base := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	rows := []*models.Recycle{
		{ID: 1001, NodeID: 1, Path: "/u1/a.txt", DeletedBy: 1, OwnerID: 1, DeletedAt: base.Add(1 * time.Minute)},
		{ID: 1002, NodeID: 2, Path: "/u2/b.txt", DeletedBy: 1, OwnerID: 2, DeletedAt: base.Add(2 * time.Minute)},
		{ID: 1003, NodeID: 3, Path: "/u1/c.txt", DeletedBy: 2, OwnerID: 1, DeletedAt: base.Add(3 * time.Minute)},
		{ID: 1004, NodeID: 4, Path: "/u3/d.txt", DeletedBy: 3, OwnerID: 3, DeletedAt: base.Add(4 * time.Minute)},
	}
	for _, r := range rows {
		if err := db.WithContext(ctx).Create(r).Error; err != nil {
			t.Fatalf("seed recycle %d: %v", r.ID, err)
		}
	}
}

// RCP-001: 归属口径是"删除者 ∪ 属主"的并集,且两条谓词同时命中的行只出现一次。
// 该用例锁住 OR → UNION 改写(R8 性能 #4)的等价性:改写只允许改变执行方式,
// 不允许改变可见集合。
func TestRecycleRepo_FindByUserID_UnionSemantics(t *testing.T) {
	db := newRecycleTestDB(t)
	seedRecycleFixtures(t, db)
	repo := NewRecycleRepo(db)
	ctx := context.Background()

	records, total, err := repo.FindByUserID(ctx, 1, ListOptions{Page: 1, PageSize: 10})
	if err != nil {
		t.Fatalf("FindByUserID: %v", err)
	}
	if total != 3 {
		t.Fatalf("total = %d, want 3(并集去重后)", total)
	}
	if len(records) != 3 {
		t.Fatalf("len(records) = %d, want 3", len(records))
	}

	seen := make(map[int64]int, len(records))
	for _, r := range records {
		seen[r.ID]++
	}
	for _, id := range []int64{1001, 1002, 1003} {
		if seen[id] != 1 {
			t.Errorf("记录 %d 出现 %d 次, want 1", id, seen[id])
		}
	}
	if seen[1004] != 0 {
		t.Errorf("无关记录 1004 不应出现")
	}
}

// RCP-002: 按删除时间倒序返回(平局以 id 兜底,保证分页稳定)。
func TestRecycleRepo_FindByUserID_Ordering(t *testing.T) {
	db := newRecycleTestDB(t)
	seedRecycleFixtures(t, db)
	repo := NewRecycleRepo(db)

	records, _, err := repo.FindByUserID(context.Background(), 1, ListOptions{Page: 1, PageSize: 10})
	if err != nil {
		t.Fatalf("FindByUserID: %v", err)
	}
	want := []int64{1003, 1002, 1001}
	for i, id := range want {
		if records[i].ID != id {
			t.Fatalf("第 %d 条 = %d, want %d(按删除时间倒序)", i, records[i].ID, id)
		}
	}
}

// RCP-003: 分页在多支合并后仍然正确 —— 每页取的是"并集排序后的第 N 页",
// 而不是各支前 N 行的简单叠加,且 total 与分页无关。
func TestRecycleRepo_FindByUserID_Pagination(t *testing.T) {
	db := newRecycleTestDB(t)
	seedRecycleFixtures(t, db)
	repo := NewRecycleRepo(db)
	ctx := context.Background()

	page1, total1, err := repo.FindByUserID(ctx, 1, ListOptions{Page: 1, PageSize: 2})
	if err != nil {
		t.Fatalf("page 1: %v", err)
	}
	if total1 != 3 || len(page1) != 2 {
		t.Fatalf("page1: total=%d len=%d, want 3/2", total1, len(page1))
	}
	if page1[0].ID != 1003 || page1[1].ID != 1002 {
		t.Fatalf("page1 ids = [%d %d], want [1003 1002]", page1[0].ID, page1[1].ID)
	}

	page2, total2, err := repo.FindByUserID(ctx, 1, ListOptions{Page: 2, PageSize: 2})
	if err != nil {
		t.Fatalf("page 2: %v", err)
	}
	if total2 != 3 || len(page2) != 1 {
		t.Fatalf("page2: total=%d len=%d, want 3/1", total2, len(page2))
	}
	if page2[0].ID != 1001 {
		t.Fatalf("page2 id = %d, want 1001", page2[0].ID)
	}

	// 越界页:空集合 + 总数不变(前端据此显示空页而不是报错)
	page3, total3, err := repo.FindByUserID(ctx, 1, ListOptions{Page: 3, PageSize: 2})
	if err != nil {
		t.Fatalf("page 3: %v", err)
	}
	if total3 != 3 || len(page3) != 0 {
		t.Fatalf("page3: total=%d len=%d, want 3/0", total3, len(page3))
	}
}

// RCP-004: 不传分页参数时返回全部匹配行(清空回收站的分批任务依赖该行为)。
func TestRecycleRepo_FindByUserID_NoPaging(t *testing.T) {
	db := newRecycleTestDB(t)
	seedRecycleFixtures(t, db)
	repo := NewRecycleRepo(db)

	records, total, err := repo.FindByUserID(context.Background(), 1, ListOptions{})
	if err != nil {
		t.Fatalf("FindByUserID: %v", err)
	}
	if total != 3 || len(records) != 3 {
		t.Fatalf("total=%d len=%d, want 3/3", total, len(records))
	}
}
