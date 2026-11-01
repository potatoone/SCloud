package repository

import (
	"context"
	"sort"
	"strings"
	"testing"
	"time"

	"gorm.io/gorm"

	"scloud/internal/models"
)

// ============================================================================
// 列表筛选测试 (FILTER-001 ~)
//
// 覆盖管理端用户列表与安全日志列表的筛选条件。这两处的筛选此前要么完全
// 不存在(用户关键字:前端发 q、后端从未读过),要么只有动作与用户名两项。
// ============================================================================

// 固定的测试时间点,全部用 UTC,避免测试结果随运行机器的时区变化。
var (
	sep01 = time.Date(2026, 9, 1, 12, 0, 0, 0, time.UTC)
	sep19 = time.Date(2026, 9, 19, 23, 59, 59, 0, time.UTC)
	sep20 = time.Date(2026, 9, 20, 0, 0, 0, 0, time.UTC)
	aug15 = time.Date(2026, 8, 15, 0, 0, 0, 0, time.UTC)
)

// seedUsers 写入四个用户,覆盖大小写、可空列与时间边界。
//
//	alice  管理员 启用   09-01 12:00   昵称 Alice Wang / 邮箱 alice@...
//	bob    普通   禁用   09-19 23:59   昵称 Bob       / 邮箱 bob@...
//	carol  普通   启用   09-20 00:00   昵称、邮箱均为 NULL(边界:区间上界之外)
//	dave   普通   启用   08-15 00:00   昵称 Alice Cooper(用于验证昵称列参与匹配)
func seedUsers(t *testing.T, db *gorm.DB) {
	t.Helper()
	users := []*models.User{
		{ID: 101, Username: "alice", Password: "x", Status: 1, Role: "admin",
			Nickname: strPtr("Alice Wang"), Email: strPtr("alice@example.com"), CreatedAt: sep01},
		{ID: 102, Username: "bob", Password: "x", Status: 0, Role: "user",
			Nickname: strPtr("Bob"), Email: strPtr("bob@example.com"), CreatedAt: sep19},
		{ID: 103, Username: "carol", Password: "x", Status: 1, Role: "user",
			CreatedAt: sep20},
		{ID: 104, Username: "dave", Password: "x", Status: 1, Role: "user",
			Nickname: strPtr("Alice Cooper"), Email: strPtr("dave@example.com"), CreatedAt: aug15},
	}
	if err := db.Create(&users).Error; err != nil {
		t.Fatalf("seed users: %v", err)
	}
}

func strPtr(s string) *string { return &s }
func int16Ptr(v int16) *int16 { return &v }

// findUsernames 执行一次用户查询并返回用户名集合与总数,便于断言。
func findUsernames(t *testing.T, repo UserRepository, f *UserFilter) ([]string, int64) {
	t.Helper()
	users, total, err := repo.FindAll(context.Background(), ListOptions{Page: 1, PageSize: 50, UserFilter: f})
	if err != nil {
		t.Fatalf("FindAll: %v", err)
	}
	names := make([]string, 0, len(users))
	for _, u := range users {
		names = append(names, u.Username)
	}
	sort.Strings(names)
	return names, total
}

func assertNames(t *testing.T, got []string, want ...string) {
	t.Helper()
	sort.Strings(want)
	if strings.Join(got, ",") != strings.Join(want, ",") {
		t.Errorf("结果不符\n got: %v\nwant: %v", got, want)
	}
}

// FILTER-001: 不传筛选条件时返回全部,总数等于条数。
func TestUserFilter_NoFilter(t *testing.T) {
	db := newTestDB(t)
	seedUsers(t, db)
	repo := NewUserRepository(db)

	names, total := findUsernames(t, repo, nil)
	assertNames(t, names, "alice", "bob", "carol", "dave")
	if total != 4 {
		t.Errorf("total: got %d, want 4", total)
	}
}

// FILTER-002: 关键字同时匹配用户名/昵称/邮箱三列,且大小写不敏感。
//
// 大小写不敏感是刻意的:LIKE 的敏感性由数据库排序规则决定(PG 敏感、
// SQLite 的 ASCII 不敏感)。若只用 LIKE,"搜 Alice 能不能找到 alice"
// 会随部署的数据库而变,而且测试跑 SQLite 会掩盖生产 PG 的差异。
func TestUserFilter_KeywordMatchesThreeColumnsCaseInsensitively(t *testing.T) {
	db := newTestDB(t)
	seedUsers(t, db)
	repo := NewUserRepository(db)

	// 命中 alice(用户名) 与 dave(昵称 "Alice Cooper")
	names, total := findUsernames(t, repo, &UserFilter{Keyword: "ALICE"})
	assertNames(t, names, "alice", "dave")
	if total != 2 {
		t.Errorf("total: got %d, want 2", total)
	}

	// 命中邮箱列
	names, _ = findUsernames(t, repo, &UserFilter{Keyword: "bob@example"})
	assertNames(t, names, "bob")
}

// FILTER-003: 关键字里的 % / _ 按字面量处理,不得被当作通配符。
//
// 不转义的话 "%" 会匹配全部用户 —— 管理员以为缩小了范围,实际拿到了全量。
func TestUserFilter_KeywordEscapesWildcards(t *testing.T) {
	db := newTestDB(t)
	seedUsers(t, db)
	repo := NewUserRepository(db)

	for _, kw := range []string{"%", "_", "%%"} {
		names, total := findUsernames(t, repo, &UserFilter{Keyword: kw})
		if len(names) != 0 || total != 0 {
			t.Errorf("关键字 %q 应无匹配(通配符须按字面量处理),got %v total=%d", kw, names, total)
		}
	}
}

// FILTER-004: 状态筛选。0 是有效取值,不能被当成"不过滤"。
func TestUserFilter_Status(t *testing.T) {
	db := newTestDB(t)
	seedUsers(t, db)
	repo := NewUserRepository(db)

	names, total := findUsernames(t, repo, &UserFilter{Status: int16Ptr(0)})
	assertNames(t, names, "bob")
	if total != 1 {
		t.Errorf("禁用用户 total: got %d, want 1", total)
	}

	names, _ = findUsernames(t, repo, &UserFilter{Status: int16Ptr(1)})
	assertNames(t, names, "alice", "carol", "dave")
}

// FILTER-005: 角色筛选。
func TestUserFilter_Role(t *testing.T) {
	db := newTestDB(t)
	seedUsers(t, db)
	repo := NewUserRepository(db)

	names, _ := findUsernames(t, repo, &UserFilter{Role: "admin"})
	assertNames(t, names, "alice")

	names, _ = findUsernames(t, repo, &UserFilter{Role: "user"})
	assertNames(t, names, "bob", "carol", "dave")
}

// FILTER-006: 注册时间区间左闭右开 —— 上界取"次日零点"时,截止当天的记录必须包含在内。
//
// 这条是本轮最容易写错的地方:若上界直接取用户选的日期零点(而非次日零点),
// "截止 09-19" 会把 09-19 当天产生的全部用户漏掉,而结果只是"这天没人注册"。
func TestUserFilter_CreatedDateRangeIsHalfOpen(t *testing.T) {
	db := newTestDB(t)
	seedUsers(t, db)
	repo := NewUserRepository(db)

	from := time.Date(2026, 9, 1, 0, 0, 0, 0, time.UTC)
	toExclusive := time.Date(2026, 9, 20, 0, 0, 0, 0, time.UTC) // = "截止 09-19" 的次日零点

	names, total := findUsernames(t, repo, &UserFilter{CreatedFrom: &from, CreatedTo: &toExclusive})
	// carol 的 09-20 00:00 恰好落在上界,按左闭右开应被排除
	assertNames(t, names, "alice", "bob")
	if total != 2 {
		t.Errorf("total: got %d, want 2", total)
	}

	// 只给下界:含 alice 的 09-01 12:00,不含 08-15 的 dave
	names, _ = findUsernames(t, repo, &UserFilter{CreatedFrom: &from})
	assertNames(t, names, "alice", "bob", "carol")

	// 只给上界
	names, _ = findUsernames(t, repo, &UserFilter{CreatedTo: &toExclusive})
	assertNames(t, names, "alice", "bob", "dave")
}

// FILTER-007: 筛选生效时总数必须与条数一致。
//
// 回归用例:此前 FindAll 的 Count 与 Find 各建一次查询且都没有 WHERE ——
// 即关键字筛选完全不存在,而分页 total 恒为全表行数。
func TestUserFilter_TotalMatchesFilteredItems(t *testing.T) {
	db := newTestDB(t)
	seedUsers(t, db)
	repo := NewUserRepository(db)

	// 每页 1 条:total 必须是筛选后的 2,而不是全表的 4
	users, total, err := repo.FindAll(context.Background(), ListOptions{
		Page: 1, PageSize: 1, UserFilter: &UserFilter{Keyword: "alice"},
	})
	if err != nil {
		t.Fatalf("FindAll: %v", err)
	}
	if len(users) != 1 {
		t.Errorf("每页 1 条,本页应返回 1 条,got %d", len(users))
	}
	if total != 2 {
		t.Errorf("total 应为筛选后的 2(而非全表 4),got %d", total)
	}
}

// FILTER-008: 筛选条件组合时,关键字内部的 OR 不得影响外层 AND。
//
// 关键字的三个 LIKE 是 OR 关系,若不加括号,后面 status/role 的 AND 会被
// OR 短路:筛选"管理员 + 关键字 alice"会返回所有叫 alice 的用户,
// 无论其角色 —— 看起来只是"筛选没生效"。
func TestUserFilter_KeywordOrGroupingDoesNotLeak(t *testing.T) {
	db := newTestDB(t)
	seedUsers(t, db)
	repo := NewUserRepository(db)

	// dave 的昵称含 Alice 但不是管理员
	names, total := findUsernames(t, repo, &UserFilter{Keyword: "alice", Role: "admin"})
	assertNames(t, names, "alice")
	if total != 1 {
		t.Errorf("total: got %d, want 1 —— 关键字内层的 OR 漏过了外层的角色过滤", total)
	}
}

// ============================================================================
// 安全日志筛选
// ============================================================================

func seedLogs(t *testing.T, db *gorm.DB) {
	t.Helper()
	logs := []*models.SecurityLog{
		{UserID: 101, Username: "alice", Action: "login", Status: "success", IP: "10.0.0.1", CreatedAt: sep01},
		{UserID: 101, Username: "alice", Action: "login", Status: "failed", IP: "10.0.0.2", CreatedAt: sep19},
		{UserID: 102, Username: "bob", Action: "file_op", Status: "success", IP: "10.0.0.3", CreatedAt: sep19},
		{UserID: 103, Username: "Carol", Action: "logout", Status: "success", IP: "10.0.0.4", CreatedAt: sep20},
	}
	if err := db.Create(&logs).Error; err != nil {
		t.Fatalf("seed logs: %v", err)
	}
}

func findLogActions(t *testing.T, repo SecurityLogRepository, f SecurityLogFilter) ([]string, int64) {
	t.Helper()
	logs, total, err := repo.List(context.Background(), 1, 50, f)
	if err != nil {
		t.Fatalf("List: %v", err)
	}
	keys := make([]string, 0, len(logs))
	for _, l := range logs {
		keys = append(keys, l.Username+"/"+l.Action+"/"+l.Status)
	}
	sort.Strings(keys)
	return keys, total
}

// FILTER-009: 动作精确匹配(前缀相同不应误命中)。
func TestLogFilter_ActionExact(t *testing.T) {
	db := newTestDB(t)
	seedLogs(t, db)
	repo := NewSecurityLogRepository(db)

	keys, total := findLogActions(t, repo, SecurityLogFilter{Action: "login"})
	assertNames(t, keys, "alice/login/failed", "alice/login/success")
	if total != 2 {
		t.Errorf("total: got %d, want 2", total)
	}

	keys, _ = findLogActions(t, repo, SecurityLogFilter{Action: "log"})
	if len(keys) != 0 {
		t.Errorf("动作是精确匹配,'log' 不应命中 'login'/'logout',got %v", keys)
	}
}

// FILTER-010: 用户名模糊匹配且大小写不敏感。
func TestLogFilter_UsernameCaseInsensitive(t *testing.T) {
	db := newTestDB(t)
	seedLogs(t, db)
	repo := NewSecurityLogRepository(db)

	// 库里存的是 "Carol",用全小写查也必须命中
	keys, total := findLogActions(t, repo, SecurityLogFilter{Username: "carol"})
	assertNames(t, keys, "Carol/logout/success")
	if total != 1 {
		t.Errorf("total: got %d, want 1", total)
	}

	// 模糊匹配:ali 命中 alice 的两条
	keys, _ = findLogActions(t, repo, SecurityLogFilter{Username: "ali"})
	assertNames(t, keys, "alice/login/failed", "alice/login/success")
}

// FILTER-011: 结果筛选 —— 审计里最常用的一个维度(只看失败)。
func TestLogFilter_Status(t *testing.T) {
	db := newTestDB(t)
	seedLogs(t, db)
	repo := NewSecurityLogRepository(db)

	keys, total := findLogActions(t, repo, SecurityLogFilter{Status: "failed"})
	assertNames(t, keys, "alice/login/failed")
	if total != 1 {
		t.Errorf("total: got %d, want 1", total)
	}
}

// FILTER-012: 时间区间左闭右开,与用户列表同语义。
func TestLogFilter_DateRangeHalfOpen(t *testing.T) {
	db := newTestDB(t)
	seedLogs(t, db)
	repo := NewSecurityLogRepository(db)

	from := time.Date(2026, 9, 19, 0, 0, 0, 0, time.UTC)
	toExclusive := time.Date(2026, 9, 20, 0, 0, 0, 0, time.UTC) // "截止 09-19"

	keys, total := findLogActions(t, repo, SecurityLogFilter{From: &from, To: &toExclusive})
	// 09-20 00:00 的 carol 记录落在上界,应被排除
	assertNames(t, keys, "alice/login/failed", "bob/file_op/success")
	if total != 2 {
		t.Errorf("total: got %d, want 2", total)
	}
}

// FILTER-013: 多条件组合时全部生效(动作 + 结果 + 时间)。
func TestLogFilter_Combined(t *testing.T) {
	db := newTestDB(t)
	seedLogs(t, db)
	repo := NewSecurityLogRepository(db)

	from := time.Date(2026, 9, 18, 0, 0, 0, 0, time.UTC)
	keys, total := findLogActions(t, repo, SecurityLogFilter{
		Action: "login", Status: "failed", Username: "ALICE", From: &from,
	})
	assertNames(t, keys, "alice/login/failed")
	if total != 1 {
		t.Errorf("total: got %d, want 1", total)
	}
}

// FILTER-014: 分页与筛选共存时 total 为筛选后的总数。
func TestLogFilter_TotalRespectsFilter(t *testing.T) {
	db := newTestDB(t)
	seedLogs(t, db)
	repo := NewSecurityLogRepository(db)

	_, total, err := repo.List(context.Background(), 1, 1, SecurityLogFilter{Action: "login"})
	if err != nil {
		t.Fatalf("List: %v", err)
	}
	if total != 2 {
		t.Errorf("total 应为筛选后的 2(而非全表 4),got %d", total)
	}
}
