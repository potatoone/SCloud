// Package service 的认证授权服务。
//
// 本文件是认证域的核心:AuthService 结构与其构造函数(所有依赖的唯一装配点)、
// 跨文件共用的契约(Claims、认证方式常量),以及通用助手(密码哈希 / 校验、
// 用户名校验、随机串生成、安全日志入口)。
//
// 其余实现按域拆分到同包的其他文件:
//   - auth_login.go           登录 / 注册 / 建号 / 退出 / 获取当前用户
//   - auth_session.go         refresh 会话与轮转(防重放、防并发旧 refresh)
//   - auth_token.go           access token 签发 / 解析 / 吊销
//   - auth_password.go        自助改密
//   - auth_password_reset.go  忘记密码 / 重置密码
//   - auth_app_password.go    WebDAV 应用密码
//   - auth_pin.go             锁屏 PIN
//   - auth_oauth.go           OAuth2 / OIDC 登录与 Provider 适配器
//
// 设计原则(沿用拆分前):
//   - repository.go 接口冻结,本包只依赖接口不修改接口。
//   - 跨模块调用只走接口。
//   - OAuth 默认不启用,需配置 provider。
//
// 拆分记录:原 auth_service.go 2,802 行 / 90 个函数(K30),搬迁过程只改文件归属,
// 未改动任何逻辑;拆分结果经「逐行内容比对 + gofmt / build / vet / test」四重校验。

package service

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"fmt"
	"github.com/golang-jwt/jwt/v5"
	"golang.org/x/crypto/bcrypt"
	"net/http"
	"regexp"
	"scloud/internal/cache"
	"scloud/internal/config"
	"scloud/internal/pkg/hotsetting"
	"scloud/internal/repository"
	"strings"
	"time"
	"unicode"
)

// Claims JWT access token 的声明结构。
//
// JSON 结构: { "sub": "user_id", "role": "admin|user", "exp": ..., "iat": ..., "jti": ..., "amr": ..., "ro": ... }
//
// Amr(Authentication Method Reference)记录本次会话的认证方式:
//   - authMethodPassword: 账户密码登录(Web / 移动端正常会话),具备完整权限;
//   - authMethodAppPassword: 应用密码登录(WebDAV 及受限 API),受 scope 约束。
//
// 为什么要把认证方式写进 token:应用密码是"可独立撤销、可限域"的长期凭证,
// 若 token 不携带来源标记,中间件就无法区分"管理员本人登录"与"管理员签发的
// 某个应用密码",也就无法对后者施加最小权限(见 middleware.RequireRealUser 与
// middleware.EnforceAppPasswordScope)。
type Claims struct {
	UserID int64  `json:"sub"`
	Role   string `json:"role"`
	Jti    string `json:"jti"`
	// Amr 认证方式(authMethodPassword / authMethodAppPassword)。空值按账户密码处理。
	Amr string `json:"amr,omitempty"`
	// ReadOnly 只读应用密码会话:REST 侧非安全方法被拦截,与 WebDAV 侧口径一致。
	ReadOnly bool `json:"ro,omitempty"`
	// AppPasswordID 应用密码会话关联的凭证 ID。每请求按此 ID 回查当前限域信息
	// (path_prefix / expires_at / 是否已被撤销),不把限域快照固化进 token。
	AppPasswordID int64 `json:"apid,omitempty"`
	jwt.RegisteredClaims
}

// 认证方式标记(Claims.Amr 取值)。
//
// 导出:中间件需要按同一常量判断会话来源(见 middleware.IsAppPasswordSession)。
const (
	// AuthMethodPassword 账户密码登录。
	AuthMethodPassword = "pwd"
	// AuthMethodAppPassword 应用密码登录(受限会话)。
	AuthMethodAppPassword = "apppw"
)

// sessionData 存储在 Redis 中的会话数据。
type sessionData struct {
	UserID int64  `json:"user_id"`
	IP     string `json:"ip"`
	UA     string `json:"ua"`
}

// AuthService 认证授权服务,聚合全部认证相关操作。
type AuthService struct {
	cfg           *config.Config
	userRepo      repository.UserRepository
	groupRepo     repository.GroupRepository
	sessionRepo   repository.SessionRepository
	appPassRepo   repository.AppPasswordRepository
	extIDRepo     repository.ExternalIdentityRepository
	secLogRepo    repository.SecurityLogRepository
	redis         *cache.Redis
	oauthAdapters map[string]OAuthAdapter
	httpClient    *http.Client
	userSvc       *UserService
	// settings 热更设置的读取器(可为 nil)。
	//
	// 非空时注册门禁以 sc_settings KV 为准、config 作为兜底默认值 ——
	// 这样管理后台"允许注册"开关才真正生效。此前该开关只被写入 KV 而无任何
	// 消费者(known-issues K8),运营者拨动后毫无效果。
	settings hotsetting.Reader
	// officeRevoker 协作会话撤销回调(装配期注入,可为 nil)。
	// 账号禁用/改密/踢下线时通知 office 关闭该用户已建连的协作会话;
	// 否则协作票据在剩余 TTL 内仍然可写(B3)。
	officeRevoker func(context.Context, int64)
}

// SetOfficeRevoker 注入协作会话撤销回调(装配期调用)。
func (s *AuthService) SetOfficeRevoker(fn func(context.Context, int64)) {
	s.officeRevoker = fn
}

// NewAuthService 创建认证服务实例。
//
// 参数:
//   - cfg: 全局配置(使用 Auth 与 OAuth 部分)
//   - userRepo / groupRepo / sessionRepo / appPassRepo / extIDRepo: 数据访问层
//   - redis: Redis 客户端(用于会话缓存与 OAuth state)
func NewAuthService(
	cfg *config.Config,
	userRepo repository.UserRepository,
	groupRepo repository.GroupRepository,
	sessionRepo repository.SessionRepository,
	appPassRepo repository.AppPasswordRepository,
	extIDRepo repository.ExternalIdentityRepository,
	secLogRepo repository.SecurityLogRepository,
	redis *cache.Redis,
	userSvc *UserService,
) *AuthService {
	svc := &AuthService{
		cfg:           cfg,
		userRepo:      userRepo,
		groupRepo:     groupRepo,
		sessionRepo:   sessionRepo,
		appPassRepo:   appPassRepo,
		extIDRepo:     extIDRepo,
		secLogRepo:    secLogRepo,
		redis:         redis,
		oauthAdapters: make(map[string]OAuthAdapter),
		userSvc:       userSvc,
		httpClient: &http.Client{
			Timeout: 30 * time.Second,
		},
	}
	svc.initOAuthAdapters()
	return svc
}

// hashPassword 使用 bcrypt 哈希密码。
func hashPassword(password string) (string, error) {
	hash, err := bcrypt.GenerateFromPassword([]byte(password), bcrypt.DefaultCost)
	if err != nil {
		return "", fmt.Errorf("auth: bcrypt hash failed: %w", err)
	}
	return string(hash), nil
}

// comparePassword 校验明文密码与 bcrypt 哈希是否匹配。
func comparePassword(hash, password string) error {
	return bcrypt.CompareHashAndPassword([]byte(hash), []byte(password))
}

// validatePasswordStrength 校验密码强度:至少 8 位,包含大写、小写、数字。
func validatePasswordStrength(password string) bool {
	if len(password) < 8 {
		return false
	}
	var hasUpper, hasLower, hasDigit bool
	for _, c := range password {
		switch {
		case unicode.IsUpper(c):
			hasUpper = true
		case unicode.IsLower(c):
			hasLower = true
		case unicode.IsDigit(c):
			hasDigit = true
		}
	}
	return hasUpper && hasLower && hasDigit
}

// ValidatePasswordStrength 导出包装:供 CLI(`scloud create-admin`)与注册接口
// 复用同一密码强度策略(至少 8 位,包含大写、小写、数字)。
func ValidatePasswordStrength(password string) bool {
	return validatePasswordStrength(password)
}

// ============================================================================
// 用户名白名单(注册 / OAuth 建号统一校验)
// ============================================================================

// usernameRegex 用户名白名单:字母、数字、下划线、连字符,长度 3-64。
var usernameRegex = regexp.MustCompile(`^[A-Za-z0-9_-]{3,64}$`)

// reservedUsernames 保留用户名(用于个人空间路径等,大小写不敏感)。
var reservedUsernames = map[string]struct{}{
	"home":   {},
	"shared": {},
	"trash":  {},
	"admin":  {},
}

// validateUsername 校验用户名是否符合白名单且非保留名。
func validateUsername(username string) bool {
	if !usernameRegex.MatchString(username) {
		return false
	}
	if _, reserved := reservedUsernames[strings.ToLower(username)]; reserved {
		return false
	}
	return true
}

// ============================================================================
// Refresh Token / 会话管理
// ============================================================================

// generateRandomToken 生成密码学安全的随机 token(base64url 编码)。
func generateRandomToken(byteLen int) (string, error) {
	b := make([]byte, byteLen)
	if _, err := rand.Read(b); err != nil {
		return "", fmt.Errorf("auth: generate random token failed: %w", err)
	}
	return base64.URLEncoding.EncodeToString(b), nil
}

// LogSecurityEvent 对外暴露的安全日志入口,供 handler 记录
// 认证失败等安全事件(PIN 错误、重放检测等)。
func (s *AuthService) LogSecurityEvent(ctx context.Context, userID int64, username, action, resource, ip, ua, status, detail string) {
	s.recordLog(ctx, userID, username, action, resource, ip, ua, status, detail)
}
