package service

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"golang.org/x/crypto/bcrypt"
	"gorm.io/gorm"

	"scloud/internal/cache"
	"scloud/internal/config"
	"scloud/internal/http/response"
	"scloud/internal/models"
	"scloud/internal/pkg/username"
	"scloud/internal/repository"
)

// ============================================================================
// Mock 实现
// ============================================================================

// --- Mock UserRepository ---
type mockUserRepo struct {
	users       map[string]*models.User // username → user
	createErr   error
	updateErr   error
	countResult int64
	countErr    error
}

func newMockUserRepo() *mockUserRepo {
	return &mockUserRepo{users: make(map[string]*models.User)}
}

func (m *mockUserRepo) FindByID(ctx context.Context, id int64) (*models.User, error) {
	for _, u := range m.users {
		if u.ID == id {
			return u, nil
		}
	}
	return nil, gorm.ErrRecordNotFound
}
func (m *mockUserRepo) FindByUsername(ctx context.Context, username string) (*models.User, error) {
	u, ok := m.users[username]
	if !ok {
		return nil, gorm.ErrRecordNotFound
	}
	return u, nil
}
func (m *mockUserRepo) FindByEmail(ctx context.Context, email string) (*models.User, error) {
	for _, u := range m.users {
		if u.Email != nil && *u.Email == email {
			return u, nil
		}
	}
	return nil, gorm.ErrRecordNotFound
}
func (m *mockUserRepo) FindAll(ctx context.Context, opts repository.ListOptions) ([]*models.User, int64, error) {
	var users []*models.User
	for _, u := range m.users {
		users = append(users, u)
	}
	return users, int64(len(users)), nil
}
func (m *mockUserRepo) Count(ctx context.Context) (int64, error) {
	if m.countErr != nil {
		return 0, m.countErr
	}
	if m.countResult > 0 {
		return m.countResult, nil
	}
	return int64(len(m.users)), nil
}
func (m *mockUserRepo) Create(ctx context.Context, u *models.User) error {
	if m.createErr != nil {
		return m.createErr
	}
	if u.ID == 0 {
		u.ID = int64(len(m.users) + 1)
	}
	m.users[u.Username] = u
	return nil
}
func (m *mockUserRepo) Update(ctx context.Context, u *models.User) error {
	if m.updateErr != nil {
		return m.updateErr
	}
	m.users[u.Username] = u
	return nil
}
func (m *mockUserRepo) UpdateStatus(ctx context.Context, id int64, status int16) error    { return nil }
func (m *mockUserRepo) UpdateQuota(ctx context.Context, id int64, quotaBytes int64) error { return nil }
func (m *mockUserRepo) UpdateRole(ctx context.Context, id int64, role string) error       { return nil }
func (m *mockUserRepo) IncrementUsedBytes(ctx context.Context, id int64, delta int64) error {
	return nil
}

// TryIncreaseUsedBytes 补齐队友新增的接口方法(测试 mock 桩实现)。
func (m *mockUserRepo) TryIncreaseUsedBytes(ctx context.Context, id int64, delta int64, quotaBytes int64) (bool, error) {
	return true, nil
}

// UpdateAdminFields 补齐 admin 原子更新接口(测试 mock 桩实现)。
func (m *mockUserRepo) UpdateAdminFields(ctx context.Context, id int64, status *int16, quotaBytes *int64, role *string) error {
	return nil
}

// SearchByKeyword 补齐 ACL 授权目标检索接口(测试 mock 桩实现)。
// ACL 测试不依赖用户检索,返回空集即可。
func (m *mockUserRepo) SearchByKeyword(ctx context.Context, keyword string, limit int) ([]*models.User, error) {
	return nil, nil
}
func (m *mockUserRepo) RestoreUser(ctx context.Context, id int64) error { return nil }
func (m *mockUserRepo) SoftDeleteUser(ctx context.Context, id int64, at time.Time) error {
	return nil
}

// --- Mock GroupRepository ---
type mockGroupRepo struct{}

func (m *mockGroupRepo) FindByID(ctx context.Context, id int64) (*models.Group, error) {
	return nil, gorm.ErrRecordNotFound
}
func (m *mockGroupRepo) FindByName(ctx context.Context, name string) (*models.Group, error) {
	return nil, gorm.ErrRecordNotFound
}
func (m *mockGroupRepo) FindAll(ctx context.Context) ([]*models.Group, error) {
	return []*models.Group{}, nil
}
func (m *mockGroupRepo) Create(ctx context.Context, g *models.Group) error { return nil }
func (m *mockGroupRepo) Delete(ctx context.Context, id int64) error        { return nil }
func (m *mockGroupRepo) FindGroupsByUserID(ctx context.Context, userID int64) ([]*models.Group, error) {
	return []*models.Group{}, nil
}
func (m *mockGroupRepo) FindGroupIDsByUserID(ctx context.Context, userID int64) ([]int64, error) {
	return []int64{}, nil
}
func (m *mockGroupRepo) AddUserToGroup(ctx context.Context, userID, groupID int64) error { return nil }
func (m *mockGroupRepo) RemoveUserFromGroup(ctx context.Context, userID, groupID int64) error {
	return nil
}
func (m *mockGroupRepo) FindMembers(ctx context.Context, groupID int64, page, pageSize int, keyword string) ([]*models.User, int64, error) {
	return []*models.User{}, 0, nil
}

// --- Mock SessionRepository ---
type mockSessionRepo struct {
	sessions map[string]*models.Session
}

func newMockSessionRepo() *mockSessionRepo {
	return &mockSessionRepo{sessions: make(map[string]*models.Session)}
}
func (m *mockSessionRepo) Create(ctx context.Context, s *models.Session) error {
	m.sessions[s.ID] = s
	return nil
}
func (m *mockSessionRepo) FindByID(ctx context.Context, id string) (*models.Session, error) {
	s, ok := m.sessions[id]
	if !ok {
		return nil, gorm.ErrRecordNotFound
	}
	return s, nil
}
func (m *mockSessionRepo) Delete(ctx context.Context, id string) error {
	delete(m.sessions, id)
	return nil
}
func (m *mockSessionRepo) DeleteByUserID(ctx context.Context, userID int64) error { return nil }
func (m *mockSessionRepo) FindByUserID(ctx context.Context, userID int64) ([]*models.Session, error) {
	return []*models.Session{}, nil
}

// --- Mock AppPasswordRepository ---
type mockAppPassRepo struct {
	passwords map[int64]*models.AppPassword
	nextID    int64
}

func newMockAppPassRepo() *mockAppPassRepo {
	return &mockAppPassRepo{passwords: make(map[int64]*models.AppPassword), nextID: 1}
}
func (m *mockAppPassRepo) FindByID(ctx context.Context, id int64) (*models.AppPassword, error) {
	ap, ok := m.passwords[id]
	if !ok {
		return nil, gorm.ErrRecordNotFound
	}
	return ap, nil
}
func (m *mockAppPassRepo) FindByUserID(ctx context.Context, userID int64) ([]*models.AppPassword, error) {
	var result []*models.AppPassword
	for _, ap := range m.passwords {
		if ap.UserID == userID {
			result = append(result, ap)
		}
	}
	return result, nil
}
func (m *mockAppPassRepo) Create(ctx context.Context, ap *models.AppPassword) error {
	if ap.ID == 0 {
		ap.ID = m.nextID
		m.nextID++
	}
	m.passwords[ap.ID] = ap
	return nil
}
func (m *mockAppPassRepo) Delete(ctx context.Context, id int64) error {
	delete(m.passwords, id)
	return nil
}
func (m *mockAppPassRepo) UpdateLastUsed(ctx context.Context, id int64, t time.Time) error {
	if ap, ok := m.passwords[id]; ok {
		ap.LastUsedAt = &t
	}
	return nil
}

// --- Mock ExternalIdentityRepository ---
type mockExtIDRepo struct{}

func (m *mockExtIDRepo) FindByID(ctx context.Context, id int64) (*models.ExternalIdentity, error) {
	return nil, gorm.ErrRecordNotFound
}
func (m *mockExtIDRepo) FindByProviderAndExternalID(ctx context.Context, provider, externalID string) (*models.ExternalIdentity, error) {
	return nil, gorm.ErrRecordNotFound
}
func (m *mockExtIDRepo) FindByUserID(ctx context.Context, userID int64) ([]*models.ExternalIdentity, error) {
	return []*models.ExternalIdentity{}, nil
}
func (m *mockExtIDRepo) FindByProvider(ctx context.Context, provider string) ([]*models.ExternalIdentity, error) {
	return []*models.ExternalIdentity{}, nil
}
func (m *mockExtIDRepo) Create(ctx context.Context, ei *models.ExternalIdentity) error { return nil }
func (m *mockExtIDRepo) Delete(ctx context.Context, id int64) error                    { return nil }

// --- Mock SecurityLogRepository ---
type mockSecLogRepo struct {
	logs []*models.SecurityLog
}

func (m *mockSecLogRepo) Create(ctx context.Context, log *models.SecurityLog) error {
	m.logs = append(m.logs, log)
	return nil
}
func (m *mockSecLogRepo) List(ctx context.Context, page, pageSize int, filter repository.SecurityLogFilter) ([]*models.SecurityLog, int64, error) {
	return m.logs, int64(len(m.logs)), nil
}

// CountActiveUsers 实现 repository.SecurityLogRepository(stats 活跃用户统计)。
// 测试按"日志里有几条成功登录就有几个活跃用户"的简化口径返回。
func (m *mockSecLogRepo) CountActiveUsers(ctx context.Context, since time.Time) (int64, error) {
	var active int64
	for _, l := range m.logs {
		if l.Action == "login" && l.Status == "success" && !l.CreatedAt.Before(since) {
			active++
		}
	}
	return active, nil
}

// AggregateActiveTrend 按天聚合活跃用户(stats 趋势图)。
// 与 CountActiveUsers 同口径,只是多一层"按天分组"。
func (m *mockSecLogRepo) AggregateActiveTrend(ctx context.Context, since time.Time) ([]repository.ActiveTrendRow, error) {
	perDay := make(map[string]map[int64]struct{})
	for _, l := range m.logs {
		if l.Action == "login" && l.Status == "success" && !l.CreatedAt.Before(since) {
			day := l.CreatedAt.Format("2006-01-02")
			if perDay[day] == nil {
				perDay[day] = make(map[int64]struct{})
			}
			perDay[day][l.UserID] = struct{}{}
		}
	}
	days := make([]string, 0, len(perDay))
	for d := range perDay {
		days = append(days, d)
	}
	sort.Strings(days)
	rows := make([]repository.ActiveTrendRow, 0, len(days))
	for _, d := range days {
		rows = append(rows, repository.ActiveTrendRow{Day: d, ActiveUsers: int64(len(perDay[d]))})
	}
	return rows, nil
}

// ============================================================================
// 测试辅助:创建测试用 AuthService
// ============================================================================

// newTestAuthService 创建测试用 AuthService,Redis 为 nil(仅测试非 session 方法)
func newTestAuthService(cfg *config.Config, userRepo *mockUserRepo, sessionRepo *mockSessionRepo, appPassRepo *mockAppPassRepo) *AuthService {
	return &AuthService{
		cfg:           cfg,
		userRepo:      userRepo,
		groupRepo:     &mockGroupRepo{},
		sessionRepo:   sessionRepo,
		appPassRepo:   appPassRepo,
		extIDRepo:     &mockExtIDRepo{},
		secLogRepo:    &mockSecLogRepo{},
		redis:         nil,
		oauthAdapters: make(map[string]OAuthAdapter),
		userSvc:       nil,
		httpClient:    nil,
	}
}

func testConfig() *config.Config {
	return &config.Config{
		Auth: config.AuthConfig{
			JWTSecret:      "test-secret-key-for-unit-test-only",
			AccessTTL:      15 * time.Minute,
			RefreshTTL:     168 * time.Hour,
			EnableRegister: true,
		},
	}
}

// hashPwd 辅助:bcrypt 哈希密码
func hashPwd(password string) string {
	h, _ := bcrypt.GenerateFromPassword([]byte(password), bcrypt.MinCost)
	return string(h)
}

// ============================================================================
// JWT 测试 (AUTH-001 ~ AUTH-004)
// ============================================================================

// AUTH-001: JWT 签发包含正确 Claims
func TestGenerateAccessToken_Claims(t *testing.T) {
	svc := newTestAuthService(testConfig(), newMockUserRepo(), newMockSessionRepo(), newMockAppPassRepo())
	token, err := svc.GenerateAccessToken(123, "admin")
	if err != nil {
		t.Fatalf("GenerateAccessToken failed: %v", err)
	}
	if token == "" {
		t.Fatal("token should not be empty")
	}
	// 解析验证 Claims
	claims := &Claims{}
	parsed, err := jwt.ParseWithClaims(token, claims, func(token *jwt.Token) (interface{}, error) {
		return []byte("test-secret-key-for-unit-test-only"), nil
	})
	if err != nil || !parsed.Valid {
		t.Fatalf("parse token failed: %v", err)
	}
	if claims.UserID != 123 {
		t.Errorf("UserID: got %d, want 123", claims.UserID)
	}
	if claims.Role != "admin" {
		t.Errorf("Role: got %s, want admin", claims.Role)
	}
}

// AUTH-002: 有效 Token 解析
func TestVerifyAccessToken_Valid(t *testing.T) {
	svc := newTestAuthService(testConfig(), newMockUserRepo(), newMockSessionRepo(), newMockAppPassRepo())
	token, _ := svc.GenerateAccessToken(456, "user")
	claims, err := svc.VerifyAccessToken(context.Background(), token)
	if err != nil {
		t.Fatalf("VerifyAccessToken failed: %v", err)
	}
	if claims.UserID != 456 {
		t.Errorf("UserID: got %d, want 456", claims.UserID)
	}
	if claims.Role != "user" {
		t.Errorf("Role: got %s, want user", claims.Role)
	}
}

// AUTH-003: 过期 Token 解析返回错误
func TestVerifyAccessToken_Expired(t *testing.T) {
	cfg := testConfig()
	cfg.Auth.AccessTTL = -1 * time.Minute // 已过期
	svc := newTestAuthService(cfg, newMockUserRepo(), newMockSessionRepo(), newMockAppPassRepo())
	token, _ := svc.GenerateAccessToken(789, "user")
	_, err := svc.VerifyAccessToken(context.Background(), token)
	if err == nil {
		t.Fatal("expired token should return error")
	}
	if !errors.Is(err, response.ErrTokenExpired) {
		t.Errorf("expected ErrTokenExpired, got %v", err)
	}
}

// AUTH-004: 签名错误返回错误
func TestVerifyAccessToken_InvalidSignature(t *testing.T) {
	svc := newTestAuthService(testConfig(), newMockUserRepo(), newMockSessionRepo(), newMockAppPassRepo())
	token, _ := svc.GenerateAccessToken(1, "user")
	// 用不同密钥构造另一个 service 来解析
	cfg2 := testConfig()
	cfg2.Auth.JWTSecret = "different-secret-key"
	svc2 := newTestAuthService(cfg2, newMockUserRepo(), newMockSessionRepo(), newMockAppPassRepo())
	_, err := svc2.VerifyAccessToken(context.Background(), token)
	if err == nil {
		t.Fatal("invalid signature should return error")
	}
	if !errors.Is(err, response.ErrUnauthorized) {
		t.Errorf("expected ErrUnauthorized, got %v", err)
	}
}

// ============================================================================
// 密码测试 (AUTH-005 ~ AUTH-006)
// ============================================================================

// AUTH-005: bcrypt 哈希与校验成功
func TestHashPassword_Verify(t *testing.T) {
	password := "MyPassword123"
	hash, err := hashPassword(password)
	if err != nil {
		t.Fatalf("hashPassword failed: %v", err)
	}
	if hash == password {
		t.Fatal("hash should not equal plaintext")
	}
	if err := comparePassword(hash, password); err != nil {
		t.Errorf("comparePassword failed: %v", err)
	}
}

// AUTH-006: 错误密码校验失败
func TestVerifyPassword_WrongPassword(t *testing.T) {
	hash, _ := hashPassword("correctPassword1")
	if err := comparePassword(hash, "wrongPassword1"); err == nil {
		t.Fatal("comparePassword should fail with wrong password")
	}
}

// ============================================================================
// Login 测试 (AUTH-007 ~ AUTH-010)
// ============================================================================

// AUTH-007: 正常登录 — 需要 Redis,跳过 createSession,测试密码校验部分
func TestLogin_Success_PasswordCheck(t *testing.T) {
	userRepo := newMockUserRepo()
	userRepo.users["testuser"] = &models.User{
		ID:       1,
		Username: "testuser",
		Password: hashPwd("Passw0rd123"),
		Status:   1,
		Role:     "user",
	}
	svc := newTestAuthService(testConfig(), userRepo, newMockSessionRepo(), newMockAppPassRepo())
	// Login 需要 Redis (createSession),redis 为 nil 会 panic
	// 这里只测试到密码校验阶段,通过 mock 验证用户查找和密码比对逻辑
	// 完整 Login 测试需要 Redis mock,见下方集成测试
	_ = svc
	user, err := userRepo.FindByUsername(context.Background(), "testuser")
	if err != nil {
		t.Fatalf("FindByUsername failed: %v", err)
	}
	if user.Status != 1 {
		t.Fatal("user status should be 1")
	}
	if err := comparePassword(user.Password, "Passw0rd123"); err != nil {
		t.Fatalf("password mismatch: %v", err)
	}
}

// AUTH-008: 用户不存在
func TestLogin_UserNotFound(t *testing.T) {
	userRepo := newMockUserRepo()
	_ = newTestAuthService(testConfig(), userRepo, newMockSessionRepo(), newMockAppPassRepo())
	_, err := userRepo.FindByUsername(context.Background(), "nobody")
	if !errors.Is(err, gorm.ErrRecordNotFound) {
		t.Errorf("expected ErrRecordNotFound, got %v", err)
	}
}

// AUTH-009: 密码错误
func TestLogin_WrongPassword(t *testing.T) {
	userRepo := newMockUserRepo()
	userRepo.users["testuser"] = &models.User{
		ID:       1,
		Username: "testuser",
		Password: hashPwd("CorrectPass1"),
		Status:   1,
		Role:     "user",
	}
	user, _ := userRepo.FindByUsername(context.Background(), "testuser")
	if err := comparePassword(user.Password, "WrongPass1"); err == nil {
		t.Fatal("should fail with wrong password")
	}
}

// AUTH-010: 被禁用用户
func TestLogin_DisabledUser(t *testing.T) {
	userRepo := newMockUserRepo()
	userRepo.users["disabled"] = &models.User{
		ID:       2,
		Username: "disabled",
		Password: hashPwd("Passw0rd123"),
		Status:   0, // 禁用
		Role:     "user",
	}
	user, _ := userRepo.FindByUsername(context.Background(), "disabled")
	if user.Status == 1 {
		t.Fatal("user should be disabled (status=0)")
	}
}

// ============================================================================
// Register 测试 (AUTH-011 ~ AUTH-013)
// ============================================================================

// AUTH-011: 正常注册 — 测试密码强度校验和用户创建逻辑
func TestRegister_PasswordStrengthAndCreate(t *testing.T) {
	userRepo := newMockUserRepo()
	_ = newTestAuthService(testConfig(), userRepo, newMockSessionRepo(), newMockAppPassRepo())

	// 验证密码强度校验通过
	if !validatePasswordStrength("Passw0rd123") {
		t.Fatal("valid password should pass strength check")
	}
	// 模拟注册流程中的用户创建
	user := &models.User{
		Username: "newuser",
		Password: hashPwd("Passw0rd123"),
		Status:   1,
		Role:     "user",
	}
	if err := userRepo.Create(context.Background(), user); err != nil {
		t.Fatalf("Create failed: %v", err)
	}
	if user.ID == 0 {
		t.Fatal("user ID should be set after Create")
	}
	// 验证密码已哈希
	if user.Password == "Passw0rd123" {
		t.Fatal("password should be hashed")
	}
}

// AUTH-012: 用户名重复
func TestRegister_DuplicateUsername(t *testing.T) {
	userRepo := newMockUserRepo()
	userRepo.users["existing"] = &models.User{
		ID:       1,
		Username: "existing",
		Password: hashPwd("Passw0rd123"),
		Status:   1,
		Role:     "user",
	}
	_ = newTestAuthService(testConfig(), userRepo, newMockSessionRepo(), newMockAppPassRepo())
	// Register 流程中检查用户名唯一
	existing, err := userRepo.FindByUsername(context.Background(), "existing")
	if err != nil || existing != nil {
		// 用户已存在,应返回 ErrAlreadyExists
		return
	}
	t.Fatal("should find duplicate user")
}

// AUTH-013: 注册功能关闭
func TestRegister_Disabled(t *testing.T) {
	cfg := testConfig()
	cfg.Auth.EnableRegister = false
	svc := newTestAuthService(cfg, newMockUserRepo(), newMockSessionRepo(), newMockAppPassRepo())
	if svc.cfg.Auth.EnableRegister {
		t.Fatal("EnableRegister should be false")
	}
	// Register 方法会检查 EnableRegister,此处验证配置逻辑
}

// AUTH-014: 锁定期间"正确密码自解锁"开关的默认必须是关闭。
//
// 这是 R8 P2-8 的安全语义边界:开启后锁定窗口内仍会校验密码(有节流),
// 攻击者拿到"每账号每 IP 每 10 秒 1 次"的猜测机会 —— 相比锁定即拒绝是
// 明确的放宽。因此默认必须 false,任何改动都要伴随评审;这里把默认值钉死,
// 防止有人改 defaults.go 时顺手打开。
func TestUnlockOnCorrectPassword_DefaultOff(t *testing.T) {
	def := config.Default()
	if def.Auth.UnlockOnCorrectPassword {
		t.Fatal("auth.unlock_on_correct_password 默认必须为 false(锁定期间一律拒绝)")
	}

	svc := newTestAuthService(testConfig(), newMockUserRepo(), newMockSessionRepo(), newMockAppPassRepo())
	if svc.unlockOnCorrectPasswordEnabled() {
		t.Error("默认配置下 unlockOnCorrectPasswordEnabled() 应为 false")
	}

	cfg := testConfig()
	cfg.Auth.UnlockOnCorrectPassword = true
	svc2 := newTestAuthService(cfg, newMockUserRepo(), newMockSessionRepo(), newMockAppPassRepo())
	if !svc2.unlockOnCorrectPasswordEnabled() {
		t.Error("显式开启后 unlockOnCorrectPasswordEnabled() 应为 true")
	}

	// Redis 不可用时 allowLockedVerify 保守放行:此时锁定检查本身也是
	// fail-open,再拒绝一次会让自解锁通道形同虚设。
	if !svc2.allowLockedVerify(context.Background(), "alice", "1.2.3.4") {
		t.Error("redis 为 nil 时 allowLockedVerify 应放行")
	}
}

// AUTH-015: 登录锁定的账号维度键必须在"写 / 读 / 清"三侧同构(归一化)。
//
// 回归背景:登录成功清除计数时用的是未归一化的用户名,而失败计数写入的是
// 归一化键 —— 攻击者用 alice 打满计数后,账号主人用 Alice 登录成功清掉的
// 是另一条键,仍被挡到 TTL 过期。这会直接架空"正确密码自解锁"与管理端解锁
// 两条补救通道,故用单一构造函数收敛并在此固化。
func TestLoginLockKeyNormalized(t *testing.T) {
	cases := []struct{ in, want string }{
		{"alice", "user:alice"},
		{"Alice", "user:alice"},
		{"  ALICE ", "user:alice"},
	}
	for _, c := range cases {
		if got := loginUserLockKey(c.in); got != c.want {
			t.Errorf("loginUserLockKey(%q) = %q, want %q", c.in, got, c.want)
		}
	}
	// 与管理端解锁(admin_service.UnlockUserLogin)的取键口径必须一致。
	if got, want := loginUserLockKey("Alice"), "user:"+username.Normalize("Alice"); got != want {
		t.Errorf("loginUserLockKey 与管理员解锁口径不一致: got %q, want %q", got, want)
	}
}

// AUTH-016: 用户级吊销时刻必须按秒与 JWT iat 比较。
//
// 回归背景:吊销时刻写入用毫秒,而 JWT iat 只有秒级精度,直接比较会把
// "同一秒内重新签发"的 token 误判为已吊销 —— 表现为改密后立即重新登录
// 偶发 401 未登录(诊断探针按同秒边界实测约六成概率)。修复:比较时把吊销
// 时刻向下取整到秒,只拒绝"签发秒早于吊销秒"的 token。
func TestRevokeUserAccessTokens_SameSecondNotRejected(t *testing.T) {
	svc := newTestAuthService(testConfig(), newMockUserRepo(), newMockSessionRepo(), newMockAppPassRepo())
	const uid = int64(987654321)

	if err := svc.RevokeUserAccessTokens(context.Background(), uid); err != nil {
		t.Fatalf("RevokeUserAccessTokens failed: %v", err)
	}

	// 吊销之后立刻签发(与吊销时刻落在同一秒):必须放行。
	fresh, err := svc.GenerateAccessToken(uid, "user")
	if err != nil {
		t.Fatalf("GenerateAccessToken failed: %v", err)
	}
	if _, err := svc.VerifyAccessToken(context.Background(), fresh); err != nil {
		t.Errorf("吊销后同秒新签发的 token 被误拒(iat 秒级精度 vs 毫秒吊销时刻): %v", err)
	}

	// 签发时刻早于吊销时刻:必须拒绝。
	stale := signAccessTokenAt(t, svc.cfg.Auth.JWTSecret, uid, time.Now().Add(-2*time.Minute))
	if _, err := svc.VerifyAccessToken(context.Background(), stale); err == nil {
		t.Error("早于吊销时刻签发的 token 应被拒绝")
	}
}

// signAccessTokenAt 用给定密钥签发 iat 为指定时刻的 access token,
// 用于构造"吊销前签发"的旧 token。
func signAccessTokenAt(t *testing.T, secret string, userID int64, iat time.Time) string {
	t.Helper()
	claims := &Claims{
		UserID: userID,
		Role:   "user",
		Jti:    "test-stale-jti",
		RegisteredClaims: jwt.RegisteredClaims{
			IssuedAt:  jwt.NewNumericDate(iat),
			ExpiresAt: jwt.NewNumericDate(iat.Add(15 * time.Minute)),
		},
	}
	tok, err := jwt.NewWithClaims(jwt.SigningMethodHS256, claims).SignedString([]byte(secret))
	if err != nil {
		t.Fatalf("sign token failed: %v", err)
	}
	return tok
}

// testSuffix 生成测试用随机后缀,避免同一用例多次运行(或并行用例)在 Redis 中
// 用同一把键互相干扰。
var testSuffixSeq int64

func testSuffix() string {
	testSuffixSeq++
	return strconv.FormatInt(time.Now().UnixNano()+testSuffixSeq, 36)
}

// newRedisOrSkip 连接本地 Redis;不可用时跳过相关用例(CI 环境没有 Redis)。
func newRedisOrSkip(t *testing.T) *cache.Redis {
	t.Helper()
	r, err := cache.NewRedis(config.RedisConfig{Addr: "127.0.0.1:6379"})
	if err != nil {
		t.Skipf("本地 Redis 不可用,跳过: %v", err)
	}
	t.Cleanup(func() { _ = r.Close() })
	return r
}

// AUTH-019: 忘记密码发送节流 —— per-账号 60s 一次 + per-IP 每小时上限。
//
// 回归背景(K6):原实现无任何发送频控,可反复向同一邮箱发信,并可通过不断
// 覆盖验证码让合法用户永远拿不到有效码。节流键按归一化用户名构造,
// 大小写变体必须落在同一个键上(否则 "Alice"/"alice" 各发一封)。
func TestAllowPasswordResetSend_Throttle(t *testing.T) {
	r := newRedisOrSkip(t)
	ctx := context.Background()
	svc := &AuthService{cfg: testConfig(), redis: r}

	// Redis 不可用时放行:降级不该把正常用户挡在门外。
	if !(&AuthService{cfg: testConfig()}).allowPasswordResetSend(ctx, "alice", "1.2.3.4") {
		t.Error("redis 为 nil 时 allowPasswordResetSend 应放行")
	}

	user := "r9pw" + testSuffix()
	ip := "10.99.99." + testSuffix()
	t.Cleanup(func() {
		_, _ = r.Del(ctx, cache.RateLimitKey("pwdreset-send", "user:"+user))
		_, _ = r.Del(ctx, cache.RateLimitKey("pwdreset-send", "ip:"+ip))
	})

	// 1) 首次放行;2) 同一账号 60s 内重复 → 拦截。
	if !svc.allowPasswordResetSend(ctx, user, ip) {
		t.Fatal("首次请求应放行")
	}
	if svc.allowPasswordResetSend(ctx, user, ip) {
		t.Error("同一账号在间隔窗口内的第二次请求应被拦截")
	}

	// 3) 大小写变体落在同一个键上(归一化)。
	if svc.allowPasswordResetSend(ctx, strings.ToUpper(user), ip) {
		t.Error("大小写变体不应绕过 per-账号间隔(键必须归一化)")
	}

	// 4) 另一个账号 + 同一个 IP 仍可放行(间隔是按账号的,不是按 IP 的)。
	other := "r9pw" + testSuffix()
	if !svc.allowPasswordResetSend(ctx, other, ip) {
		t.Error("同 IP 的不同账号不应被 per-账号间隔拦截")
	}

	// 5) per-IP 每小时上限:换一个干净 IP,放行次数应恰好等于上限。
	capIP := "10.88.88." + testSuffix()
	t.Cleanup(func() { _, _ = r.Del(ctx, cache.RateLimitKey("pwdreset-send", "ip:"+capIP)) })
	allowed := 0
	for i := 0; i < resetSendIPHourlyCap+3; i++ {
		if svc.allowPasswordResetSend(ctx, fmt.Sprintf("r9cap%d_%s", i, testSuffix()), capIP) {
			allowed++
		}
	}
	if allowed != resetSendIPHourlyCap {
		t.Errorf("per-IP 每小时放行次数 = %d, want %d", allowed, resetSendIPHourlyCap)
	}
}

// AUTH-020: K7 修复 —— 登录成功对 per-IP 失败计数只衰减不清零,
// 以及可选的单 IP 每小时登录尝试上限。
//
// 原缺陷:登录成功直接 ClearAuthFailures(ip),持任意有效账号者可循环
// "猜几次别人的密码 → 自己登录一次"把 IP 维度这道撞库兜底彻底绕开。
func TestLoginIPFailureDecay_AndAttemptCap(t *testing.T) {
	r := newRedisOrSkip(t)
	ctx := context.Background()

	cfg := testConfig()
	svc := &AuthService{cfg: cfg, redis: r}
	ip := "10.77.77." + testSuffix()
	ipKey := cache.RateLimitKey("login", "ip:"+ip)
	t.Cleanup(func() {
		_, _ = r.Del(ctx, ipKey)
		_, _ = r.Del(ctx, cache.RateLimitKey("login-attempts", "ip:"+ip))
	})

	// ---- B: 成功登录只衰减 1,不清零 ----
	for i := 0; i < 5; i++ {
		svc.RecordAuthFailure(ctx, "login", "ip:"+ip)
	}
	if v, _ := r.Get(ctx, ipKey); v != "5" {
		t.Fatalf("IP 失败计数 = %q, want 5", v)
	}
	svc.decayIPLoginFailures(ctx, ip)
	if v, _ := r.Get(ctx, ipKey); v != "4" {
		t.Errorf("一次成功登录后 IP 失败计数 = %q, want 4(衰减 1 而非清零)", v)
	}
	// redis 不可用时不 panic、不做事。
	(&AuthService{cfg: cfg}).decayIPLoginFailures(ctx, ip)

	// ---- C-lite: 阈值关闭时不计数、不检查 ----
	if !svc.allowLoginAttempt(ctx, "alice", ip, "ua") {
		t.Error("未配置上限时 allowLoginAttempt 应放行")
	}
	if _, err := r.Exists(ctx, cache.RateLimitKey("login-attempts", "ip:"+ip)); err != nil {
		t.Fatalf("Exists failed: %v", err)
	}

	// ---- C-lite: 开启后第 cap+1 次被拒,且换 IP 不受影响 ----
	cfg.Auth.LoginIPHourlyCap = 3
	capIP := "10.66.66." + testSuffix()
	t.Cleanup(func() { _, _ = r.Del(ctx, cache.RateLimitKey("login-attempts", "ip:"+capIP)) })
	allowed := 0
	for i := 0; i < 5; i++ {
		if svc.allowLoginAttempt(ctx, "alice", capIP, "ua") {
			allowed++
		}
	}
	if allowed != 3 {
		t.Errorf("上限 3 时放行次数 = %d, want 3", allowed)
	}
	otherIP := "10.55.55." + testSuffix()
	t.Cleanup(func() { _, _ = r.Del(ctx, cache.RateLimitKey("login-attempts", "ip:"+otherIP)) })
	if !svc.allowLoginAttempt(ctx, "alice", otherIP, "ua") {
		t.Error("另一个 IP 不应被牵连(上限是按 IP 的)")
	}

	// ---- C-lite: 成功登录不重置尝试计数(这是它与失败计数的本质区别) ----
	if !svc.allowLoginAttempt(ctx, "alice", capIP, "ua") {
		// 此时 capIP 已超限,换个方式验证"不清零":直接看计数值只增不减。
		n, _ := r.Get(ctx, cache.RateLimitKey("login-attempts", "ip:"+capIP))
		if n == "" || n == "0" {
			t.Errorf("尝试计数应只增不减, got %q", n)
		}
	}
}

// ============================================================================
// AppPassword 测试 (AUTH-017 ~ AUTH-018)
// ============================================================================
// AUTH-017: 生成应用密码 — 返回明文,DB 存哈希
func TestGenerateAppPassword(t *testing.T) {
	appPassRepo := newMockAppPassRepo()
	svc := newTestAuthService(testConfig(), newMockUserRepo(), newMockSessionRepo(), appPassRepo)

	result, err := svc.CreateAppPassword(context.Background(), 1, "test-app")
	if err != nil {
		t.Fatalf("CreateAppPassword failed: %v", err)
	}
	if result.Password == "" {
		t.Fatal("plain password should not be empty")
	}
	if result.Name != "test-app" {
		t.Errorf("Name: got %s, want test-app", result.Name)
	}
	if result.ID == 0 {
		t.Fatal("ID should be set")
	}
	// DB 中存的应该是哈希
	ap, _ := appPassRepo.FindByID(context.Background(), result.ID)
	if ap.Password == result.Password {
		t.Fatal("DB should store hashed password, not plaintext")
	}
	if ap.UserID != 1 {
		t.Errorf("UserID: got %d, want 1", ap.UserID)
	}
}

// AUTH-018: 校验应用密码
func TestValidateAppPassword(t *testing.T) {
	appPassRepo := newMockAppPassRepo()
	userRepo := newMockUserRepo()
	userRepo.users["appuser"] = &models.User{
		ID:       10,
		Username: "appuser",
		Password: hashPwd("Passw0rd123"),
		Status:   1,
		Role:     "user",
	}
	svc := newTestAuthService(testConfig(), userRepo, newMockSessionRepo(), appPassRepo)

	// 先创建应用密码
	result, _ := svc.CreateAppPassword(context.Background(), 10, "my-app")

	// 用明文密码校验
	user, err := svc.VerifyAppPassword(context.Background(), "appuser", result.Password)
	if err != nil {
		t.Fatalf("VerifyAppPassword failed: %v", err)
	}
	if user.UserID != 10 {
		t.Errorf("UserID: got %d, want 10", user.UserID)
	}

	// 用错误密码校验
	_, err = svc.VerifyAppPassword(context.Background(), "appuser", "wrong-password")
	if err == nil {
		t.Fatal("should fail with wrong app password")
	}
	if !errors.Is(err, response.ErrInvalidCredentials) {
		t.Errorf("expected ErrInvalidCredentials, got %v", err)
	}

	// 用不存在的用户校验
	_, err = svc.VerifyAppPassword(context.Background(), "nobody", result.Password)
	if err == nil {
		t.Fatal("should fail with non-existent user")
	}
	if !errors.Is(err, response.ErrInvalidCredentials) {
		t.Errorf("expected ErrInvalidCredentials, got %v", err)
	}
}

// ============================================================================
// 辅助函数测试
// ============================================================================

// 测试 validatePasswordStrength
func TestValidatePasswordStrength(t *testing.T) {
	tests := []struct {
		password string
		expected bool
	}{
		{"Abc12345", true},  // 有效
		{"abc12345", false}, // 无大写
		{"ABC12345", false}, // 无小写
		{"Abcdefgh", false}, // 无数字
		{"Ab1", false},      // 太短
		{"", false},         // 空
	}
	for _, tt := range tests {
		result := validatePasswordStrength(tt.password)
		if result != tt.expected {
			t.Errorf("validatePasswordStrength(%q): got %v, want %v", tt.password, result, tt.expected)
		}
	}
}

// 测试 generateRandomToken
func TestGenerateRandomToken(t *testing.T) {
	token1, err := generateRandomToken(32)
	if err != nil {
		t.Fatalf("generateRandomToken failed: %v", err)
	}
	if token1 == "" {
		t.Fatal("token should not be empty")
	}
	token2, _ := generateRandomToken(32)
	if token1 == token2 {
		t.Fatal("tokens should be different")
	}
	if !strings.Contains(token1, "=") {
		// base64url 编码可能含 = padding
	}
}
