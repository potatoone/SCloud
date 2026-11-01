package webdav

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"scloud/internal/config"
	"scloud/internal/models"
	"scloud/internal/service"
)

// ============================================================================
// Mock 实现 — AppPasswordVerifier / AccessTokenVerifier / UserLookup
// ============================================================================

type mockAppPassVerifier struct {
	user *service.UserContext
	err  error
}

func (m *mockAppPassVerifier) VerifyAppPassword(ctx context.Context, username, password string) (*service.UserContext, error) {
	if m.err != nil {
		return nil, m.err
	}
	return m.user, nil
}

type mockTokenVerifier struct {
	claims *service.Claims
	err    error
}

func (m *mockTokenVerifier) VerifyAccessToken(ctx context.Context, token string) (*service.Claims, error) {
	if m.err != nil {
		return nil, m.err
	}
	return m.claims, nil
}

type mockUserLookup struct {
	user *models.User
	err  error
}

func (m *mockUserLookup) FindByID(ctx context.Context, id int64) (*models.User, error) {
	if m.err != nil {
		return nil, m.err
	}
	return m.user, nil
}

// ============================================================================
// extractPathUsername 测试
// ============================================================================

func TestExtractPathUsername(t *testing.T) {
	tests := []struct {
		urlPath string
		prefix  string
		want    string
	}{
		{"/dav/user/docs/file.txt", "/dav", "user"},
		{"/dav/user", "/dav", "user"},
		{"/dav/user/", "/dav", "user"},
		{"/dav/", "/dav", ""},
		{"/dav", "/dav", ""},
		// 段边界严格解析:前缀后未紧跟 "/" 时不得误剥(旧实现会得到 "admin")。
		{"/davadmin/user", "/dav", ""},
		{"/davx", "/dav", ""},
		// 完全其他前缀。
		{"/other/user", "/dav", ""},
		{"", "/dav", ""},
	}
	for _, tt := range tests {
		got := extractPathUsername(tt.urlPath, tt.prefix)
		if got != tt.want {
			t.Errorf("extractPathUsername(%q, %q): got %q, want %q", tt.urlPath, tt.prefix, got, tt.want)
		}
	}
}

// ============================================================================
// Authenticator 测试 (DAV-009, DAV-010)
// ============================================================================

// DAV-009: 未认证请求返回 401
func TestWebDAV_Auth_Required(t *testing.T) {
	auth := NewAuthenticator(
		&mockAppPassVerifier{err: errors.New("fail")},
		&mockTokenVerifier{err: errors.New("fail")},
		&mockUserLookup{},
	)
	mw := NewMiddleware(auth)

	req := httptest.NewRequest("GET", "/dav/user/", nil)
	w := httptest.NewRecorder()
	mw.Auth(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Fatal("should not reach next handler")
	})).ServeHTTP(w, req)

	if w.Code != http.StatusUnauthorized {
		t.Errorf("status: got %d, want 401", w.Code)
	}
	if w.Header().Get("WWW-Authenticate") == "" {
		t.Error("WWW-Authenticate header should be set")
	}
}

// DAV-010: 应用密码认证成功
func TestWebDAV_Auth_AppPassword(t *testing.T) {
	auth := NewAuthenticator(
		&mockAppPassVerifier{user: &service.UserContext{UserID: 1, Role: "user"}},
		&mockTokenVerifier{},
		&mockUserLookup{},
	)
	mw := NewMiddleware(auth)

	req := httptest.NewRequest("GET", "/dav/testuser/", nil)
	req.SetBasicAuth("testuser", "app-password-123")
	w := httptest.NewRecorder()

	called := false
	mw.Auth(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		called = true
		userCtx := UserFromContext(r.Context())
		if userCtx == nil {
			t.Fatal("UserContext should not be nil")
		}
		if userCtx.UserID != 1 {
			t.Errorf("UserID: got %d, want 1", userCtx.UserID)
		}
		if userCtx.Role != "user" {
			t.Errorf("Role: got %s, want user", userCtx.Role)
		}
		username := UsernameFromContext(r.Context())
		if username != "testuser" {
			t.Errorf("Username: got %s, want testuser", username)
		}
	})).ServeHTTP(w, req)

	if !called {
		t.Fatal("next handler should be called")
	}
}

// Bearer Token 认证成功
func TestWebDAV_Auth_BearerToken(t *testing.T) {
	user := &models.User{ID: 42, Username: "jwtuser", Role: "admin", Status: 1}
	auth := NewAuthenticator(
		&mockAppPassVerifier{},
		&mockTokenVerifier{claims: &service.Claims{UserID: 42, Role: "admin"}},
		&mockUserLookup{user: user},
	)
	mw := NewMiddleware(auth)

	req := httptest.NewRequest("GET", "/dav/jwtuser/", nil)
	req.Header.Set("Authorization", "Bearer some-jwt-token")
	w := httptest.NewRecorder()

	called := false
	mw.Auth(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		called = true
		userCtx := UserFromContext(r.Context())
		if userCtx == nil || userCtx.UserID != 42 {
			t.Fatalf("UserContext UserID: got %v, want 42", userCtx)
		}
	})).ServeHTTP(w, req)

	if !called {
		t.Fatal("next handler should be called for valid bearer token")
	}
}

// Bearer Token 用户被禁用
func TestWebDAV_Auth_DisabledUser(t *testing.T) {
	user := &models.User{ID: 5, Username: "disabled", Role: "user", Status: 0}
	auth := NewAuthenticator(
		&mockAppPassVerifier{},
		&mockTokenVerifier{claims: &service.Claims{UserID: 5, Role: "user"}},
		&mockUserLookup{user: user},
	)
	mw := NewMiddleware(auth)

	req := httptest.NewRequest("GET", "/dav/disabled/", nil)
	req.Header.Set("Authorization", "Bearer token")
	w := httptest.NewRecorder()

	mw.Auth(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Fatal("should not reach next handler for disabled user")
	})).ServeHTTP(w, req)

	if w.Code != http.StatusUnauthorized {
		t.Errorf("status: got %d, want 401", w.Code)
	}
}

// ============================================================================
// Handler 路径隔离测试
// ============================================================================

// 普通用户访问他人根目录返回 403
func TestWebDAV_Forbidden_OtherUserRoot(t *testing.T) {
	auth := NewAuthenticator(
		&mockAppPassVerifier{user: &service.UserContext{UserID: 1, Role: "user"}},
		&mockTokenVerifier{},
		&mockUserLookup{},
	)

	// 创建一个最简 handler，只测试路径隔离逻辑
	handler := &Handler{
		middleware: NewMiddleware(auth),
		fs:         nil,
		ls:         NewNoopLockSystem(),
		cfg:        config_WebDAV(),
	}

	req := httptest.NewRequest("GET", "/dav/bob/", nil)
	req.SetBasicAuth("alice", "app-pass")
	w := httptest.NewRecorder()

	handler.ServeHTTP(w, req)

	// alice 访问 bob 的目录，应该返回 403
	if w.Code != http.StatusForbidden {
		t.Errorf("status: got %d, want 403", w.Code)
	}
}

// admin 可访问任意用户根目录 — 验证路径用户名提取和 admin 角色判断
func TestWebDAV_Admin_AccessAnyUser(t *testing.T) {
	auth := NewAuthenticator(
		&mockAppPassVerifier{user: &service.UserContext{UserID: 1, Role: "admin"}},
		&mockTokenVerifier{},
		&mockUserLookup{},
	)
	mw := NewMiddleware(auth)

	req := httptest.NewRequest("GET", "/dav/bob/", nil)
	req.SetBasicAuth("admin", "app-pass")
	w := httptest.NewRecorder()

	mw.Auth(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// 认证通过后，验证路径提取
		userCtx := UserFromContext(r.Context())
		if userCtx == nil || userCtx.Role != "admin" {
			t.Fatalf("admin user context should be correct: %v", userCtx)
		}
		// 验证 admin 可以访问任意用户路径（extractPathUsername 正确提取）
		pathUser := extractPathUsername(r.URL.Path, "/dav")
		if pathUser != "bob" {
			t.Errorf("pathUsername: got %s, want bob", pathUser)
		}
		// admin 角色应绕过路径隔离检查
	})).ServeHTTP(w, req)

	if w.Code != http.StatusOK {
		t.Errorf("auth middleware should pass: got %d, want 200", w.Code)
	}
}

// config_WebDAV 返回测试用 WebDAV 配置
func config_WebDAV() config.WebDAVConfig {
	return config.WebDAVConfig{
		Prefix:     "/dav",
		EnableLock: false,
	}
}

// ============================================================================
// statusRecorder 可选接口透传
// ============================================================================

// flushRW 同时实现 http.ResponseWriter 与 http.Flusher,用于验证 Flush 透传。
type flushRW struct {
	*httptest.ResponseRecorder
	flushed bool
}

func (f *flushRW) Flush() { f.flushed = true }

func TestStatusRecorder_Flush(t *testing.T) {
	fw := &flushRW{ResponseRecorder: httptest.NewRecorder()}
	rec := &statusRecorder{ResponseWriter: fw, status: http.StatusOK}

	// statusRecorder 必须实现 http.Flusher。
	f, ok := http.ResponseWriter(rec).(http.Flusher)
	if !ok {
		t.Fatal("statusRecorder must implement http.Flusher")
	}
	f.Flush()
	if !fw.flushed {
		t.Error("Flush was not forwarded to the underlying writer")
	}
}

func TestStatusRecorder_Hijack_Unsupported(t *testing.T) {
	rec := &statusRecorder{ResponseWriter: httptest.NewRecorder(), status: http.StatusOK}

	h, ok := http.ResponseWriter(rec).(http.Hijacker)
	if !ok {
		t.Fatal("statusRecorder must implement http.Hijacker")
	}
	// httptest.ResponseRecorder 不支持 Hijack,应返回 http.ErrNotSupported。
	if _, _, err := h.Hijack(); !errors.Is(err, http.ErrNotSupported) {
		t.Errorf("Hijack error = %v, want http.ErrNotSupported", err)
	}
}

func TestStatusRecorder_ReadFrom(t *testing.T) {
	underlying := httptest.NewRecorder()
	rec := &statusRecorder{ResponseWriter: underlying, status: http.StatusOK}

	n, err := rec.ReadFrom(strings.NewReader("hello"))
	if err != nil {
		t.Fatalf("ReadFrom error: %v", err)
	}
	if n != 5 {
		t.Errorf("ReadFrom n = %d, want 5", n)
	}
	if got := underlying.Body.String(); got != "hello" {
		t.Errorf("body = %q, want hello", got)
	}
}

func TestStatusRecorder_Unwrap(t *testing.T) {
	underlying := httptest.NewRecorder()
	rec := &statusRecorder{ResponseWriter: underlying, status: http.StatusOK}
	if rec.Unwrap() != underlying {
		t.Error("Unwrap should return the underlying ResponseWriter")
	}
}
