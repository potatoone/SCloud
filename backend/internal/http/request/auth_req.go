// Package request 定义 HTTP 请求 DTO,带 Gin binding 验证标签。
// 字段与 API 文档(docs/api/README.md)严格对应。
package request

import (
	"regexp"
	"strings"
)

// usernameRegexp 用户名白名单:字母、数字、下划线、连字符,长度 3-64。
var usernameRegexp = regexp.MustCompile(`^[A-Za-z0-9_-]{3,64}$`)

// reservedUsernames 保留用户名(大小写不敏感),与 service 层保持一致。
var reservedUsernames = map[string]struct{}{
	"home":   {},
	"shared": {},
	"trash":  {},
	"admin":  {},
}

// ValidateUsername 校验用户名格式与保留名(注册/OAuth 建号统一规则)。
func ValidateUsername(username string) bool {
	if !usernameRegexp.MatchString(username) {
		return false
	}
	if _, reserved := reservedUsernames[strings.ToLower(username)]; reserved {
		return false
	}
	return true
}

// LoginReq 登录请求。
// POST /auth/login
type LoginReq struct {
	Username string `json:"username" binding:"required,min=3,max=64"`
	Password string `json:"password" binding:"required,min=6,max=128"`
}

// RegisterReq 注册请求(EnableRegister=false 时返回 403)。
// POST /auth/register
type RegisterReq struct {
	Username string `json:"username" binding:"required,min=3,max=64"`
	Password string `json:"password" binding:"required,min=8,max=128"`
	Email    string `json:"email" binding:"required,email,max=128"`
}

// RefreshReq 刷新 access token 请求。
// refresh token 优先从 httpOnly cookie 获取(Web);原生 App 不持 cookie,
// 可改用 X-Refresh-Token 请求头,请求体 refreshToken 为兜底通道。
// Web 端请求体为空,绑定失败属正常情况。
// POST /auth/refresh
type RefreshReq struct {
	RefreshToken string `json:"refreshToken"`
}

// ForgotPasswordReq 忘记密码请求(发送验证码)。
// POST /auth/forgot-password
type ForgotPasswordReq struct {
	Username string `json:"username" binding:"required,min=3,max=64"`
}

// ResetPasswordReq 重置密码请求。
// POST /auth/reset-password
type ResetPasswordReq struct {
	Username    string `json:"username" binding:"required,min=3,max=64"`
	Code        string `json:"code" binding:"required,len=6"`
	NewPassword string `json:"newPassword" binding:"required,min=8,max=128"`
}

// OAuthBindReq 已登录用户绑定第三方身份请求。
// POST /auth/oauth/bind
type OAuthBindReq struct {
	Provider string `json:"provider" binding:"required"` // github/google/oidc 等 OAuth 提供商 ID
	Code     string `json:"code" binding:"required"`     // IdP 授权码
}
