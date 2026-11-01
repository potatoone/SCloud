package service

import (
	"context"
	"testing"

	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"

	"scloud/internal/models"
)

// ============================================================================
// 搜索权限范围测试
//
// 覆盖 PgSearcher 的共享范围解析:被 ACL 共享的子树应当可搜到,而被子树内
// 更近的 ACL 收窄(未授予当前用户读权限)的部分必须被排除。
//
// 权限模型的语义是"就近 ACL 祖先":更深层的 ACL 会覆盖外层授予,因此
// 仅按 path 前缀匹配会泄露用户无权读取的文件名,这正是本组用例要锁住的行为。
// ============================================================================

const (
	testSearchBobID   = int64(9001)
	testSearchCarolID = int64(9002)

	// 节点 ID
	nodeBobHome        = int64(100)
	nodeBobPublic      = int64(101)
	nodeBobPublicFile  = int64(102)
	nodeBobSalary      = int64(103)
	nodeBobSalaryFile  = int64(104)
	nodeCarolHome      = int64(110)
	nodeCarolOwnSecret = int64(111)

	// 组 ID
	testSearchGroupID = int64(700)
)

// newSearchTestDB 创建带 ACL 相关表的内存库。
func newSearchTestDB(t *testing.T) *gorm.DB {
	t.Helper()
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{
		Logger: logger.Default.LogMode(logger.Silent),
	})
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	if err := db.AutoMigrate(
		&models.Node{}, &models.ACLUser{}, &models.ACLGroup{}, &models.UserGroup{},
	); err != nil {
		t.Fatalf("AutoMigrate: %v", err)
	}
	return db
}

// seedSearchFixture 建立如下目录树与授权:
//
//	/home/bob                      ACL: bob=全权限, carol=读   ← carol 的共享根
//	/home/bob/public/readable.txt  无 ACL(继承 /home/bob)
//	/home/bob/salary/secret.txt    无 ACL(继承 /home/bob/salary)
//	/home/bob/salary               ACL: bob=全权限               ← 收窄点
//	/home/carol/own-secret.txt     无 ACL(carol 自己的文件)
//
// deepen 为 true 时,/home/bob/salary 额外授予 carol 所属组读权限 ——
// 此时该节点对 carol 不再构成收窄,其子树应保持可见。
func seedSearchFixture(t *testing.T, db *gorm.DB, deepenWithGroup bool) {
	t.Helper()

	parentBob := nodeBobHome
	parentCarol := nodeCarolHome

	nodes := []*models.Node{
		{ID: nodeBobHome, Name: "bob", Path: "/home/bob", IsDir: true, OwnerID: testSearchBobID, StorageID: "personal"},
		{ID: nodeBobPublic, Name: "public", Path: "/home/bob/public", IsDir: true, ParentID: &parentBob, OwnerID: testSearchBobID, StorageID: "personal"},
		{ID: nodeBobPublicFile, Name: "readable.txt", Path: "/home/bob/public/readable.txt", ParentID: &parentBob, OwnerID: testSearchBobID, StorageID: "personal"},
		{ID: nodeBobSalary, Name: "salary", Path: "/home/bob/salary", IsDir: true, ParentID: &parentBob, OwnerID: testSearchBobID, StorageID: "personal"},
		{ID: nodeBobSalaryFile, Name: "secret.txt", Path: "/home/bob/salary/secret.txt", ParentID: &parentBob, OwnerID: testSearchBobID, StorageID: "personal"},
		{ID: nodeCarolHome, Name: "carol", Path: "/home/carol", IsDir: true, OwnerID: testSearchCarolID, StorageID: "personal"},
		{ID: nodeCarolOwnSecret, Name: "own-secret.txt", Path: "/home/carol/own-secret.txt", ParentID: &parentCarol, OwnerID: testSearchCarolID, StorageID: "personal"},
	}
	if err := db.Create(&nodes).Error; err != nil {
		t.Fatalf("seed nodes: %v", err)
	}

	acls := []*models.ACLUser{
		{ID: 1, NodeID: nodeBobHome, UserID: testSearchBobID, Perm: int16(AllPerms)},
		{ID: 2, NodeID: nodeBobHome, UserID: testSearchCarolID, Perm: int16(PermRead)},
		{ID: 3, NodeID: nodeBobSalary, UserID: testSearchBobID, Perm: int16(AllPerms)},
	}
	if err := db.Create(&acls).Error; err != nil {
		t.Fatalf("seed user acls: %v", err)
	}

	if deepenWithGroup {
		if err := db.Create(&models.UserGroup{UserID: testSearchCarolID, GroupID: testSearchGroupID}).Error; err != nil {
			t.Fatalf("seed user group: %v", err)
		}
		if err := db.Create(&models.ACLGroup{
			ID: 9, NodeID: nodeBobSalary, GroupID: testSearchGroupID, Perm: int16(PermRead),
		}).Error; err != nil {
			t.Fatalf("seed group acl: %v", err)
		}
	}
}

// searchPaths 以指定用户身份执行一次搜索,返回命中的路径集合。
func searchPaths(t *testing.T, searcher *PgSearcher, userID int64, keyword string) []string {
	t.Helper()
	res, err := searcher.Search(context.Background(), SearchReq{
		Q:        keyword,
		UserID:   userID,
		Page:     1,
		PageSize: 50,
	})
	if err != nil {
		t.Fatalf("Search(%q): %v", keyword, err)
	}
	out := make([]string, 0, len(res.Items))
	for _, item := range res.Items {
		out = append(out, item.Node.Path)
	}
	return out
}

func containsPath(paths []string, want string) bool {
	for _, p := range paths {
		if p == want {
			return true
		}
	}
	return false
}

// TestPgSearcher_SharedSubtreeIsSearchable 验证被 ACL 共享的子树可被检索到。
func TestPgSearcher_SharedSubtreeIsSearchable(t *testing.T) {
	db := newSearchTestDB(t)
	seedSearchFixture(t, db, false)
	searcher := NewPgSearcher(db)

	paths := searchPaths(t, searcher, testSearchCarolID, "readable")
	if !containsPath(paths, "/home/bob/public/readable.txt") {
		t.Fatalf("被共享的文件应可搜到,实际结果: %v", paths)
	}
}

// TestPgSearcher_ShadowedSubtreeExcluded 验证被更近 ACL 收窄的子树不出现在结果中。
func TestPgSearcher_ShadowedSubtreeExcluded(t *testing.T) {
	db := newSearchTestDB(t)
	seedSearchFixture(t, db, false)
	searcher := NewPgSearcher(db)

	paths := searchPaths(t, searcher, testSearchCarolID, "secret")
	if containsPath(paths, "/home/bob/salary/secret.txt") {
		t.Fatalf("carol 对 /home/bob/salary 无读权限,其下文件不应出现在搜索结果中: %v", paths)
	}
	// carol 自己的同名文件不受收窄条件影响(验证 OR 组的括号边界正确)。
	if !containsPath(paths, "/home/carol/own-secret.txt") {
		t.Fatalf("carol 自己的文件应可搜到,实际结果: %v", paths)
	}

	// 属主仍应能搜到自己的文件。
	bobPaths := searchPaths(t, searcher, testSearchBobID, "secret")
	if !containsPath(bobPaths, "/home/bob/salary/secret.txt") {
		t.Fatalf("属主应能搜到自己的文件,实际结果: %v", bobPaths)
	}
}

// TestPgSearcher_DeeperGrantViaGroupIsNotShadowed 验证收窄点若通过组授予了读权限,
// 其子树应保持可见 —— 收窄判定必须同时考虑组级 ACL,否则会误伤合法共享。
func TestPgSearcher_DeeperGrantViaGroupIsNotShadowed(t *testing.T) {
	db := newSearchTestDB(t)
	seedSearchFixture(t, db, true)
	searcher := NewPgSearcher(db)

	paths := searchPaths(t, searcher, testSearchCarolID, "secret")
	if !containsPath(paths, "/home/bob/salary/secret.txt") {
		t.Fatalf("该子树已通过组授予 carol 读权限,不应被收窄,实际结果: %v", paths)
	}
}
