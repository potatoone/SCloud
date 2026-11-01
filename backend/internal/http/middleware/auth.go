// Package middleware 的 JWT 认证中间件。
//
// auth.go 实现:
//   - RequireAuth:强制认证中间件,从 Authorization 头解析 JWT,注入 context。
//   - OptionalAuth:可选认证中间件,token 有效时注入 context,无效时放行。
//   - RequireAdmin:管理员角色校验(需配合 RequireAuth 使用)。
//   - GetUserID / GetRole:从 gin.Context 读取当前用户信息的辅助函数。
//
// JWT access token 放 Authorization: Bearer <token> 头。
// 中间件解析成功后将 user_id 和 role 注入 gin.Context,后续 handler 通过辅助函数读取。
package middleware

import (
	"context"
	"net/http"
	"strings"

	"github.com/gin-gonic/gin"

	"scloud/internal/http/response"
	"scloud/internal/service"
)

// ============================================================
// context 桥接 — 为 gin.WrapF 包装的 handler 提供 userID
// ============================================================

type contextKey string

const userIDKey contextKey = "userID"

// WithUserID 将 userID 注入标准 context.Context。
// 供 RequireAuth / OptionalAuth 调用，使 gin.WrapF 包装的 handler
// 也能通过 UserIDFromContext 取到 userID。
func WithUserID(ctx context.Context, userID int64) context.Context {
	return context.WithValue(ctx, userIDKey, userID)
}

// UserIDFromContext 从标准 context.Context 取出当前用户 ID。
// 供 gin.WrapF 包装的 handler 使用（如 PreviewHandler）。
func UserIDFromContext(ctx context.Context) (int64, bool) {
	v, ok := ctx.Value(userIDKey).(int64)
	return v, ok
}

// gin.Context 中存储当前用户信息的 key 常量。
const (
	contextKeyUserID    = "auth_user_id"
	contextKeyRole      = "auth_role"
	contextKeyAmr       = "auth_amr"
	contextKeyReadOnly  = "auth_read_only"
	contextKeySessionID = "auth_jti"
)

// AuthMiddleware JWT 认证中间件。
type AuthMiddleware struct {
	svc *service.AuthService
}

// NewAuthMiddleware 创建 AuthMiddleware 实例。
func NewAuthMiddleware(svc *service.AuthService) *AuthMiddleware {
	return &AuthMiddleware{svc: svc}
}

// RequireAuth 强制认证中间件。
//
// 从 Authorization 头解析 Bearer token,校验 JWT,将 user_id 和 role 注入 context。
// 无 token 或 token 无效时返回 401,中断请求链。
//
// 经过 RequireAuth 的 role 取自账户当前状态而非 token 声明(见
// service.AuthService.AuthorizeAccessToken):JWT 的 role 是签发时刻的快照,
// 账号被禁用或降权后,剩余有效期内的旧 token 仍会携带旧 role,直接采信会让
// 管理员的处置延迟一个 access_ttl 才生效。
//
// 注意:本中间件只认 Authorization 头。需要支持 <audio>/<img> 等无法携带
// 自定义请求头的场景时,改用 MediaAuth。
func (m *AuthMiddleware) RequireAuth() gin.HandlerFunc {
	return func(c *gin.Context) {
		token := extractBearerToken(c)
		if token == "" {
			abortUnauthorized(c, "未登录")
			return
		}

		claims, err := m.svc.AuthorizeAccessToken(c.Request.Context(), token)
		if err != nil {
			abortAuthError(c, err)
			return
		}

		injectSession(c, claims.UserID, claims.Role, claims.Amr, claims.ReadOnly, claims.Jti)
		// 应用密码会话:按凭证 ID 回查当前限域,而不是信任 token 里的快照。
		// apid 缺失(修复前签发的旧 token)同样回查失败 → 401,强制重新认证。
		if claims.Amr == service.AuthMethodAppPassword {
			if !m.injectAppPasswordScope(c, claims.AppPasswordID, claims.UserID) {
				return
			}
		}
		c.Next()
	}
}

// MediaAuth 媒体访问中间件 —— 在 RequireAuth 基础上额外接受 URL 查询参数凭证。
//
// 为什么需要:<audio> / <video> / <img> 这类元素由浏览器媒体栈直接发起请求,
// 无法携带 Authorization 头。因此 /preview 改为同时接受 ?ticket=,
// 票据由前端先经 /files/media-ticket 取得(见 service.AuthService.SignMediaTicket)。
// 这样浏览器可以原生流式播放:自行发起 Range 请求、边下边播、按需 seek。
//
// 优先级:
//  1. 存在 Authorization 头 → 必须有效(无效直接 401,不降级到票据,避免掩盖问题);
//  2. 无 Authorization 头 → 校验 ?ticket= 且必须与 ?path= 匹配。
//
// 两条分支都必须做**账号状态守卫**,不能只验签名:禁用/降权后残存的 access token
// 在剩余 TTL(最长 15 分钟)内签名依然有效,若此处只调 VerifyAccessToken,
// 被禁用的账号仍可经 /preview 读文件 —— 而票据分支早已有守卫
// (VerifyMediaTicketWithGuard),两条分支的强度必须一致。
// 故与 RequireAuth 一致改用 AuthorizeAccessToken(回查当前 status/role,
// 命中 Redis 快照时成本为一次 GET,快照 TTL 60s)。
//
// 票据校验通过后同样注入 userID,后续权限校验链路与普通请求完全一致。
func (m *AuthMiddleware) MediaAuth() gin.HandlerFunc {
	return func(c *gin.Context) {
		if token := extractBearerToken(c); token != "" {
			claims, err := m.svc.AuthorizeAccessToken(c.Request.Context(), token)
			if err != nil {
				abortAuthError(c, err)
				return
			}
			injectSession(c, claims.UserID, claims.Role, claims.Amr, claims.ReadOnly, claims.Jti)
			// 媒体预览走 Bearer 时同样不能成为绕过应用密码限域的通道。
			if claims.Amr == service.AuthMethodAppPassword {
				if !m.injectAppPasswordScope(c, claims.AppPasswordID, claims.UserID) {
					return
				}
			}
			c.Next()
			return
		}

		ticket := c.Query("ticket")
		path := c.Query("path")
		if ticket == "" || path == "" {
			abortUnauthorized(c, "未登录")
			return
		}

		// 票据最长 2 小时(可由黑名单提前吊销),此处额外确认账号仍启用,
		// 避免账号被禁用后票据持有者仍能读文件。
		userID, err := m.svc.VerifyMediaTicketWithGuard(c.Request.Context(), ticket, path)
		if err != nil {
			abortAuthError(c, err)
			return
		}

		// 票据分支无法还原"原始会话的认证方式"(票据只签了 userID + path),
		// 按账户密码会话处理:票据本身受 path 绑定与 2 小时有效期约束,
		// 且 /preview 只提供读取语义,不会放大权限面。
		injectSession(c, userID, "", service.AuthMethodPassword, false, "")
		c.Next()
	}
}

// injectUser 把用户身份写入 Gin context 与 request context。
// 前者供 Gin handler 使用,后者供 gin.WrapF 包装的 handler 使用。
func injectUser(c *gin.Context, userID int64, role string) {
	c.Set(contextKeyUserID, userID)
	c.Set(contextKeyRole, role)
	c.Request = c.Request.WithContext(WithUserID(c.Request.Context(), userID))
}

// injectSession 在 injectUser 基础上补充会话属性(认证方式 / 只读位 / jti)。
//
// 这些属性来自 access token 的声明,是"限域"判断的唯一依据:
// 应用密码会话与账户密码会话在数据库层面完全同构(同一个 userID、同一个 role),
// 只有 token 里的 amr/ro 能区分它们。
func injectSession(c *gin.Context, userID int64, role, amr string, readOnly bool, jti string) {
	injectUser(c, userID, role)
	c.Set(contextKeyAmr, amr)
	c.Set(contextKeyReadOnly, readOnly)
	c.Set(contextKeySessionID, jti)
}

// injectPathScope 把应用密码的当前限域前缀写入 request context。
//
// 限域信息随 ctx 传递而非塞进 UserContext:后端存在只接收 userID 的适配器
// (cmd/scloud/main.go 的 permCheckerAdapter 等),它们在 service 边界重新构造
// UserContext,任何字段都会丢;ctx 则一路透传到 PermissionService。
func injectPathScope(c *gin.Context, prefix string) {
	if prefix == "" {
		return
	}
	c.Request = c.Request.WithContext(service.WithPathScope(c.Request.Context(), prefix))
}

// injectAppPasswordScope 按 claims 中的凭证 ID 回查当前限域并注入 ctx。
// 回查失败(凭证已撤销/过期/不属于该用户)必须拒绝请求,不能退化为不限域会话。
func (m *AuthMiddleware) injectAppPasswordScope(c *gin.Context, apID, userID int64) bool {
	prefix, ok := m.svc.ResolveAppPasswordScope(c.Request.Context(), apID, userID)
	if !ok {
		abortUnauthorized(c, "应用密码凭证已失效")
		return false
	}
	injectPathScope(c, prefix)
	return true
}

// IsAppPasswordSession 判断当前会话是否由应用密码签发。
//
// 应用密码是给用户"挂载客户端用"的长期凭证(可独立撤销),它不应该等价于一
// 次真人登录:管理面、凭据自管理、改密等敏感动作必须对它关闭
// (见 RequireRealUser)。
func IsAppPasswordSession(c *gin.Context) bool {
	v, exists := c.Get(contextKeyAmr)
	if !exists {
		return false
	}
	amr, _ := v.(string)
	return amr == service.AuthMethodAppPassword
}

// IsReadOnlySession 判断当前会话是否被只读应用密码限域。
func IsReadOnlySession(c *gin.Context) bool {
	v, exists := c.Get(contextKeyReadOnly)
	if !exists {
		return false
	}
	ro, _ := v.(bool)
	return ro
}

// RequireRealUser 拒绝"应用密码会话"访问敏感端点(需挂在 RequireAuth 之后)。
//
// 应用密码的设计用途是第三方客户端(如 WebDAV 挂载、同步工具)的**数据面**访问,
// 而不是账号管理。若放行,一个仅用于挂载网盘的长期凭证就能读全站用户列表、
// 自助签发新的应用密码 —— 最小权限形同虚设(实测 R5:应用密码登录 adm2 后
// GET /admin/users 返回 200,并可再次签发应用密码)。
func (m *AuthMiddleware) RequireRealUser() gin.HandlerFunc {
	return func(c *gin.Context) {
		if IsAppPasswordSession(c) {
			c.AbortWithStatusJSON(http.StatusForbidden,
				response.Fail(response.ErrCodeNoPermission, "应用密码会话无权执行该操作"))
			return
		}
		c.Next()
	}
}

// EnforceAppPasswordScope 对只读应用密码会话拦截写方法(需挂在 RequireAuth 之后)。
//
// 与 WebDAV 侧口径保持一致(webdav/middleware.go 的只读拦截):只读凭证在
// REST 上同样只能读。安全方法(GET/HEAD/OPTIONS)与登出放行 —— 登出只会
// 让当前 token 失效,不会造成越权。
func (m *AuthMiddleware) EnforceAppPasswordScope() gin.HandlerFunc {
	return func(c *gin.Context) {
		if !IsAppPasswordSession(c) || !IsReadOnlySession(c) {
			c.Next()
			return
		}
		switch c.Request.Method {
		case http.MethodGet, http.MethodHead, http.MethodOptions:
			c.Next()
			return
		}
		// 登出是"收缩权限"的操作,放行不影响安全边界。
		if strings.HasSuffix(c.FullPath(), "/auth/logout") {
			c.Next()
			return
		}
		c.AbortWithStatusJSON(http.StatusForbidden,
			response.Fail(response.ErrCodeNoPermission, "只读应用密码不允许写操作"))
	}
}

// abortUnauthorized 以 401 中断请求链。
func abortUnauthorized(c *gin.Context, msg string) {
	c.AbortWithStatusJSON(http.StatusUnauthorized,
		response.Fail(response.ErrCodeUnauthorized, msg))
}

// abortAuthError 将鉴权错误映射为合适的响应并中断请求链。
func abortAuthError(c *gin.Context, err error) {
	if apiErr, ok := err.(*response.ApiError); ok {
		c.AbortWithStatusJSON(response.HTTPStatus(apiErr.Code),
			response.Fail(apiErr.Code, apiErr.Message))
		return
	}
	abortUnauthorized(c, "token 校验失败")
}

// OptionalAuth 可选认证中间件。
//
// token 有效时注入 user_id 和 role 到 context;无 token 或 token 无效时放行(不中断)。
// 适用于同时支持已登录与匿名访问的端点(如公开分享页)。
func (m *AuthMiddleware) OptionalAuth() gin.HandlerFunc {
	return func(c *gin.Context) {
		token := extractBearerToken(c)
		if token == "" {
			c.Next()
			return
		}

		// 与 RequireAuth/MediaAuth 一致改用 AuthorizeAccessToken：回查当前账号
		// status/role，禁用/降权后残存的旧 token 在剩余 TTL 内不再被当作有效登录。
		claims, err := m.svc.AuthorizeAccessToken(c.Request.Context(), token)
		if err == nil {
			// 同时注入会话属性(amr/ro)与 request context,与 RequireAuth 口径一致:
			// 混合匿名/登录的端点(如公开分享)也必须遵守应用密码的最小权限。
			injectSession(c, claims.UserID, claims.Role, claims.Amr, claims.ReadOnly, claims.Jti)
		}

		c.Next()
	}
}

// RequireAdmin 管理员角色校验中间件。
// 必须在 RequireAuth 之后使用。
func (m *AuthMiddleware) RequireAdmin() gin.HandlerFunc {
	return func(c *gin.Context) {
		role := GetRole(c)
		if role != "admin" {
			c.AbortWithStatusJSON(http.StatusForbidden,
				response.Fail(response.ErrCodeNoPermission, "需要管理员权限"))
			return
		}
		c.Next()
	}
}

// ============================================================================
// 辅助函数 — 从 gin.Context 读取当前用户信息
// ============================================================================

// GetUserID 从 gin.Context 读取当前登录用户 ID。
// 未登录时返回 0。
func GetUserID(c *gin.Context) int64 {
	v, exists := c.Get(contextKeyUserID)
	if !exists {
		return 0
	}
	if id, ok := v.(int64); ok {
		return id
	}
	return 0
}

// GetRole 从 gin.Context 读取当前登录用户角色。
// 未登录时返回空字符串。
func GetRole(c *gin.Context) string {
	v, exists := c.Get(contextKeyRole)
	if !exists {
		return ""
	}
	if role, ok := v.(string); ok {
		return role
	}
	return ""
}

// IsAdmin 判断当前用户是否为管理员。
func IsAdmin(c *gin.Context) bool {
	return GetRole(c) == "admin"
}

// IsLoggedIn 判断当前用户是否已登录。
func IsLoggedIn(c *gin.Context) bool {
	return GetUserID(c) != 0
}

// extractBearerToken 从 Authorization 头提取 Bearer token。
// 格式: Authorization: Bearer <token>
// 返回空字符串表示无有效 token。
func extractBearerToken(c *gin.Context) string {
	authHeader := c.GetHeader("Authorization")
	if authHeader == "" {
		return ""
	}
	// 去除 "Bearer " 前缀(大小写不敏感)
	if !strings.HasPrefix(strings.ToLower(authHeader), "bearer ") {
		return ""
	}
	return strings.TrimSpace(authHeader[7:])
}
