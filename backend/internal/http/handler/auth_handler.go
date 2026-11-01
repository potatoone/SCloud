// Package handler 的认证授权 HTTP handler。
//
// 对应 API 路由:
//   - POST /auth/login           密码登录
//   - POST /auth/register         注册
//   - POST /auth/refresh          刷新 access token
//   - POST /auth/logout           退出
//   - GET  /auth/me               当前用户信息
//   - POST /auth/unlock           PIN 解锁
//   - GET  /auth/session-check    检查会话有效性
//   - POST /auth/lock-pin         设置/修改锁屏 PIN
//   - GET  /auth/lock-pin/status  查询锁屏 PIN 是否已设置(只读)
//   - GET  /auth/app-passwords    应用密码列表
//   - POST /auth/app-passwords    创建应用密码
//   - DELETE /auth/app-passwords/:id  撤销应用密码
//   - GET  /auth/oauth/providers   OAuth provider 列表
//   - GET  /auth/oauth/:provider   跳转 IdP 授权页
//   - GET  /auth/oauth/:provider/callback  OAuth 回调
//   - POST /auth/oauth/bind        绑定第三方身份
//   - DELETE /auth/oauth/bind/:identityId  解绑
//   - GET  /auth/oauth/identities   已绑身份列表
//   - GET  /files/media-ticket     签发媒体访问票据(供原生元素流式播放)
package handler

import (
	"crypto/subtle"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"go.uber.org/zap"
	"golang.org/x/crypto/bcrypt"

	"scloud/internal/config"
	"scloud/internal/http/middleware"
	"scloud/internal/http/request"
	"scloud/internal/http/response"
	"scloud/internal/models"
	"scloud/internal/pkg/logger"
	"scloud/internal/service"
)

// AuthHandler 认证授权 HTTP handler。
type AuthHandler struct {
	svc        *service.AuthService
	cfg        *config.Config
	settingSvc service.SettingService // 用于读取锁屏 PIN 哈希
	// mediaPerms 媒体票据签发前的读权限校验(可选注入)。
	// 未注入时行为与旧版一致(签发不校验、消费端 /preview 校验);
	// 注入后签发即拒绝无权路径,把"凭证签发"与"授权判定"收敛到同一处。
	mediaPerms service.PermissionChecker
}

// NewAuthHandler 创建 AuthHandler 实例。
func NewAuthHandler(svc *service.AuthService, cfg *config.Config, settingSvc ...service.SettingService) *AuthHandler {
	h := &AuthHandler{svc: svc, cfg: cfg}
	if len(settingSvc) > 0 && settingSvc[0] != nil {
		h.settingSvc = settingSvc[0]
	}
	return h
}

// SetMediaPermChecker 注入媒体票据的读权限校验器(装配期调用)。
// 独立于构造函数,避免为一个可选加固点改动词变参数的既有调用方。
func (h *AuthHandler) SetMediaPermChecker(c service.PermissionChecker) {
	h.mediaPerms = c
}

// ============================================================================
// 登录 / 注册 / 刷新 / 退出 / 获取当前用户
// ============================================================================

// Login 密码登录。
// POST /auth/login
func (h *AuthHandler) Login(c *gin.Context) {
	var req request.LoginReq
	if err := response.BindJSON(c, &req); err != nil {
		return
	}

	ip := c.ClientIP()
	ua := c.Request.UserAgent()

	result, err := h.svc.Login(c.Request.Context(), req.Username, req.Password, ip, ua)
	if err != nil {
		handleAuthError(c, err)
		return
	}

	// 应用密码会话没有 refresh token(见 service.Login):清除可能残留的旧 cookie,
	// 避免浏览器拿上一段会话的 refresh 凭证去 /auth/refresh。
	if result.RefreshToken != "" {
		h.setRefreshCookie(c, result.RefreshToken)
	} else {
		h.clearRefreshCookie(c)
	}

	// 原生客户端不持 cookie,响应体额外下发 refreshToken;浏览器走 httpOnly cookie。
	c.JSON(http.StatusOK, response.OK(sessionRespData(result, isNonBrowserClient(c))))
}

// Register 用户注册。
// POST /auth/register
func (h *AuthHandler) Register(c *gin.Context) {
	var req request.RegisterReq
	if err := response.BindJSON(c, &req); err != nil {
		return
	}

	ip := c.ClientIP()
	ua := c.Request.UserAgent()

	// 用户名白名单校验(与 service 层保持一致,尽早拒绝)
	if !request.ValidateUsername(req.Username) {
		c.JSON(http.StatusBadRequest, response.Fail(response.ErrCodeParamInvalid,
			"用户名只能包含字母、数字、下划线和连字符,长度 3-64,且不能使用保留名"))
		return
	}

	result, err := h.svc.Register(c.Request.Context(), req.Username, req.Password, req.Email, ip, ua)
	if err != nil {
		handleAuthError(c, err)
		return
	}

	// 设置 refresh token httpOnly cookie
	h.setRefreshCookie(c, result.RefreshToken)

	// 原生客户端不持 cookie,响应体额外下发 refreshToken;浏览器走 httpOnly cookie。
	c.JSON(http.StatusOK, response.OK(sessionRespData(result, isNonBrowserClient(c))))
}

// Refresh 刷新 access token。
// POST /auth/refresh
//
// refresh token 提取顺序:cookie(Web)→ X-Refresh-Token 头(App)→ 请求体(App 兜底)。
// 仅当 token 经非 cookie 通道出示时,响应体才回传轮转后的 refreshToken。
func (h *AuthHandler) Refresh(c *gin.Context) {
	// Web 端请求体为空,绑定失败(EOF)属正常情况,忽略后继续走 cookie。
	var body request.RefreshReq
	_ = c.ShouldBindJSON(&body)

	refreshToken, source := extractRefreshToken(c, body.RefreshToken)
	if refreshToken == "" {
		c.JSON(http.StatusUnauthorized, response.Fail(response.ErrCodeUnauthorized, "缺少 refresh token"))
		return
	}

	ip := c.ClientIP()
	ua := c.Request.UserAgent()

	result, err := h.svc.Refresh(c.Request.Context(), refreshToken, ip, ua)
	if err != nil {
		handleAuthError(c, err)
		return
	}

	// 设置新的 refresh token httpOnly cookie(轮转);App 无 CookieJar,Set-Cookie 会被忽略。
	h.setRefreshCookie(c, result.RefreshToken)

	// 调用方以非 cookie 通道出示了有效 refresh token(本就持有旧 token,无新增暴露),
	// 故可安全回传新 token;cookie 通道(浏览器)不回传,避免长期凭证进入页面脚本可达范围。
	c.JSON(http.StatusOK, response.OK(sessionRespData(result, source != refreshTokenSourceCookie)))
}

// Logout 退出登录。
// POST /auth/logout
func (h *AuthHandler) Logout(c *gin.Context) {
	// 与 Refresh 同序提取:Web 走 cookie,App 走 X-Refresh-Token 头(或请求体兜底),
	// 使原生客户端也能真正吊销服务端 session(Redis + DB)。
	var body request.RefreshReq
	_ = c.ShouldBindJSON(&body)

	// 吊销本次使用的 access token(按 jti 精确拉黑):只删 refresh session 时,
	// 旧 access token 在剩余 TTL(最长 15 分钟)内仍可用于调用任意接口,
	// "登出即下线"的承诺无法兑现。
	accessToken := bearerTokenFromHeader(c)
	refreshToken, _ := extractRefreshToken(c, body.RefreshToken)
	if refreshToken != "" {
		_ = h.svc.Logout(c.Request.Context(), refreshToken, accessToken)
	} else if accessToken != "" {
		// 仅有 Authorization 通道(无 refresh 凭证)的客户端:仍吊销 access token,
		// 登出语义保持一致。
		_ = h.svc.RevokeAccessToken(c.Request.Context(), accessToken)
	}

	// 清除 cookie
	h.clearRefreshCookie(c)

	c.JSON(http.StatusOK, response.OK(nil))
}

// ============================================================================
// 媒体访问票据
// ============================================================================

// HandleMediaTicket 签发媒体访问票据。
// GET /files/media-ticket?path=...
//
// 用途:把凭证放进 URL,交给 <audio>/<video>/<img> 等无法携带 Authorization 头
// 的原生元素直接流式请求 /preview(边下边播 / 按需 Range,无需把整文件读进内存)。
// 票据绑定 userID 与 path,签名与有效期在 service 层校验。
func (h *AuthHandler) HandleMediaTicket(c *gin.Context) {
	path := c.Query("path")
	if path == "" {
		c.JSON(http.StatusBadRequest, response.Fail(response.ErrCodeParamMissing, "缺少 path 参数"))
		return
	}

	userID := middleware.GetUserID(c)
	if userID == 0 {
		c.JSON(http.StatusUnauthorized, response.Fail(response.ErrCodeUnauthorized, "未登录"))
		return
	}

	// 签发即校验读权限:把"凭证签发"与"授权判定"收敛到同一处,
	// 避免未来新增消费端漏校验时票据成为越权读取的旁路。
	// (消费端 /preview 仍会再次校验,这里只是提前拒绝。)
	if h.mediaPerms != nil {
		if err := h.mediaPerms.Check(c.Request.Context(), userID, path, service.PermRead); err != nil {
			response.RespondError(c, err)
			return
		}
	}

	ticket, exp := h.svc.SignMediaTicket(userID, path)
	c.JSON(http.StatusOK, response.OK(map[string]any{
		"ticket":    ticket,
		"expiresAt": exp.Unix(),
	}))
}

// GetMe 获取当前用户信息(含组)。
// GET /auth/me
//
// 返回 { user, groups, accessToken }：页面刷新时前端无内存 token，
// 需要重新签发 access token 供后续请求使用。
func (h *AuthHandler) GetMe(c *gin.Context) {
	userID := middleware.GetUserID(c)
	if userID == 0 {
		c.JSON(http.StatusUnauthorized, response.Fail(response.ErrCodeUnauthorized, "未登录"))
		return
	}

	user, groups, err := h.svc.GetMe(c.Request.Context(), userID)
	if err != nil {
		handleAuthError(c, err)
		return
	}

	// 重新签发 access token（页面刷新场景）
	accessToken, err := h.svc.GenerateAccessToken(user.ID, user.Role)
	if err != nil {
		c.JSON(http.StatusInternalServerError, response.Fail(response.ErrCodeDatabaseError, "签发 token 失败"))
		return
	}

	dto := toUserDTO(user)
	// 附加组信息
	groupNames := make([]string, 0, len(groups))
	for _, g := range groups {
		groupNames = append(groupNames, g.Name)
	}
	c.JSON(http.StatusOK, response.OK(gin.H{
		"user":        dto,
		"groups":      groupNames,
		"accessToken": accessToken,
	}))
}

// Unlock 锁屏 PIN 解锁。
// POST /auth/unlock
//
// 已登录用户通过 PIN 码快速解锁（无需重新输入账号密码）。
// 校验成功后签发新 access token。
func (h *AuthHandler) Unlock(c *gin.Context) {
	userID := middleware.GetUserID(c)
	if userID == 0 {
		c.JSON(http.StatusUnauthorized, response.Fail(response.ErrCodeUnauthorized, "未登录"))
		return
	}

	var req struct {
		PIN string `json:"pin" binding:"required"`
	}
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, response.Fail(response.ErrCodeParamInvalid, "缺少 PIN 参数"))
		return
	}

	// 校验 PIN 格式
	if !service.ValidatePIN(req.PIN) {
		c.JSON(http.StatusBadRequest, response.Fail(response.ErrCodeParamInvalid, "PIN 格式错误，应为 4-8 位数字"))
		return
	}

	// 敏感端点失败锁定:per-IP 与 per-user 双维度,失败 5 次锁定 15 分钟
	ctx := c.Request.Context()
	ip := c.ClientIP()
	ua := c.Request.UserAgent()
	userLockKey := fmt.Sprintf("user:%d", userID)
	// IP 维度用放宽后的阈值(见 maxAuthFailAttemptsIP):共享出口 IP 下
	// 5 次阈值会让同一出口的所有用户被"连坐"锁定。
	if h.svc.CheckAuthLockedWith(ctx, "unlock", ip, service.MaxAuthFailAttemptsIP) ||
		h.svc.CheckAuthLocked(ctx, "unlock", userLockKey) {
		h.svc.LogSecurityEvent(ctx, userID, "", "unlock", "", ip, ua, "blocked", "PIN 解锁触发失败锁定限制")
		// HTTP 状态已是 429,但业务码必须同步为 ErrCodeTooManyRequests:
		// 客户端按业务码分支,沿用 4002 会让"被锁定"被当成"参数错误"处理。
		c.JSON(http.StatusTooManyRequests, response.Fail(response.ErrCodeTooManyRequests, response.ErrTooManyRequests.Message))
		return
	}

	// 读取系统级 PIN 哈希
	pinHash := h.getLockPINHash()
	if pinHash == "" {
		c.JSON(http.StatusForbidden, response.Fail(response.ErrCodeNoPermission, "未设置锁屏 PIN"))
		return
	}

	// bcrypt 校验 PIN
	if err := comparePasswordHash(pinHash, req.PIN); err != nil {
		// 记录失败计数并显式写一条安全日志
		// (替代原先借道 GenerateAccessToken(userID, "") 触发日志的副作用 hack)
		h.svc.RecordAuthFailure(ctx, "unlock", ip)
		h.svc.RecordAuthFailure(ctx, "unlock", userLockKey)
		h.svc.LogSecurityEvent(ctx, userID, "", "unlock", "", ip, ua, "failed", "锁屏 PIN 错误")
		c.JSON(http.StatusForbidden, response.Fail(response.ErrCodeInvalidCredentials, "PIN 错误"))
		return
	}

	// 校验成功,清除失败计数
	h.svc.ClearAuthFailures(ctx, "unlock", ip)
	h.svc.ClearAuthFailures(ctx, "unlock", userLockKey)

	// 获取用户信息并签发新 token
	user, _, err := h.svc.GetMe(ctx, userID)
	if err != nil {
		handleAuthError(c, err)
		return
	}

	accessToken, err := h.svc.GenerateAccessToken(user.ID, user.Role)
	if err != nil {
		c.JSON(http.StatusInternalServerError, response.Fail(response.ErrCodeDatabaseError, "签发 token 失败"))
		return
	}

	c.JSON(http.StatusOK, response.OK(gin.H{
		"user":        toUserDTO(user),
		"accessToken": accessToken,
	}))
}

// CheckSession 检查当前 session 是否有效（用于锁屏自动解锁判断）。
// GET /auth/session-check
//
// 仅校验 access token / cookie 是否仍有效，不签发新 token。
// 返回 { valid: true/false, user?: UserDTO }
func (h *AuthHandler) CheckSession(c *gin.Context) {
	userID := middleware.GetUserID(c)
	if userID == 0 {
		c.JSON(http.StatusOK, response.OK(gin.H{"valid": false}))
		return
	}

	user, _, err := h.svc.GetMe(c.Request.Context(), userID)
	if err != nil {
		c.JSON(http.StatusOK, response.OK(gin.H{"valid": false}))
		return
	}

	c.JSON(http.StatusOK, response.OK(gin.H{
		"valid": true,
		"user":  toUserDTO(user),
	}))
}

// getLockPINHash 获取系统级锁屏 PIN 哈希。
// 优先从 setting service 读取(热更),否则回退到 cfg.Auth.LockPINHash。
func (h *AuthHandler) getLockPINHash() string {
	if h.settingSvc != nil {
		if hash := h.settingSvc.GetString("LOCKSCREEN_PIN", ""); hash != "" {
			return hash
		}
	}
	return h.cfg.Auth.LockPINHash
}

// comparePasswordHash 校验明文与 bcrypt 哈希。
func comparePasswordHash(hash, plain string) error {
	return bcrypt.CompareHashAndPassword([]byte(hash), []byte(plain))
}

// SetLockPIN 设置/修改锁屏 PIN。
// POST /auth/lock-pin
//
// 已登录用户设置或修改锁屏 PIN 码，PIN 经 bcrypt 哈希后存储于 settings KV。
// 请求体: { "pin": "123456", "oldPin": "123456"(可选，已设置时必填) }
func (h *AuthHandler) SetLockPIN(c *gin.Context) {
	userID := middleware.GetUserID(c)
	if userID == 0 {
		c.JSON(http.StatusUnauthorized, response.Fail(response.ErrCodeUnauthorized, "未登录"))
		return
	}

	var req struct {
		PIN    string `json:"pin" binding:"required"`
		OldPIN string `json:"oldPin"`
	}
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, response.Fail(response.ErrCodeParamInvalid, "缺少 PIN 参数"))
		return
	}

	// 校验 PIN 格式
	if !service.ValidatePIN(req.PIN) {
		c.JSON(http.StatusBadRequest, response.Fail(response.ErrCodeParamInvalid, "PIN 格式错误，应为 4-8 位数字"))
		return
	}

	// 检查是否已设置 PIN，若已设置则需验证旧 PIN
	existingHash := h.getLockPINHash()
	if existingHash != "" {
		if req.OldPIN == "" {
			c.JSON(http.StatusForbidden, response.Fail(response.ErrCodeNoPermission, "已设置锁屏 PIN，请提供旧 PIN"))
			return
		}
		if !service.ValidatePIN(req.OldPIN) {
			c.JSON(http.StatusBadRequest, response.Fail(response.ErrCodeParamInvalid, "旧 PIN 格式错误"))
			return
		}
		if err := comparePasswordHash(existingHash, req.OldPIN); err != nil {
			c.JSON(http.StatusForbidden, response.Fail(response.ErrCodeInvalidCredentials, "旧 PIN 错误"))
			return
		}
	}

	// 写入新 PIN
	if h.settingSvc == nil {
		c.JSON(http.StatusInternalServerError, response.Fail(response.ErrCodeDatabaseError, "设置服务未初始化"))
		return
	}
	if err := h.svc.SetLockPIN(req.PIN, h.settingSvc); err != nil {
		// 内部错误详情只写日志,对外返回通用文案
		logger.Warn("auth: set lock pin failed", zap.Error(err))
		c.JSON(http.StatusInternalServerError, response.Fail(response.ErrCodeDatabaseError, "设置锁屏 PIN 失败"))
		return
	}

	c.JSON(http.StatusOK, response.OK(gin.H{"message": "锁屏 PIN 已设置"}))
}

// GetLockPINStatus 查询锁屏 PIN 是否已设置(只读)。
// GET /auth/lock-pin/status
//
// 需登录;仅返回 { hasPin: bool },不泄露 PIN 哈希本身。
// 供前端 profile 页在进入时判断是否展示"旧 PIN"输入框。
func (h *AuthHandler) GetLockPINStatus(c *gin.Context) {
	userID := middleware.GetUserID(c)
	if userID == 0 {
		c.JSON(http.StatusUnauthorized, response.Fail(response.ErrCodeUnauthorized, "未登录"))
		return
	}
	c.JSON(http.StatusOK, response.OK(gin.H{"hasPin": h.getLockPINHash() != ""}))
}

// ForgotPassword 忘记密码:生成验证码并发送。
// POST /auth/forgot-password
func (h *AuthHandler) ForgotPassword(c *gin.Context) {
	var req request.ForgotPasswordReq
	if err := response.BindJSON(c, &req); err != nil {
		return
	}

	// 安全修复:验证码只通过邮件发送,不再返回给 HTTP 响应
	// ip 用于发送侧节流(per-IP 每小时上限),见 AuthService.ForgotPassword。
	if err := h.svc.ForgotPassword(c.Request.Context(), req.Username, c.ClientIP()); err != nil {
		handleAuthError(c, err)
		return
	}

	c.JSON(http.StatusOK, response.OK(gin.H{"message": "如账号存在,重置验证码已发送至绑定邮箱"}))
}

// ResetPassword 重置密码:校验验证码并更新密码。
// POST /auth/reset-password
func (h *AuthHandler) ResetPassword(c *gin.Context) {
	var req request.ResetPasswordReq
	if err := response.BindJSON(c, &req); err != nil {
		return
	}

	if err := h.svc.ResetPassword(c.Request.Context(), req.Username, req.Code, req.NewPassword); err != nil {
		handleAuthError(c, err)
		return
	}

	c.JSON(http.StatusOK, response.OK(nil))
}

// ============================================================================
// 应用密码(WebDAV 用)
// ============================================================================

// ListAppPasswords 列出应用密码。
// GET /auth/app-passwords
func (h *AuthHandler) ListAppPasswords(c *gin.Context) {
	userID := middleware.GetUserID(c)
	if userID == 0 {
		c.JSON(http.StatusUnauthorized, response.Fail(response.ErrCodeUnauthorized, "未登录"))
		return
	}

	passwords, err := h.svc.ListAppPasswords(c.Request.Context(), userID)
	if err != nil {
		handleAuthError(c, err)
		return
	}

	dtos := make([]response.AppPasswordDTO, 0, len(passwords))
	for _, ap := range passwords {
		dtos = append(dtos, toAppPasswordDTO(ap))
	}
	c.JSON(http.StatusOK, response.OK(dtos))
}

// CreateAppPassword 创建应用密码(明文仅返回一次)。
// POST /auth/app-passwords
//
// 限域属性(readOnly / scope / pathPrefix / expiresAt)可选:缺省时与历史行为
// 一致(全读写、长期有效)。给出时写入 sc_app_passwords 并由 WebDAV 与 REST
// 两侧共同强制执行。
//
// 应用密码会话本身不能签发新的应用密码 —— 否则一个受限凭证可以自我复制成
// 无限多个不受限凭证,最小权限失去意义。
func (h *AuthHandler) CreateAppPassword(c *gin.Context) {
	userID := middleware.GetUserID(c)
	if userID == 0 {
		c.JSON(http.StatusUnauthorized, response.Fail(response.ErrCodeUnauthorized, "未登录"))
		return
	}
	if middleware.IsAppPasswordSession(c) {
		c.JSON(http.StatusForbidden, response.Fail(response.ErrCodeNoPermission, "应用密码会话不能签发新的应用密码"))
		return
	}

	var req struct {
		Name       string  `json:"name" binding:"required,min=1,max=64"`
		ReadOnly   bool    `json:"readOnly"`
		Scope      string  `json:"scope"`
		PathPrefix string  `json:"pathPrefix"`
		ExpiresAt  *string `json:"expiresAt"`
	}
	if err := response.BindJSON(c, &req); err != nil {
		return
	}

	var expiresAt *time.Time
	if req.ExpiresAt != nil && strings.TrimSpace(*req.ExpiresAt) != "" {
		t, err := time.Parse(time.RFC3339, strings.TrimSpace(*req.ExpiresAt))
		if err != nil {
			c.JSON(http.StatusBadRequest, response.Fail(response.ErrCodeParamInvalid, "expiresAt 需为 RFC3339 时间格式"))
			return
		}
		expiresAt = &t
	}

	result, err := h.svc.CreateAppPasswordWith(c.Request.Context(), userID, req.Name, service.AppPasswordOptions{
		ReadOnly:   req.ReadOnly,
		Scope:      req.Scope,
		PathPrefix: req.PathPrefix,
		ExpiresAt:  expiresAt,
	})
	if err != nil {
		handleAuthError(c, err)
		return
	}

	c.JSON(http.StatusOK, response.OK(response.AppPasswordCreatedDTO{
		ID:        strconv.FormatInt(result.ID, 10),
		Name:      result.Name,
		Password:  result.Password,
		CreatedAt: result.CreatedAt.Format(time.RFC3339),
	}))
}

// DeleteAppPassword 撤销应用密码。
// DELETE /auth/app-passwords/:id
//
// 应用密码会话不可撤销应用密码:撤销是按 userID 匹配归属的,一个受限凭证
// 凭此可以删掉用户**其它**应用密码(越权收缩别人的凭据面)。
func (h *AuthHandler) DeleteAppPassword(c *gin.Context) {
	userID := middleware.GetUserID(c)
	if userID == 0 {
		c.JSON(http.StatusUnauthorized, response.Fail(response.ErrCodeUnauthorized, "未登录"))
		return
	}
	if middleware.IsAppPasswordSession(c) {
		c.JSON(http.StatusForbidden, response.Fail(response.ErrCodeNoPermission, "应用密码会话不能管理应用密码"))
		return
	}

	apID, err := strconv.ParseInt(c.Param("id"), 10, 64)
	if err != nil {
		c.JSON(http.StatusBadRequest, response.Fail(response.ErrCodeParamInvalid, "无效的应用密码 ID"))
		return
	}

	if err := h.svc.DeleteAppPassword(c.Request.Context(), userID, apID); err != nil {
		handleAuthError(c, err)
		return
	}

	c.JSON(http.StatusOK, response.OK(nil))
}

// ============================================================================
// OAuth / OIDC 登录
// ============================================================================

// ListOAuthProviders 列出已启用的 OAuth provider。
// GET /auth/oauth/providers
func (h *AuthHandler) ListOAuthProviders(c *gin.Context) {
	providers := h.svc.GetOAuthProviders()
	dtos := make([]response.OAuthProviderDTO, 0, len(providers))
	for _, p := range providers {
		dtos = append(dtos, response.OAuthProviderDTO{
			Provider: p.ID,
			Name:     p.Name,
		})
	}
	c.JSON(http.StatusOK, response.OK(dtos))
}

// OAuthAuthorize 跳转到 IdP 授权页。
// GET /auth/oauth/:provider
func (h *AuthHandler) OAuthAuthorize(c *gin.Context) {
	providerID := c.Param("provider")

	authURL, state, err := h.svc.GetOAuthAuthorizeURL(c.Request.Context(), providerID)
	if err != nil {
		handleAuthError(c, err)
		return
	}
	// 把 state 种进 HttpOnly 临时 cookie,回调时比对:确保"兑换 code 的浏览器"
	// 就是"发起授权的浏览器",阻断登录 CSRF / 会话固定。
	h.setOAuthStateCookie(c, state)

	c.Redirect(http.StatusFound, authURL)
}

// OAuthCallback OAuth 回调,换 token + 签发本地 JWT。
// GET /auth/oauth/:provider/callback
func (h *AuthHandler) OAuthCallback(c *gin.Context) {
	providerID := c.Param("provider")
	code := c.Query("code")
	state := c.Query("state")

	if code == "" || state == "" {
		h.redirectOAuthError(c, "缺少 code 或 state 参数")
		return
	}

	// 校验 state 与本浏览器发起时种下的 cookie 一致(登录 CSRF 防护)。
	// 常量时间比较;校验后立即清除,避免 cookie 被重复使用。
	cookieState, cerr := c.Cookie(oauthStateCookieName)
	h.clearOAuthStateCookie(c)
	if cerr != nil || cookieState == "" ||
		subtle.ConstantTimeCompare([]byte(cookieState), []byte(state)) != 1 {
		logger.Warn("auth: oauth state cookie mismatch", zap.String("provider", providerID))
		h.redirectOAuthError(c, "OAuth state 校验失败,请重新发起登录")
		return
	}

	result, err := h.svc.HandleOAuthCallback(c.Request.Context(), providerID, code, state)
	if err != nil {
		// 只透传 ApiError 的业务文案;内部错误改为通用文案,详情只写日志
		var apiErr *response.ApiError
		if errors.As(err, &apiErr) {
			h.redirectOAuthError(c, apiErr.Message)
		} else {
			logger.Warn("auth: oauth callback failed",
				zap.String("provider", providerID), zap.Error(err))
			h.redirectOAuthError(c, "OAuth 登录失败,请稍后重试")
		}
		return
	}

	// 设置 refresh token httpOnly cookie
	h.setRefreshCookie(c, result.RefreshToken)

	// 302 回前端成功页
	c.Redirect(http.StatusFound, h.cfg.HTTP.PublicURL+"/oauth/success")
}

// BindOAuthIdentity 已登录用户绑定第三方身份(两阶段,带一次性 state 防 CSRF)。
//
// POST /auth/oauth/bind
//   - 发起阶段(仅 provider,无 code):签发绑定专用 state 并存 Redis,返回授权链接。
//   - 完成阶段(provider + code + state):校验 state 与当前登录用户一致后完成绑定。
func (h *AuthHandler) BindOAuthIdentity(c *gin.Context) {
	userID := middleware.GetUserID(c)
	if userID == 0 {
		c.JSON(http.StatusUnauthorized, response.Fail(response.ErrCodeUnauthorized, "未登录"))
		return
	}

	// 本地请求结构:完成阶段需携带 state;发起阶段 code 可缺省。
	var req struct {
		Provider string `json:"provider" binding:"required"`
		Code     string `json:"code"`
		State    string `json:"state"`
	}
	if err := response.BindJSON(c, &req); err != nil {
		return
	}

	// 发起阶段:无 code → 返回绑定专用授权链接(state 已绑定当前 userID)。
	if req.Code == "" {
		authURL, err := h.svc.GetOAuthBindAuthorizeURL(c.Request.Context(), userID, req.Provider)
		if err != nil {
			handleAuthError(c, err)
			return
		}
		c.JSON(http.StatusOK, response.OK(gin.H{"authorizeUrl": authURL}))
		return
	}

	// 完成阶段:code + state 一次性校验后完成绑定。
	if err := h.svc.BindOAuthIdentity(c.Request.Context(), userID, req.Provider, req.Code, req.State); err != nil {
		handleAuthError(c, err)
		return
	}

	c.JSON(http.StatusOK, response.OK(nil))
}

// UnbindOAuthIdentity 解绑第三方身份。
// DELETE /auth/oauth/bind/:identityId
func (h *AuthHandler) UnbindOAuthIdentity(c *gin.Context) {
	userID := middleware.GetUserID(c)
	if userID == 0 {
		c.JSON(http.StatusUnauthorized, response.Fail(response.ErrCodeUnauthorized, "未登录"))
		return
	}

	identityID, err := strconv.ParseInt(c.Param("identityId"), 10, 64)
	if err != nil {
		c.JSON(http.StatusBadRequest, response.Fail(response.ErrCodeParamInvalid, "无效的身份 ID"))
		return
	}

	if err := h.svc.UnbindOAuthIdentity(c.Request.Context(), userID, identityID); err != nil {
		handleAuthError(c, err)
		return
	}

	c.JSON(http.StatusOK, response.OK(nil))
}

// ListOAuthIdentities 我的已绑身份列表。
// GET /auth/oauth/identities
func (h *AuthHandler) ListOAuthIdentities(c *gin.Context) {
	userID := middleware.GetUserID(c)
	if userID == 0 {
		c.JSON(http.StatusUnauthorized, response.Fail(response.ErrCodeUnauthorized, "未登录"))
		return
	}

	identities, err := h.svc.ListOAuthIdentities(c.Request.Context(), userID)
	if err != nil {
		handleAuthError(c, err)
		return
	}

	dtos := make([]response.ExternalIdentityDTO, 0, len(identities))
	for _, ei := range identities {
		dtos = append(dtos, toExternalIdentityDTO(ei))
	}
	c.JSON(http.StatusOK, response.OK(dtos))
}

// ============================================================================
// 辅助函数
// ============================================================================

// oauthStateCookieName OAuth 登录 state 的临时 cookie 名。
const oauthStateCookieName = "oauth_state"

// setOAuthStateCookie 种下 OAuth state 临时 cookie(5 分钟,HttpOnly + Lax)。
// Lax 保证从 IdP 302 回跳的顶级 GET 导航会携带该 cookie。
func (h *AuthHandler) setOAuthStateCookie(c *gin.Context, state string) {
	secure := strings.HasPrefix(h.cfg.HTTP.PublicURL, "https")
	c.SetSameSite(http.SameSiteLaxMode)
	c.SetCookie(oauthStateCookieName, state, 300, "/", "", secure, true)
}

// clearOAuthStateCookie 清除 OAuth state 临时 cookie。
func (h *AuthHandler) clearOAuthStateCookie(c *gin.Context) {
	c.SetSameSite(http.SameSiteLaxMode)
	c.SetCookie(oauthStateCookieName, "", -1, "/", "", false, true)
}

// setRefreshCookie 设置 refresh token httpOnly cookie。
// 显式 SameSite=Lax:该 cookie 是长期有效的会话凭证,缺失 SameSite 时
// 跨站 POST 可能携带它(与 openapi.yaml 声明一致)。
func (h *AuthHandler) setRefreshCookie(c *gin.Context, token string) {
	secure := strings.HasPrefix(h.cfg.HTTP.PublicURL, "https")
	c.SetSameSite(http.SameSiteLaxMode)
	c.SetCookie("refresh_token", token, int(h.cfg.Auth.RefreshTTL.Seconds()), "/", "", secure, true)
}

// clearRefreshCookie 清除 refresh token cookie。
func (h *AuthHandler) clearRefreshCookie(c *gin.Context) {
	c.SetSameSite(http.SameSiteLaxMode)
	c.SetCookie("refresh_token", "", -1, "/", "", false, true)
}

// refreshTokenHeader 原生客户端携带 refresh token 的请求头(Web 走 cookie,不使用该头)。
const refreshTokenHeader = "X-Refresh-Token"

// refreshTokenSource 标识 refresh token 的提取通道。
type refreshTokenSource int

const (
	// refreshTokenSourceNone 未提供 refresh token。
	refreshTokenSourceNone refreshTokenSource = iota
	// refreshTokenSourceCookie httpOnly cookie(浏览器通道)。
	refreshTokenSourceCookie
	// refreshTokenSourceHeader X-Refresh-Token 头(原生客户端通道)。
	refreshTokenSourceHeader
	// refreshTokenSourceBody 请求体 refreshToken 字段(原生客户端兜底通道)。
	refreshTokenSourceBody
)

// extractRefreshToken 按 cookie → X-Refresh-Token 头 → 请求体 的顺序提取 refresh token。
//
// cookie 固定优先:浏览器 POST 必然携带 Origin 且页面脚本可自定义任意请求头,
// cookie 优先保证浏览器路径不会因伪造头而走上"响应体回传新 token"的 App 通道;
// 原生客户端(OkHttp 等不持 cookie)自然落到头/体通道。
// bearerTokenFromHeader 从 Authorization 头提取 Bearer access token。
//
// 与中间件的解析口径保持一致(大小写不敏感的 "Bearer " 前缀);取不到时返回空串。
// 用途:登出时把"本次使用的 access token"交给 service 按 jti 精确吊销。
func bearerTokenFromHeader(c *gin.Context) string {
	raw := strings.TrimSpace(c.GetHeader("Authorization"))
	if len(raw) <= 7 || !strings.EqualFold(raw[:7], "bearer ") {
		return ""
	}
	return strings.TrimSpace(raw[7:])
}

func extractRefreshToken(c *gin.Context, bodyToken string) (string, refreshTokenSource) {
	if v, err := c.Cookie("refresh_token"); err == nil {
		if v = strings.TrimSpace(v); v != "" {
			return v, refreshTokenSourceCookie
		}
	}
	if v := strings.TrimSpace(c.GetHeader(refreshTokenHeader)); v != "" {
		return v, refreshTokenSourceHeader
	}
	if v := strings.TrimSpace(bodyToken); v != "" {
		return v, refreshTokenSourceBody
	}
	return "", refreshTokenSourceNone
}

// isNonBrowserClient 判断请求是否来自浏览器之外的客户端(原生 App / CLI)。
//
// 依据:浏览器对非 GET/HEAD 请求(登录/注册均为 POST)必定附带 Origin,
// 且 Origin 属禁止脚本修改的请求头,页面脚本无法伪造或去除;
// 原生客户端(OkHttp 等)默认不带 Origin。
// 以此决定登录/注册响应体是否下发 refreshToken:浏览器继续走 httpOnly cookie。
func isNonBrowserClient(c *gin.Context) bool {
	return c.GetHeader("Origin") == ""
}

// sessionRespData 组装登录/注册/刷新响应体。
// includeRefresh 为 true 时附带 refreshToken(仅原生客户端通道)。
func sessionRespData(result *service.LoginResult, includeRefresh bool) gin.H {
	data := gin.H{
		"user":        toUserDTO(result.User),
		"accessToken": result.AccessToken,
	}
	// 应用密码会话不下发 refresh token(见 Login 的 ②-a 取舍),此时不要回传空串,
	// 避免客户端把一个无效凭证当成可刷新的会话。
	if includeRefresh && result.RefreshToken != "" {
		data["refreshToken"] = result.RefreshToken
	}
	return data
}

// redirectOAuthError 重定向到前端 OAuth 错误页。
func (h *AuthHandler) redirectOAuthError(c *gin.Context, msg string) {
	c.Redirect(http.StatusFound, h.cfg.HTTP.PublicURL+"/oauth/error?msg="+url.QueryEscape(msg))
}

// handleAuthError 统一处理认证服务返回的错误(委托 respondError 收口,
// 非 ApiError 的内部错误详情只写日志,对外返回通用文案)。
func handleAuthError(c *gin.Context, err error) {
	response.RespondError(c, err)
}

// toUserDTO 将 models.User 转换为 response.UserDTO。
func toUserDTO(u *models.User) response.UserDTO {
	dto := response.UserDTO{
		ID:         strconv.FormatInt(u.ID, 10),
		Username:   u.Username,
		Role:       u.Role,
		Status:     int(u.Status),
		UsedBytes:  u.UsedBytes,
		QuotaBytes: u.QuotaBytes,
	}
	if u.Nickname != nil {
		dto.Nickname = *u.Nickname
	}
	if u.Avatar != nil {
		dto.Avatar = *u.Avatar
	}
	if u.Email != nil {
		dto.Email = *u.Email
	}
	return dto
}

// toAppPasswordDTO 将 models.AppPassword 转换为 response.AppPasswordDTO。
func toAppPasswordDTO(ap *models.AppPassword) response.AppPasswordDTO {
	dto := response.AppPasswordDTO{
		ID:        strconv.FormatInt(ap.ID, 10),
		Name:      ap.Name,
		CreatedAt: ap.CreatedAt.Format(time.RFC3339),
	}
	if ap.LastUsedAt != nil {
		dto.LastUsed = ap.LastUsedAt.Format(time.RFC3339)
	}
	dto.ReadOnly = ap.ReadOnly
	dto.Scope = ap.Scope
	dto.PathPrefix = ap.PathPrefix
	if ap.ExpiresAt != nil {
		dto.ExpiresAt = ap.ExpiresAt.Format(time.RFC3339)
	}
	return dto
}

// toExternalIdentityDTO 将 models.ExternalIdentity 转换为 response.ExternalIdentityDTO。
func toExternalIdentityDTO(ei *models.ExternalIdentity) response.ExternalIdentityDTO {
	return response.ExternalIdentityDTO{
		ID:         strconv.FormatInt(ei.ID, 10),
		Provider:   ei.Provider,
		ExternalID: ei.ExternalID,
		CreatedAt:  ei.CreatedAt.Format(time.RFC3339),
	}
}

// ============================================================================
// WebDAV 信息
// ============================================================================

// GetWebDAVInfo 返回当前用户的 WebDAV 挂载地址和用户名。
// GET /webdav/info
func (h *AuthHandler) GetWebDAVInfo(c *gin.Context) {
	userID := middleware.GetUserID(c)
	if userID == 0 {
		c.JSON(http.StatusUnauthorized, response.Fail(response.ErrCodeUnauthorized, "未登录"))
		return
	}

	user, _, err := h.svc.GetMe(c.Request.Context(), userID)
	if err != nil {
		handleAuthError(c, err)
		return
	}

	// 构造 WebDAV 挂载地址: {PublicURL}{WebDAVPrefix}/{username}
	publicURL := h.cfg.HTTP.PublicURL
	if publicURL == "" {
		publicURL = "http://localhost:8080"
	}
	prefix := h.cfg.WebDAV.Prefix
	if prefix == "" {
		prefix = "/dav"
	}
	webdavURL := strings.TrimRight(publicURL, "/") + prefix + "/" + user.Username

	c.JSON(http.StatusOK, response.OK(response.WebDAVInfoDTO{
		URL:      webdavURL,
		Username: user.Username,
	}))
}
