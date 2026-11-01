package service

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"

	"scloud/internal/http/response"
	"scloud/internal/models"
	"scloud/internal/pkg/id"
	"scloud/internal/repository"
)

// TestValidatePermMask 校验 ACL 权限位掩码的取值范围。
//
// perm 是全权限位(1|2|4|8|16|32 = 63)的任意子集。0 是合法的显式"无权限",
// 超出该位域的值必须被拒绝——否则低位用于存储其他语义时会造成静默越权。
func TestValidatePermMask(t *testing.T) {
	cases := []struct {
		name    string
		perm    int
		wantErr bool
	}{
		{"无权限", 0, false},
		{"只读", PermRead, false},
		{"读写组合", PermRead | PermWrite | PermDelete, false},
		{"全权限", AllPerms, false},
		{"含越界位 64", AllPerms | 64, true},
		{"高位垃圾值", 128, true},
		{"负数", -1, true},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			err := validatePermMask(tc.perm)
			if tc.wantErr && err == nil {
				t.Fatalf("perm=%d 应被拒绝,实际通过", tc.perm)
			}
			if !tc.wantErr && err != nil {
				t.Fatalf("perm=%d 应通过,实际报错: %v", tc.perm, err)
			}
		})
	}
}

// ============================================================================
// ACL 管理面测试 — 内存 SQLite + 真实仓储
//
// 用真实仓储而非 mock:就近祖先继承、收窄、用户/组并集、upsert 单行约束
// 都是"服务层只表达意图、仓储/CTE 决定结果"的行为,只有真库能验证。
// ============================================================================

// permTestEnv ACL 测试环境。
type permTestEnv struct {
	svc       *PermissionService
	db        *gorm.DB
	userRepo  repository.UserRepository
	groupRepo repository.GroupRepository
	nodeRepo  repository.NodeRepository
	aclRepo   repository.ACLRepositoryExt
}

// assertAPICode 断言错误是携带指定业务码的 ApiError。
func assertAPICode(t *testing.T, err error, code int) {
	t.Helper()
	if err == nil {
		t.Fatalf("应返回错误码 %d,实际成功", code)
	}
	var apiErr *response.ApiError
	if !errors.As(err, &apiErr) || apiErr.Code != code {
		t.Fatalf("错误码不符: got %v, want code=%d", err, code)
	}
}

func newPermTestEnv(t *testing.T) *permTestEnv {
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
		&models.ACLUser{}, &models.ACLGroup{},
	); err != nil {
		t.Fatalf("AutoMigrate: %v", err)
	}
	// 组成员关联表由仓库以裸表名访问,测试库手动建最小结构。
	if err := db.Exec("CREATE TABLE IF NOT EXISTS sc_user_groups (user_id INTEGER NOT NULL, group_id INTEGER NOT NULL, created_at DATETIME)").Error; err != nil {
		t.Fatalf("create sc_user_groups: %v", err)
	}

	userRepo := repository.NewUserRepository(db)
	groupRepo := repository.NewGroupRepository(db)
	nodeRepo := repository.NewNodeRepo(db)
	aclRepo := repository.NewACLRepo(db)

	return &permTestEnv{
		svc:       NewPermissionService(nodeRepo, aclRepo, groupRepo, userRepo, nil, nil),
		db:        db,
		userRepo:  userRepo,
		groupRepo: groupRepo,
		nodeRepo:  nodeRepo,
		aclRepo:   aclRepo,
	}
}

func (e *permTestEnv) mkUser(t *testing.T, name, role string) *models.User {
	t.Helper()
	u := &models.User{Username: name, Password: "x", Status: 1, Role: role}
	if err := e.userRepo.Create(context.Background(), u); err != nil {
		t.Fatalf("create user %s: %v", name, err)
	}
	return u
}

func (e *permTestEnv) mkNode(t *testing.T, ownerID int64, path, name string, isDir bool, parent *models.Node) *models.Node {
	t.Helper()
	n := &models.Node{Name: name, Path: path, IsDir: isDir, OwnerID: ownerID, StorageID: "local"}
	if parent != nil {
		pid := parent.ID
		n.ParentID = &pid
	}
	if err := e.nodeRepo.Create(context.Background(), n); err != nil {
		t.Fatalf("create node %s: %v", path, err)
	}
	return n
}

func (e *permTestEnv) mkGroup(t *testing.T, name string) *models.Group {
	t.Helper()
	g := &models.Group{Name: name}
	if err := e.groupRepo.Create(context.Background(), g); err != nil {
		t.Fatalf("create group %s: %v", name, err)
	}
	return g
}

func (e *permTestEnv) joinGroup(t *testing.T, userID, groupID int64) {
	t.Helper()
	if err := e.db.Exec(
		"INSERT INTO sc_user_groups (user_id, group_id, created_at) VALUES (?, ?, ?)",
		userID, groupID, time.Now(),
	).Error; err != nil {
		t.Fatalf("join group: %v", err)
	}
}

// ACL-001: 管理门禁 — 仅 admin 或节点 owner 可读写 ACL,未登录/不存在路径分别报 1001/3001。
func TestManageableNode_AccessControl(t *testing.T) {
	env := newPermTestEnv(t)
	owner := env.mkUser(t, "owner", "user")
	other := env.mkUser(t, "other", "user")
	admin := env.mkUser(t, "admin1", "admin")
	dir := env.mkNode(t, owner.ID, "/home/owner", "owner", true, nil)
	ctx := context.Background()

	if _, err := env.svc.ListACLsOnPath(ctx, &UserContext{UserID: owner.ID, Role: "user"}, dir.Path); err != nil {
		t.Fatalf("owner 应可管理: %v", err)
	}
	if _, err := env.svc.ListACLsOnPath(ctx, &UserContext{UserID: admin.ID, Role: "admin"}, dir.Path); err != nil {
		t.Fatalf("admin 应可管理: %v", err)
	}
	_, err := env.svc.ListACLsOnPath(ctx, &UserContext{UserID: other.ID, Role: "user"}, dir.Path)
	assertAPICode(t, err, response.ErrCodeNoPermission)
	_, err = env.svc.ListACLsOnPath(ctx, nil, dir.Path)
	assertAPICode(t, err, response.ErrCodeUnauthorized)
	_, err = env.svc.ListACLsOnPath(ctx, &UserContext{UserID: owner.ID, Role: "user"}, "/nonexistent")
	assertAPICode(t, err, response.ErrCodeNotFound)
}

// ACL-002: 授权参数校验(目标存在/掩码范围/越权)与 upsert 单行语义。
func TestSetUserACLOnPath_ValidationAndUpsert(t *testing.T) {
	env := newPermTestEnv(t)
	owner := env.mkUser(t, "owner", "user")
	target := env.mkUser(t, "target", "user")
	outsider := env.mkUser(t, "outsider", "user")
	dir := env.mkNode(t, owner.ID, "/home/owner", "owner", true, nil)
	ctx := context.Background()
	caller := &UserContext{UserID: owner.ID, Role: "user"}

	assertAPICode(t, env.svc.SetUserACLOnPath(ctx, caller, dir.Path, 123456789, PermRead),
		response.ErrCodeParamInvalid)
	assertAPICode(t, env.svc.SetUserACLOnPath(ctx, caller, dir.Path, target.ID, 64),
		response.ErrCodeParamInvalid)
	assertAPICode(t, env.svc.SetUserACLOnPath(ctx, &UserContext{UserID: outsider.ID, Role: "user"}, dir.Path, target.ID, PermRead),
		response.ErrCodeNoPermission)

	if err := env.svc.SetUserACLOnPath(ctx, caller, dir.Path, target.ID, PermRead); err != nil {
		t.Fatalf("授权: %v", err)
	}
	want := PermRead | PermWrite | PermDownload
	if err := env.svc.SetUserACLOnPath(ctx, caller, dir.Path, target.ID, want); err != nil {
		t.Fatalf("二次授权(upsert): %v", err)
	}
	acls, err := env.aclRepo.ListUserACLs(ctx, dir.ID)
	if err != nil {
		t.Fatalf("ListUserACLs: %v", err)
	}
	if len(acls) != 1 {
		t.Fatalf("upsert 应保持单行, got %d 行", len(acls))
	}
	if int(acls[0].Perm) != want {
		t.Fatalf("perm: got %d, want %d", acls[0].Perm, want)
	}
}

// ACL-003: 列表条目组装 — 用户级在前、组级在后、主体名与存在性、owner 有效权限为全量。
func TestListACLsOnPath_Entries(t *testing.T) {
	env := newPermTestEnv(t)
	owner := env.mkUser(t, "owner", "user")
	target := env.mkUser(t, "target", "user")
	group := env.mkGroup(t, "devs")
	ghostID := int64(88888888) // 不存在的用户:模拟"授权后主体被删除"的残留条目
	dir := env.mkNode(t, owner.ID, "/home/owner", "owner", true, nil)
	ctx := context.Background()

	if err := env.aclRepo.SetUserACL(ctx, &models.ACLUser{NodeID: dir.ID, UserID: target.ID, Perm: int16(PermRead)}); err != nil {
		t.Fatalf("set user acl: %v", err)
	}
	if err := env.aclRepo.SetUserACL(ctx, &models.ACLUser{NodeID: dir.ID, UserID: ghostID, Perm: int16(PermRead)}); err != nil {
		t.Fatalf("set ghost acl: %v", err)
	}
	if err := env.aclRepo.SetGroupACL(ctx, &models.ACLGroup{NodeID: dir.ID, GroupID: group.ID, Perm: int16(PermWrite)}); err != nil {
		t.Fatalf("set group acl: %v", err)
	}

	res, err := env.svc.ListACLsOnPath(ctx, &UserContext{UserID: owner.ID, Role: "user"}, dir.Path)
	if err != nil {
		t.Fatalf("ListACLsOnPath: %v", err)
	}
	if len(res.Entries) != 3 {
		t.Fatalf("条目数: got %d, want 3", len(res.Entries))
	}
	if res.Entries[0].IsGroup || res.Entries[1].IsGroup {
		t.Fatal("用户级条目应排在组级之前")
	}
	if !res.Entries[2].IsGroup {
		t.Fatal("组级条目应排在最后")
	}
	if res.Effective != AllPerms {
		t.Fatalf("owner 有效权限应为全量, got %d", res.Effective)
	}

	byName := make(map[string]*NodeACLEntry, len(res.Entries))
	for _, e := range res.Entries {
		byName[e.Name] = e
	}
	if e := byName["target"]; e == nil || !e.Exists || e.Perm != PermRead {
		t.Fatalf("target 条目异常: %+v", byName["target"])
	}
	if e := byName["devs"]; e == nil || !e.Exists || !e.IsGroup || e.Perm != PermWrite {
		t.Fatalf("组条目异常: %+v", byName["devs"])
	}
	if e := byName[""]; e == nil || e.Exists {
		t.Fatalf("已删除主体应 exists=false(名称为空): %+v", e)
	}
}

// ACL-004: 继承与就近收窄、用户/组并集、owner/admin 短路、Check 动作位。
func TestEffectivePerm_InheritanceNarrowingUnion(t *testing.T) {
	env := newPermTestEnv(t)
	owner := env.mkUser(t, "owner", "user")
	other := env.mkUser(t, "other", "user")
	admin := env.mkUser(t, "admin1", "admin")
	group := env.mkGroup(t, "devs")
	env.joinGroup(t, other.ID, group.ID)

	root := env.mkNode(t, owner.ID, "/home/owner", "owner", true, nil)
	sub := env.mkNode(t, owner.ID, "/home/owner/sub", "sub", true, root)
	deep := env.mkNode(t, owner.ID, "/home/owner/sub/deep", "deep", true, sub)
	ctx := context.Background()

	if err := env.aclRepo.SetUserACL(ctx, &models.ACLUser{NodeID: root.ID, UserID: other.ID, Perm: int16(PermRead)}); err != nil {
		t.Fatalf("grant root: %v", err)
	}
	// 内层显式 0(收窄) + 同节点组级写入(并集)
	if err := env.aclRepo.SetUserACL(ctx, &models.ACLUser{NodeID: sub.ID, UserID: other.ID, Perm: 0}); err != nil {
		t.Fatalf("narrow sub: %v", err)
	}
	if err := env.aclRepo.SetGroupACL(ctx, &models.ACLGroup{NodeID: sub.ID, GroupID: group.ID, Perm: int16(PermWrite)}); err != nil {
		t.Fatalf("grant group: %v", err)
	}

	otherCtx := &UserContext{UserID: other.ID, Role: "user"}
	perm, err := env.svc.EffectivePerm(ctx, otherCtx, root.Path)
	if err != nil || perm != PermRead {
		t.Fatalf("root 有效权限: got %d err=%v, want %d", perm, err, PermRead)
	}
	perm, err = env.svc.EffectivePerm(ctx, otherCtx, sub.Path)
	if err != nil || perm != PermWrite {
		t.Fatalf("sub 应为 用户0∪组写=2: got %d err=%v", perm, err)
	}
	perm, err = env.svc.EffectivePerm(ctx, otherCtx, deep.Path)
	if err != nil || perm != PermWrite {
		t.Fatalf("deep 继承 sub 的最近 ACL: got %d err=%v", perm, err)
	}

	if err := env.svc.Check(ctx, otherCtx, deep.Path, PermWrite); err != nil {
		t.Fatalf("deep 应有写权限: %v", err)
	}
	assertAPICode(t, env.svc.Check(ctx, otherCtx, deep.Path, PermRead), response.ErrCodeNoPermission)
	assertAPICode(t, env.svc.Check(ctx, otherCtx, root.Path, PermWrite), response.ErrCodeNoPermission)

	// owner 与 admin 短路为全权限
	if perm, _ = env.svc.EffectivePerm(ctx, &UserContext{UserID: owner.ID, Role: "user"}, deep.Path); perm != AllPerms {
		t.Fatalf("owner 应全权限, got %d", perm)
	}
	if perm, _ = env.svc.EffectivePerm(ctx, &UserContext{UserID: admin.ID, Role: "admin"}, root.Path); perm != AllPerms {
		t.Fatalf("admin 应全权限, got %d", perm)
	}
}

// ACL-005: "共享给我" — 只列显式授予且可读的节点;排除自身/0 权限/无读;
// 祖先命中时折叠后代;深层目录可单独列出;属主名随行返回。
func TestListGrantedRoots(t *testing.T) {
	env := newPermTestEnv(t)
	a := env.mkUser(t, "alice", "user")
	b := env.mkUser(t, "bob", "user")
	c := env.mkUser(t, "carol", "user")
	ctx := context.Background()

	homeA := env.mkNode(t, a.ID, "/home/alice", "alice", true, nil)
	subA := env.mkNode(t, a.ID, "/home/alice/sub", "sub", true, homeA)
	homeC := env.mkNode(t, c.ID, "/home/carol", "carol", true, nil)
	dirC := env.mkNode(t, c.ID, "/home/carol/dir", "dir", true, homeC)
	deniedC := env.mkNode(t, c.ID, "/home/carol/denied", "denied", true, homeC)
	homeE := env.mkNode(t, c.ID, "/home/edgar", "edgar", true, nil)
	deepE := env.mkNode(t, c.ID, "/home/edgar/deep", "deep", true, homeE)
	homeD := env.mkNode(t, c.ID, "/home/dave", "dave", true, nil)
	writeOnly := env.mkNode(t, c.ID, "/home/dave/x", "x", true, homeD)
	selfDir := env.mkNode(t, b.ID, "/home/bob", "bob", true, nil)

	setUser := func(nodeID, userID int64, perm int) {
		t.Helper()
		if err := env.aclRepo.SetUserACL(ctx, &models.ACLUser{NodeID: nodeID, UserID: userID, Perm: int16(perm)}); err != nil {
			t.Fatalf("grant: %v", err)
		}
	}
	setUser(homeA.ID, b.ID, PermRead)
	setUser(subA.ID, b.ID, PermRead|PermWrite) // 应被祖先折叠
	setUser(dirC.ID, b.ID, PermRead)
	setUser(deniedC.ID, b.ID, 0) // 显式无权限:不展示
	setUser(deepE.ID, b.ID, PermRead)
	setUser(writeOnly.ID, b.ID, PermWrite) // 无读:不可浏览,不展示
	setUser(selfDir.ID, b.ID, PermRead)    // 自己属主:不属于"共享给我"

	res, err := env.svc.ListGrantedRoots(ctx, &UserContext{UserID: b.ID, Role: "user"})
	if err != nil {
		t.Fatalf("ListGrantedRoots: %v", err)
	}
	wantPaths := []string{"/home/alice", "/home/carol/dir", "/home/edgar/deep"}
	if len(res.Items) != len(wantPaths) {
		t.Fatalf("条目数: got %d want %d (%+v)", len(res.Items), len(wantPaths), res.Items)
	}
	for i, want := range wantPaths {
		if res.Items[i].Path != want {
			t.Fatalf("第 %d 条路径: got %s want %s", i, res.Items[i].Path, want)
		}
	}
	if res.Items[0].Perm != PermRead || res.Items[0].OwnerName != "alice" || !res.Items[0].IsDir {
		t.Fatalf("首条元数据异常: %+v", res.Items[0])
	}
	if res.Truncated {
		t.Fatal("不应截断")
	}

	// 无任何授予的用户:空列表而非错误
	empty, err := env.svc.ListGrantedRoots(ctx, &UserContext{UserID: c.ID, Role: "user"})
	if err != nil || len(empty.Items) != 0 {
		t.Fatalf("无授予用户应空列表: items=%d err=%v", len(empty.Items), err)
	}

	// 未登录
	_, err = env.svc.ListGrantedRoots(ctx, nil)
	assertAPICode(t, err, response.ErrCodeUnauthorized)
}
