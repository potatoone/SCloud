// Package handler 的个人资料与登录密码自助修改 handler。
//
// 对应 API 路由(挂载于 /user 前缀,需 RequireAuth):
//   - GET   /user/profile   当前用户资料(与 /auth/me 互补:只返回用户本体)
//   - PATCH /user/profile   更新昵称 / 邮箱 / 头像
//   - POST  /user/password  修改登录密码(校验原密码,吊销其它设备会话)
//
// 为什么单独成文件:这两个能力此前只有前端契约(web/src/lib/api/user.ts)
// 而没有后端实现,导致"修改密码"整块功能 404。WebDAV 应用密码仍走
// /auth/app-passwords(见 auth_handler.go),不在此重复实现。
package handler

import (
	"errors"
	"net/http"

	"github.com/gin-gonic/gin"

	"scloud/internal/http/middleware"
	"scloud/internal/http/request"
	"scloud/internal/http/response"
	"scloud/internal/service"
)

// UserProfileHandler 个人资料 / 密码自助修改 HTTP handler。
type UserProfileHandler struct {
	svc *service.AuthService
}

// NewUserProfileHandler 创建 UserProfileHandler 实例。
func NewUserProfileHandler(svc *service.AuthService) *UserProfileHandler {
	return &UserProfileHandler{svc: svc}
}

// Register 在指定路由组上注册个人资料相关路由。
// 调用方应确保路由组已挂载 auth 中间件。
func (h *UserProfileHandler) Register(rg *gin.RouterGroup) {
	rg.GET("/user/profile", h.GetProfile)
	rg.PATCH("/user/profile", h.UpdateProfile)
	rg.POST("/user/password", h.ChangePassword)
}

// GetProfile 获取当前用户资料。
// GET /user/profile
func (h *UserProfileHandler) GetProfile(c *gin.Context) {
	userID := middleware.GetUserID(c)
	if userID == 0 {
		c.JSON(http.StatusUnauthorized, response.Fail(response.ErrCodeUnauthorized, "未登录"))
		return
	}

	user, err := h.svc.GetProfile(c.Request.Context(), userID)
	if err != nil {
		handleAuthError(c, err)
		return
	}
	c.JSON(http.StatusOK, response.OK(toUserDTO(user)))
}

// UpdateProfile 更新当前用户的昵称 / 邮箱 / 头像。
// PATCH /user/profile
//
// 入参语义:字段缺省 = 不改动;显式 null 或空串 = 清空该字段
// (见 request.NullableString)。
func (h *UserProfileHandler) UpdateProfile(c *gin.Context) {
	userID := middleware.GetUserID(c)
	if userID == 0 {
		c.JSON(http.StatusUnauthorized, response.Fail(response.ErrCodeUnauthorized, "未登录"))
		return
	}

	var req request.UpdateProfileReq
	if err := response.BindJSON(c, &req); err != nil {
		return
	}

	in := service.ProfileUpdateInput{Nickname: req.Nickname}
	if req.Email.Set {
		in.Email = req.Email.Value
	}
	if req.Avatar.Set {
		in.Avatar = req.Avatar.Value
	}

	user, err := h.svc.UpdateProfile(c.Request.Context(), userID, in)
	if err != nil {
		handleAuthError(c, err)
		return
	}
	c.JSON(http.StatusOK, response.OK(toUserDTO(user)))
}

// ChangePassword 修改当前用户登录密码。
// POST /user/password
//
// 保留当前会话(不把操作者自己踢下线):从 cookie / X-Refresh-Token 头提取
// 本次请求所用的 refresh token,其余会话全部吊销。
//
// 错误映射(与 /auth/unlock 同一约定,避免误触前端的全局 401 会话路径):
//   - ErrOldPasswordWrong       → 403 + ErrCodeInvalidCredentials
//   - ErrPasswordChangeLocked   → 429
//   - 其余错误                  → 交给 handleAuthError 收口
func (h *UserProfileHandler) ChangePassword(c *gin.Context) {
	userID := middleware.GetUserID(c)
	if userID == 0 {
		c.JSON(http.StatusUnauthorized, response.Fail(response.ErrCodeUnauthorized, "未登录"))
		return
	}
	// 改密会吊销全部会话并影响账号本身,应用密码(挂载/同步用的受限凭证)不得发起。
	if middleware.IsAppPasswordSession(c) {
		c.JSON(http.StatusForbidden, response.Fail(response.ErrCodeNoPermission, "应用密码会话不能修改登录密码"))
		return
	}

	var req request.ChangePasswordReq
	if err := response.BindJSON(c, &req); err != nil {
		return
	}

	// 当前会话的 refresh token(Web 走 cookie,App 走头);取不到时不保留任何会话,
	// 方向上取更严格的一侧。
	keepSession, _ := extractRefreshToken(c, "")

	err := h.svc.ChangePassword(
		c.Request.Context(), userID,
		req.OldPassword, req.NewPassword, keepSession,
		c.ClientIP(), c.Request.UserAgent(),
	)
	switch {
	case err == nil:
		c.JSON(http.StatusOK, response.OK(nil))
	case errors.Is(err, service.ErrOldPasswordWrong):
		c.JSON(http.StatusForbidden,
			response.Fail(response.ErrCodeInvalidCredentials, "原密码错误"))
	case errors.Is(err, service.ErrPasswordChangeLocked):
		// 同上:HTTP 429 配业务码 4005,避免"被锁定"被当成"参数错误"。
		c.JSON(http.StatusTooManyRequests,
			response.Fail(response.ErrCodeTooManyRequests, response.ErrTooManyRequests.Message))
	default:
		handleAuthError(c, err)
	}
}
