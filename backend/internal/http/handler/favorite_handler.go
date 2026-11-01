// Package handler 的收藏模块 HTTP handler。
//
// favorite_handler.go 对应路由:
//   - POST   /favorites         收藏 { path }
//   - GET    /favorites         列表
//   - DELETE /favorites/:nodeId  取消收藏
package handler

import (
	"net/http"
	"strconv"
	"time"

	"github.com/gin-gonic/gin"

	"scloud/internal/http/response"
	"scloud/internal/repository"
	"scloud/internal/service"
)

// favoriteAddReq 收藏请求 DTO(内联定义,避免修改 request 包)。
type favoriteAddReq struct {
	Path string `json:"path" binding:"required"`
}

// favoriteListReq 收藏列表请求 DTO(收藏列表不需要 path 参数)。
type favoriteListReq struct {
	Page     int    `form:"page,default=1" binding:"min=1"`
	PageSize int    `form:"pageSize,default=50" binding:"min=1,max=500"`
	Sort     string `form:"sort,default=name"`
}

// FavoriteHandler 收藏模块 HTTP handler。
type FavoriteHandler struct {
	svc *service.FavoriteService
}

// NewFavoriteHandler 创建 FavoriteHandler 实例。
func NewFavoriteHandler(svc *service.FavoriteService) *FavoriteHandler {
	return &FavoriteHandler{svc: svc}
}

// Add 收藏文件/目录。POST /favorites
func (h *FavoriteHandler) Add(c *gin.Context) {
	user := currentUser(c)
	if user == nil {
		c.JSON(http.StatusUnauthorized, response.Fail(response.ErrCodeUnauthorized, "未登录"))
		return
	}

	var req favoriteAddReq
	if err := response.BindJSON(c, &req); err != nil {
		return
	}

	if err := h.svc.Add(c.Request.Context(), user, req.Path); err != nil {
		handleFileError(c, err)
		return
	}

	c.JSON(http.StatusOK, response.OK(nil))
}

// List 收藏列表。GET /favorites?page=&pageSize=
func (h *FavoriteHandler) List(c *gin.Context) {
	user := currentUser(c)
	if user == nil {
		c.JSON(http.StatusUnauthorized, response.Fail(response.ErrCodeUnauthorized, "未登录"))
		return
	}

	var req favoriteListReq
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

	items := make([]response.FavoriteDTO, 0, len(result.Items))
	for _, item := range result.Items {
		dto := response.FavoriteDTO{
			NodeID:    strconv.FormatInt(item.Favorite.NodeID, 10),
			CreatedAt: item.Favorite.CreatedAt.Format(time.RFC3339),
		}
		if item.Node != nil {
			dto.Path = item.Node.Path
			dto.Name = item.Node.Name
			dto.IsDir = item.Node.IsDir
		}
		items = append(items, dto)
	}

	c.JSON(http.StatusOK, response.OK(gin.H{
		"items": items,
		"total": result.Total,
	}))
}

// Remove 取消收藏。DELETE /favorites?path=<path>
// 支持通过 path 查询参数定位收藏记录(前端使用路径操作)。
func (h *FavoriteHandler) Remove(c *gin.Context) {
	user := currentUser(c)
	if user == nil {
		c.JSON(http.StatusUnauthorized, response.Fail(response.ErrCodeUnauthorized, "未登录"))
		return
	}

	path := c.Query("path")
	if path == "" {
		// 回退:尝试 URL 路径参数 :nodeId(兼容旧接口)
		nodeIDStr := c.Param("nodeId")
		nodeID, err := strconv.ParseInt(nodeIDStr, 10, 64)
		if err != nil {
			c.JSON(http.StatusBadRequest, response.Fail(response.ErrCodeParamInvalid, "缺少 path 参数或 nodeId"))
			return
		}
		if err := h.svc.Remove(c.Request.Context(), user, nodeID); err != nil {
			handleFileError(c, err)
			return
		}
		c.JSON(http.StatusOK, response.OK(nil))
		return
	}

	if err := h.svc.RemoveByPath(c.Request.Context(), user, path); err != nil {
		handleFileError(c, err)
		return
	}

	c.JSON(http.StatusOK, response.OK(nil))
}
