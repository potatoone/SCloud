// Package handler 的回收站模块 HTTP handler。
//
// recycle_handler.go 对应路由:
//   - GET    /trash           列表
//   - POST   /trash/restore   还原 { ids }
//   - DELETE /trash/:id       彻底删除
package handler

import (
	"net/http"
	"strconv"
	"time"

	"github.com/gin-gonic/gin"

	"scloud/internal/http/request"
	"scloud/internal/http/response"
	"scloud/internal/repository"
	"scloud/internal/service"
)

// trashRestoreReq 还原请求 DTO(内联定义,避免修改 request 包)。
// IDs 使用 string 数组接收,避免 JS Number 精度丢失(Snowflake ID 超过 2^53)。
type trashRestoreReq struct {
	IDs []string `json:"ids" binding:"required,min=1,dive,required"`
}

// RecycleHandler 回收站模块 HTTP handler。
type RecycleHandler struct {
	svc *service.RecycleService
}

// NewRecycleHandler 创建 RecycleHandler 实例。
func NewRecycleHandler(svc *service.RecycleService) *RecycleHandler {
	return &RecycleHandler{svc: svc}
}

// List 回收站列表。GET /trash?page=&pageSize=
func (h *RecycleHandler) List(c *gin.Context) {
	user := currentUser(c)
	if user == nil {
		c.JSON(http.StatusUnauthorized, response.Fail(response.ErrCodeUnauthorized, "未登录"))
		return
	}

	var req request.TrashListReq
	if err := c.ShouldBindQuery(&req); err != nil {
		response.RespondParamError(c, err)
		return
	}

	opts := repository.ListOptions{
		Page:     req.Page,
		PageSize: req.PageSize,
		Sort:     req.Sort,
	}
	result, err := h.svc.List(c.Request.Context(), user, opts)
	if err != nil {
		handleFileError(c, err)
		return
	}

	items := make([]response.TrashItemDTO, 0, len(result.Items))
	for _, item := range result.Items {
		dto := response.TrashItemDTO{
			ID:        strconv.FormatInt(item.Recycle.ID, 10),
			Path:      item.Recycle.Path,
			Name:      item.NodeName,
			IsDir:     item.IsDir,
			Size:      item.Size,
			DeletedAt: item.Recycle.DeletedAt.Format(time.RFC3339),
		}
		if item.Recycle.ExpireAt != nil {
			dto.ExpireAt = item.Recycle.ExpireAt.Format(time.RFC3339)
		}
		items = append(items, dto)
	}

	c.JSON(http.StatusOK, response.OK(gin.H{
		"items": items,
		"total": result.Total,
	}))
}

// Restore 还原回收站项目。POST /trash/restore
func (h *RecycleHandler) Restore(c *gin.Context) {
	user := currentUser(c)
	if user == nil {
		c.JSON(http.StatusUnauthorized, response.Fail(response.ErrCodeUnauthorized, "未登录"))
		return
	}

	var req trashRestoreReq
	if err := response.BindJSON(c, &req); err != nil {
		return
	}

	// 将 string IDs 解析为 int64(Snowflake ID)
	ids := make([]int64, 0, len(req.IDs))
	for _, idStr := range req.IDs {
		id, err := strconv.ParseInt(idStr, 10, 64)
		if err != nil {
			c.JSON(http.StatusBadRequest, response.Fail(response.ErrCodeParamInvalid, "无效的 ID"))
			return
		}
		ids = append(ids, id)
	}

	if err := h.svc.Restore(c.Request.Context(), user, ids); err != nil {
		handleFileError(c, err)
		return
	}

	c.JSON(http.StatusOK, response.OK(nil))
}

// Purge 彻底删除回收站项目。DELETE /trash/:id
func (h *RecycleHandler) Purge(c *gin.Context) {
	user := currentUser(c)
	if user == nil {
		c.JSON(http.StatusUnauthorized, response.Fail(response.ErrCodeUnauthorized, "未登录"))
		return
	}

	idStr := c.Param("id")
	recycleID, err := strconv.ParseInt(idStr, 10, 64)
	if err != nil {
		c.JSON(http.StatusBadRequest, response.Fail(response.ErrCodeParamInvalid, "无效的回收站 ID"))
		return
	}

	if err := h.svc.Purge(c.Request.Context(), user, recycleID); err != nil {
		handleFileError(c, err)
		return
	}

	c.JSON(http.StatusOK, response.OK(nil))
}

// Empty 清空回收站。POST /trash/empty
func (h *RecycleHandler) Empty(c *gin.Context) {
	user := currentUser(c)
	if user == nil {
		c.JSON(http.StatusUnauthorized, response.Fail(response.ErrCodeUnauthorized, "未登录"))
		return
	}

	res, err := h.svc.Empty(c.Request.Context(), user)
	if err != nil {
		handleFileError(c, err)
		return
	}

	// count 保留(= 实际清理条数)以兼容旧前端；skipped/failed 让前端能如实提示，
	// 不再出现"返回 count=0 却弹回收站已清空"的情况。
	c.JSON(http.StatusOK, response.OK(gin.H{
		"count":   res.Purged,
		"purged":  res.Purged,
		"skipped": res.Skipped,
		"failed":  res.Failed,
	}))
}

// ============================================================================
// 管理端:全站回收站
//
// 与用户侧 /trash 的区别:列表不限属主/删除者;还原与彻底删除对任意条目放行
// (RecycleService.Restore / Purge 以 user.Role=="admin" 为放行条件,而非绕过
// 校验)——管理动作同样受服务层处置权口径约束,不另开旁路。
// ============================================================================

// adminTrashItemDTO 管理端回收站条目 DTO(含属主)。
type adminTrashItemDTO struct {
	ID        string `json:"id"`
	Path      string `json:"path"`
	Name      string `json:"name"`
	IsDir     bool   `json:"isDir"`
	Size      int64  `json:"size"`
	OwnerID   string `json:"ownerId"`
	OwnerName string `json:"ownerName"`
	DeletedAt string `json:"deletedAt"`
	ExpireAt  string `json:"expireAt,omitempty"`
}

// AdminList 全站回收站列表。GET /admin/recycle?page=&pageSize=&keyword=
func (h *RecycleHandler) AdminList(c *gin.Context) {
	page, _ := strconv.Atoi(c.DefaultQuery("page", "1"))
	pageSize, _ := strconv.Atoi(c.DefaultQuery("pageSize", "50"))
	keyword := c.Query("keyword")

	result, err := h.svc.AdminList(c.Request.Context(), keyword, repository.ListOptions{
		Page:     page,
		PageSize: pageSize,
	})
	if err != nil {
		handleAdminError(c, err)
		return
	}

	items := make([]adminTrashItemDTO, 0, len(result.Items))
	for _, item := range result.Items {
		dto := adminTrashItemDTO{
			ID:        strconv.FormatInt(item.Recycle.ID, 10),
			Path:      item.Recycle.Path,
			Name:      item.NodeName,
			IsDir:     item.IsDir,
			Size:      item.Size,
			OwnerID:   strconv.FormatInt(item.Recycle.OwnerID, 10),
			OwnerName: item.OwnerName,
			DeletedAt: item.Recycle.DeletedAt.Format(time.RFC3339),
		}
		if item.Recycle.ExpireAt != nil {
			dto.ExpireAt = item.Recycle.ExpireAt.Format(time.RFC3339)
		}
		items = append(items, dto)
	}

	c.JSON(http.StatusOK, response.OK(gin.H{
		"items": items,
		"total": result.Total,
	}))
}

// AdminRestore 还原全站任意回收项。POST /admin/recycle/restore { ids }
func (h *RecycleHandler) AdminRestore(c *gin.Context) {
	user := currentUser(c)
	if user == nil {
		c.JSON(http.StatusUnauthorized, response.Fail(response.ErrCodeUnauthorized, "未登录"))
		return
	}

	var req trashRestoreReq
	if err := response.BindJSON(c, &req); err != nil {
		return
	}

	ids := make([]int64, 0, len(req.IDs))
	for _, idStr := range req.IDs {
		id, err := strconv.ParseInt(idStr, 10, 64)
		if err != nil {
			c.JSON(http.StatusBadRequest, response.Fail(response.ErrCodeParamInvalid, "无效的 ID"))
			return
		}
		ids = append(ids, id)
	}

	if err := h.svc.Restore(c.Request.Context(), user, ids); err != nil {
		handleAdminError(c, err)
		return
	}
	c.JSON(http.StatusOK, response.OK(nil))
}

// AdminPurge 彻底删除全站任意回收项。DELETE /admin/recycle/:id
func (h *RecycleHandler) AdminPurge(c *gin.Context) {
	user := currentUser(c)
	if user == nil {
		c.JSON(http.StatusUnauthorized, response.Fail(response.ErrCodeUnauthorized, "未登录"))
		return
	}

	recycleID, err := strconv.ParseInt(c.Param("id"), 10, 64)
	if err != nil {
		c.JSON(http.StatusBadRequest, response.Fail(response.ErrCodeParamInvalid, "无效的回收站 ID"))
		return
	}

	if err := h.svc.Purge(c.Request.Context(), user, recycleID); err != nil {
		handleAdminError(c, err)
		return
	}
	c.JSON(http.StatusOK, response.OK(nil))
}
