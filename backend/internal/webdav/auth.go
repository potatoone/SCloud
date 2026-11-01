// Package webdav 实现 WebDAV 协议适配层。
//
// auth.go 实现 WebDAV 认证:
//   - HTTP Basic Auth:username = 登录名,password = 应用专用密码(非登录密码)。
//   - Bearer Token:JWT access token(自动化场景)。
//   - 认证失败返回 401 + WWW-Authenticate: Basic realm="SCloud WebDAV"。
//
// 跨模块调用只走接口,不直接依赖 service/auth_service.go 的实现。
package webdav

import (
	"context"
	"errors"
	"net/http"
	"strings"

	"scloud/internal/models"
	"scloud/internal/service"
)

// ============================================================================
// 依赖接口(由外部注入,跨模块只走接口)
// ============================================================================

// AppPasswordVerifier 校验 WebDAV 应用密码。
// 实现由 service.AuthService 提供。返回带只读标记的 UserContext(ReadOnly 由应用密码设定)。
type AppPasswordVerifier interface {
	VerifyAppPassword(ctx context.Context, username, password string) (*service.UserContext, error)
}

// AppPasswordScopeResolver 按 ID 回查应用密码当前的限域信息。
// 实现由 service.AuthService 提供;用于 Bearer 分支还原应用密码会话的限域。
type AppPasswordScopeResolver interface {
	ResolveAppPasswordScope(ctx context.Context, apID, userID int64) (string, bool)
}

// AccessTokenVerifier 校验 JWT access token。
// 实现由 service.AuthService 提供。
type AccessTokenVerifier interface {
	VerifyAccessToken(ctx context.Context, token string) (*service.Claims, error)
}

// UserLookup 按 ID 查询用户信息(Bearer Token 场景需要查用户名)。
// 实现由 repository.UserRepository 提供。
type UserLookup interface {
	FindByID(ctx context.Context, id int64) (*models.User, error)
}

// ============================================================================
// Authenticator — WebDAV 认证器
// ============================================================================

// AuthRealm WWW-Authenticate 响应头中的 realm 值。
const AuthRealm = `Basic realm="SCloud WebDAV"`

// ErrAuthFailed 认证失败。
var ErrAuthFailed = errors.New("webdav: authentication failed")

// Authenticator 处理 WebDAV 请求的认证(Basic Auth + Bearer Token)。
type Authenticator struct {
	appPass    AppPasswordVerifier
	token      AccessTokenVerifier
	userLookup UserLookup
	// scope 按凭证 ID 回查应用密码限域(Bearer 分支用)。
	// service.AuthService 同时实现 AppPasswordVerifier 与 AppPasswordScopeResolver;
	// 测试中的 mock 通常不实现后者,此时对 apppw Bearer 会话 fail-closed。
	scope AppPasswordScopeResolver
}

// NewAuthenticator 创建 WebDAV 认证器实例。
func NewAuthenticator(appPass AppPasswordVerifier, token AccessTokenVerifier, userLookup UserLookup) *Authenticator {
	a := &Authenticator{
		appPass:    appPass,
		token:      token,
		userLookup: userLookup,
	}
	if r, ok := appPass.(AppPasswordScopeResolver); ok {
		a.scope = r
	}
	return a
}

// Authenticate 从 HTTP 请求中提取凭据并认证。
// 优先尝试 Basic Auth(应用密码),其次尝试 Bearer Token(JWT)。
// 认证成功返回 UserContext 和用户名;失败返回 ErrAuthFailed。
func (a *Authenticator) Authenticate(r *http.Request) (*service.UserContext, string, error) {
	ctx := r.Context()

	// 1. 尝试 Basic Auth(应用密码)
	if username, password, ok := r.BasicAuth(); ok {
		uc, err := a.appPass.VerifyAppPassword(ctx, username, password)
		if err != nil {
			return nil, "", ErrAuthFailed
		}
		// uc 已携带 ReadOnly(应用密码设定)、UserID、Role。
		return uc, username, nil
	}

	// 2. 尝试 Bearer Token(JWT)
	authHeader := r.Header.Get("Authorization")
	if strings.HasPrefix(strings.ToLower(authHeader), "bearer ") {
		token := strings.TrimSpace(authHeader[7:])
		claims, err := a.token.VerifyAccessToken(ctx, token)
		if err != nil {
			return nil, "", ErrAuthFailed
		}
		// Bearer Token 只含 UserID,需查询用户名与账户状态(N2: 冻结账号不可用 WebDAV)。
		user, err := a.userLookup.FindByID(ctx, claims.UserID)
		if err != nil || user == nil {
			return nil, "", ErrAuthFailed
		}
		if user.Status != 1 || user.FrozenAt != nil {
			return nil, "", ErrAuthFailed
		}
		uc := &service.UserContext{
			UserID: user.ID,
			Role:   user.Role,
		}
		// Bearer token 也可能来自应用密码登录:必须按 apid 回查当前限域,
		// 否则 Basic 受限、Bearer 不限域,等于留下一条绕过通道。
		if claims.Amr == service.AuthMethodAppPassword {
			if a.scope == nil {
				return nil, "", ErrAuthFailed
			}
			prefix, ok := a.scope.ResolveAppPasswordScope(ctx, claims.AppPasswordID, claims.UserID)
			if !ok {
				return nil, "", ErrAuthFailed
			}
			uc.PathPrefix = prefix
			uc.AppPasswordID = claims.AppPasswordID
			uc.ReadOnly = claims.ReadOnly
		}
		return uc, user.Username, nil
	}

	return nil, "", ErrAuthFailed
}
