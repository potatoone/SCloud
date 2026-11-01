// Package handler 的用户自定义应用 HTTP handler。
//
// 对应 API 路由(挂载于 /user/apps,需 auth 中间件):
//   - GET    /user/apps        列表(按 sort_order)
//   - POST   /user/apps        新建
//   - PATCH  /user/apps/:id    修改
//   - DELETE /user/apps/:id    删除
//   - PUT    /user/apps/order  批量排序
//
// 路由注册不在本任务内(由 BE-WIRE 在 routes.go 收口),
// 本文件导出 Register 方法供路由注册调用。
package handler

import (
	"net/http"

	"github.com/gin-gonic/gin"

	"scloud/internal/http/middleware"
	"scloud/internal/http/request"
	"scloud/internal/http/response"
	"scloud/internal/models"
	"scloud/internal/service"
)

// UserAppHandler 用户自定义应用 HTTP handler。
type UserAppHandler struct {
	svc *service.UserAppService
}

// NewUserAppHandler 创建 UserAppHandler 实例。
func NewUserAppHandler(svc *service.UserAppService) *UserAppHandler {
	return &UserAppHandler{svc: svc}
}

// Register 在指定路由组上注册用户应用路由。
// 调用方应确保路由组已挂载 auth 中间件。
func (h *UserAppHandler) Register(rg *gin.RouterGroup) {
	rg.GET("/user/apps", h.List)
	rg.POST("/user/apps", h.Create)
	rg.PUT("/user/apps/order", h.Reorder)
	rg.PATCH("/user/apps/:id", h.Update)
	rg.DELETE("/user/apps/:id", h.Delete)
}

// List 列出当前用户的自定义应用。
// GET /user/apps
func (h *UserAppHandler) List(c *gin.Context) {
	userID := middleware.GetUserID(c)
	if userID == 0 {
		c.JSON(http.StatusUnauthorized, response.Fail(response.ErrCodeUnauthorized, "未登录"))
		return
	}

	apps, err := h.svc.List(c.Request.Context(), userID)
	if err != nil {
		handleUserAppError(c, err)
		return
	}

	dtos := make([]response.UserAppDTO, 0, len(apps))
	for _, app := range apps {
		dtos = append(dtos, toUserAppDTO(app))
	}
	c.JSON(http.StatusOK, response.OK(dtos))
}

// Create 创建用户自定义应用。
// POST /user/apps
func (h *UserAppHandler) Create(c *gin.Context) {
	userID := middleware.GetUserID(c)
	if userID == 0 {
		c.JSON(http.StatusUnauthorized, response.Fail(response.ErrCodeUnauthorized, "未登录"))
		return
	}

	var req request.CreateUserAppReq
	if err := response.BindJSON(c, &req); err != nil {
		return
	}

	app, err := h.svc.Create(c.Request.Context(), userID, service.CreateUserAppInput{
		Name:          req.Name,
		Icon:          req.Icon,
		URL:           req.URL,
		EnableFileAPI: req.EnableFileAPI,
	})
	if err != nil {
		handleUserAppError(c, err)
		return
	}

	c.JSON(http.StatusOK, response.OK(toUserAppDTO(app)))
}

// Update 修改用户自定义应用。
// PATCH /user/apps/:id
func (h *UserAppHandler) Update(c *gin.Context) {
	userID := middleware.GetUserID(c)
	if userID == 0 {
		c.JSON(http.StatusUnauthorized, response.Fail(response.ErrCodeUnauthorized, "未登录"))
		return
	}

	appID := c.Param("id")
	if appID == "" {
		c.JSON(http.StatusBadRequest, response.Fail(response.ErrCodeParamMissing, "id 缺失"))
		return
	}

	var req request.UpdateUserAppReq
	if err := response.BindJSON(c, &req); err != nil {
		return
	}

	app, err := h.svc.Update(c.Request.Context(), userID, appID, service.UpdateUserAppInput{
		Name:          req.Name,
		Icon:          req.Icon,
		URL:           req.URL,
		EnableFileAPI: req.EnableFileAPI,
	})
	if err != nil {
		handleUserAppError(c, err)
		return
	}

	c.JSON(http.StatusOK, response.OK(toUserAppDTO(app)))
}

// Delete 删除用户自定义应用。
// DELETE /user/apps/:id
func (h *UserAppHandler) Delete(c *gin.Context) {
	userID := middleware.GetUserID(c)
	if userID == 0 {
		c.JSON(http.StatusUnauthorized, response.Fail(response.ErrCodeUnauthorized, "未登录"))
		return
	}

	appID := c.Param("id")
	if appID == "" {
		c.JSON(http.StatusBadRequest, response.Fail(response.ErrCodeParamMissing, "id 缺失"))
		return
	}

	if err := h.svc.Delete(c.Request.Context(), userID, appID); err != nil {
		handleUserAppError(c, err)
		return
	}

	c.JSON(http.StatusOK, response.OK(nil))
}

// Reorder 批量排序用户自定义应用。
// PUT /user/apps/order
func (h *UserAppHandler) Reorder(c *gin.Context) {
	userID := middleware.GetUserID(c)
	if userID == 0 {
		c.JSON(http.StatusUnauthorized, response.Fail(response.ErrCodeUnauthorized, "未登录"))
		return
	}

	var req request.ReorderUserAppsReq
	if err := response.BindJSON(c, &req); err != nil {
		return
	}

	if err := h.svc.Reorder(c.Request.Context(), userID, req.IDs); err != nil {
		handleUserAppError(c, err)
		return
	}

	c.JSON(http.StatusOK, response.OK(nil))
}

// ============================================================================
// 辅助函数
// ============================================================================

// handleUserAppError 统一处理用户应用服务返回的错误(委托 respondError 收口,
// 非 ApiError 的内部错误详情只写日志,对外返回通用文案)。
func handleUserAppError(c *gin.Context, err error) {
	response.RespondError(c, err)
}

// toUserAppDTO 将 models.UserApp 转换为 response.UserAppDTO。
func toUserAppDTO(app *models.UserApp) response.UserAppDTO {
	return response.UserAppDTO{
		ID:            app.ID,
		Name:          app.Name,
		Icon:          app.Icon,
		URL:           app.URL,
		EnableFileAPI: app.EnableFileAPI,
		SortOrder:     app.SortOrder,
	}
}
