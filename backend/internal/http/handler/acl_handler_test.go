package handler

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"

	"scloud/internal/models"
	"scloud/internal/pkg/id"
	"scloud/internal/repository"
	"scloud/internal/service"
)

// ============================================================================
// ACL Handler 测试 — 真实仓储 + 内存 SQLite(含审计日志落库断言)
// ============================================================================

type aclTestEnv struct {
	h        *ACLHandler
	secLog   repository.SecurityLogRepository
	userRepo repository.UserRepository
	nodeRepo repository.NodeRepository
}

func newACLTestEnv(t *testing.T) *aclTestEnv {
	t.Helper()
	if err := id.Init(0); err != nil {
		t.Fatalf("id.Init: %v", err)
	}
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{
		Logger: logger.Default.LogMode(logger.Silent),
	})
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	if err := db.AutoMigrate(
		&models.User{}, &models.Node{}, &models.Group{},
		&models.ACLUser{}, &models.ACLGroup{}, &models.SecurityLog{},
	); err != nil {
		t.Fatalf("AutoMigrate: %v", err)
	}
	if err := db.Exec("CREATE TABLE IF NOT EXISTS sc_user_groups (user_id INTEGER NOT NULL, group_id INTEGER NOT NULL, created_at DATETIME)").Error; err != nil {
		t.Fatalf("create sc_user_groups: %v", err)
	}

	userRepo := repository.NewUserRepository(db)
	groupRepo := repository.NewGroupRepository(db)
	nodeRepo := repository.NewNodeRepo(db)
	aclRepo := repository.NewACLRepo(db)
	secLog := repository.NewSecurityLogRepository(db)

	permSvc := service.NewPermissionService(nodeRepo, aclRepo, groupRepo, userRepo, nil, nil)
	return &aclTestEnv{
		h:        NewACLHandler(permSvc, secLog),
		secLog:   secLog,
		userRepo: userRepo,
		nodeRepo: nodeRepo,
	}
}

// withActor 模拟认证中间件写入身份(键名与 middleware/auth.go 的 contextKey* 一致)。
func withActor(userID int64, role string) gin.HandlerFunc {
	return func(c *gin.Context) {
		c.Set("auth_user_id", userID)
		c.Set("auth_role", role)
		c.Next()
	}
}

func aclMkUser(t *testing.T, env *aclTestEnv, name, role string) *models.User {
	t.Helper()
	u := &models.User{Username: name, Password: "x", Status: 1, Role: role}
	if err := env.userRepo.Create(context.Background(), u); err != nil {
		t.Fatalf("create user %s: %v", name, err)
	}
	return u
}

func aclMkDir(t *testing.T, env *aclTestEnv, ownerID int64, path, name string) *models.Node {
	t.Helper()
	n := &models.Node{Name: name, Path: path, IsDir: true, OwnerID: ownerID, StorageID: "local"}
	if err := env.nodeRepo.Create(context.Background(), n); err != nil {
		t.Fatalf("create node %s: %v", path, err)
	}
	return n
}

// ACLH-001: 参数缺失 400;非 owner 授权 403 且不产生审计。
func TestACLHandler_RejectsMissingPathAndForbidden(t *testing.T) {
	gin.SetMode(gin.TestMode)
	env := newACLTestEnv(t)
	owner := aclMkUser(t, env, "owner", "user")
	intruder := aclMkUser(t, env, "intruder", "user")
	target := aclMkUser(t, env, "target", "user")
	dir := aclMkDir(t, env, owner.ID, "/home/owner", "owner")

	r := gin.New()
	grp := r.Group("/api/v1", withActor(intruder.ID, "user"))
	env.h.RegisterRoutes(grp)

	// path 缺失 → 400
	w := httptest.NewRecorder()
	r.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/api/v1/files/acl", nil))
	if w.Code != http.StatusBadRequest {
		t.Fatalf("缺 path 应 400, got %d body=%s", w.Code, w.Body.String())
	}

	// 非 owner 授权 → 403
	body := fmt.Sprintf(`{"path":%q,"userId":%q,"perm":1}`, dir.Path, strconv.FormatInt(target.ID, 10))
	w = httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPut, "/api/v1/files/acl/user", strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	r.ServeHTTP(w, req)
	if w.Code != http.StatusForbidden {
		t.Fatalf("越权授权应 403, got %d body=%s", w.Code, w.Body.String())
	}

	// 失败的授权不得产生审计
	logs, total, err := env.secLog.List(context.Background(), 1, 10, repository.SecurityLogFilter{Action: "acl_grant"})
	if err != nil {
		t.Fatalf("List security logs: %v", err)
	}
	if total != 0 || len(logs) != 0 {
		t.Fatalf("越权失败不应写审计, got total=%d", total)
	}
}

// ACLH-002: 授权/撤销成功写入审计(acl_grant / acl_revoke,含操作者与资源)。
func TestACLHandler_GrantAndRevokeWriteAudit(t *testing.T) {
	gin.SetMode(gin.TestMode)
	env := newACLTestEnv(t)
	owner := aclMkUser(t, env, "owner", "user")
	target := aclMkUser(t, env, "target", "user")
	dir := aclMkDir(t, env, owner.ID, "/home/owner", "owner")

	r := gin.New()
	grp := r.Group("/api/v1", withActor(owner.ID, "user"))
	env.h.RegisterRoutes(grp)

	// 授权 → 200
	body := fmt.Sprintf(`{"path":%q,"userId":%q,"perm":%d}`, dir.Path, strconv.FormatInt(target.ID, 10), service.PermRead|service.PermDownload)
	w := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPut, "/api/v1/files/acl/user", strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", "scloud-test")
	r.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("授权应 200, got %d body=%s", w.Code, w.Body.String())
	}

	logs, total, err := env.secLog.List(context.Background(), 1, 10, repository.SecurityLogFilter{Action: "acl_grant"})
	if err != nil {
		t.Fatalf("List security logs: %v", err)
	}
	if total != 1 || len(logs) != 1 {
		t.Fatalf("应产生 1 条 acl_grant 审计, got total=%d", total)
	}
	entry := logs[0]
	if entry.Username != "owner" || entry.Resource != dir.Path || entry.Status != "success" {
		t.Fatalf("审计字段异常: %+v", entry)
	}
	if !strings.Contains(entry.Detail, "user="+strconv.FormatInt(target.ID, 10)) || !strings.Contains(entry.Detail, "perm=") {
		t.Fatalf("审计 detail 异常: %q", entry.Detail)
	}
	if entry.IP == "" || entry.UA != "scloud-test" {
		t.Fatalf("审计应记录 IP/UA: ip=%q ua=%q", entry.IP, entry.UA)
	}

	// 撤销 → 200 + acl_revoke
	w = httptest.NewRecorder()
	revokeURL := "/api/v1/files/acl/user?path=" + dir.Path + "&userId=" + strconv.FormatInt(target.ID, 10)
	r.ServeHTTP(w, httptest.NewRequest(http.MethodDelete, revokeURL, nil))
	if w.Code != http.StatusOK {
		t.Fatalf("撤销应 200, got %d body=%s", w.Code, w.Body.String())
	}
	logs, total, err = env.secLog.List(context.Background(), 1, 10, repository.SecurityLogFilter{Action: "acl_revoke"})
	if err != nil || total != 1 || len(logs) != 1 {
		t.Fatalf("应产生 1 条 acl_revoke 审计: total=%d err=%v", total, err)
	}
	if logs[0].Username != "owner" || logs[0].Resource != dir.Path {
		t.Fatalf("撤销审计字段异常: %+v", logs[0])
	}
}

// ACLH-003: GET /files/granted 返回"我被授予"的节点(含属主名与权限位)。
func TestACLHandler_ListGranted(t *testing.T) {
	gin.SetMode(gin.TestMode)
	env := newACLTestEnv(t)
	owner := aclMkUser(t, env, "owner", "user")
	grantee := aclMkUser(t, env, "grantee", "user")
	dir := aclMkDir(t, env, owner.ID, "/home/owner/shared", "shared")

	// owner 授予 grantee 读权限
	rOwner := gin.New()
	env.h.RegisterRoutes(rOwner.Group("/api/v1", withActor(owner.ID, "user")))
	body := fmt.Sprintf(`{"path":%q,"userId":%q,"perm":%d}`, dir.Path, strconv.FormatInt(grantee.ID, 10), service.PermRead)
	w := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPut, "/api/v1/files/acl/user", strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	rOwner.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("授权应 200, got %d body=%s", w.Code, w.Body.String())
	}

	// grantee 拉取"共享给我"
	rGrantee := gin.New()
	env.h.RegisterRoutes(rGrantee.Group("/api/v1", withActor(grantee.ID, "user")))
	w = httptest.NewRecorder()
	rGrantee.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/api/v1/files/granted", nil))
	if w.Code != http.StatusOK {
		t.Fatalf("共享给我应 200, got %d body=%s", w.Code, w.Body.String())
	}
	code, data := decodeEnvelope(t, w.Body.String())
	if code != 0 {
		t.Fatalf("业务码应为 0, got %d", code)
	}
	items, _ := data["items"].([]any)
	if len(items) != 1 {
		t.Fatalf("应返回 1 条, got %d (%v)", len(items), data)
	}
	item, _ := items[0].(map[string]any)
	if item["name"] != "shared" || item["ownerName"] != "owner" || item["isDir"] != true {
		t.Fatalf("条目字段异常: %v", item)
	}
	if perm, _ := item["perm"].(float64); int(perm) != service.PermRead {
		t.Fatalf("perm: got %v, want %d", item["perm"], service.PermRead)
	}
}
