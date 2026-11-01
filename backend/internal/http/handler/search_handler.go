// Package handler 的搜索模块 HTTP handler。
//
// search_handler.go 对应路由:
//   - GET /search?q=&type=&from=&to=&page=&pageSize= 全文检索
package handler

import (
	"net/http"
	"time"

	"github.com/gin-gonic/gin"

	"scloud/internal/http/response"
	"scloud/internal/service"
)

// SearchHandler 搜索模块 HTTP handler。
type SearchHandler struct {
	svc *service.SearchService
}

// NewSearchHandler 创建 SearchHandler 实例。
func NewSearchHandler(svc *service.SearchService) *SearchHandler {
	return &SearchHandler{svc: svc}
}

// searchQuery 搜索请求的查询参数(内联定义,避免修改 request 包)。
type searchQuery struct {
	Q        string `form:"q" binding:"required"`
	Type     string `form:"type"`                // file / dir,空=全部
	From     string `form:"from"`                // 更新时间范围:起始(RFC3339)
	To       string `form:"to"`                  // 更新时间范围:结束(RFC3339)
	MinSize  int64  `form:"minSize"`             // 最小文件大小
	MaxSize  int64  `form:"maxSize"`             // 最大文件大小
	Ext      string `form:"ext"`                 // 扩展名过滤
	OwnerID  int64  `form:"ownerId"`             // 所有者 ID 过滤
	Page     int    `form:"page,default=1"`      // 页码
	PageSize int    `form:"pageSize,default=50"` // 每页条数
}

// Search 全文检索。GET /search?q=&type=&from=&to=&page=
func (h *SearchHandler) Search(c *gin.Context) {
	user := currentUser(c)
	if user == nil {
		c.JSON(http.StatusUnauthorized, response.Fail(response.ErrCodeUnauthorized, "未登录"))
		return
	}

	var req searchQuery
	if err := c.ShouldBindQuery(&req); err != nil {
		response.RespondParamError(c, err)
		return
	}

	// 构造搜索请求
	searchReq := service.SearchReq{
		Q:        req.Q,
		Type:     req.Type,
		MinSize:  req.MinSize,
		MaxSize:  req.MaxSize,
		Ext:      req.Ext,
		OwnerID:  req.OwnerID,
		UserID:   user.UserID,
		IsAdmin:  user.Role == "admin",
		Page:     req.Page,
		PageSize: req.PageSize,
	}

	// 权限强制:非 admin 忽略请求参数中的 ownerId,只能搜索自己的文件
	if !searchReq.IsAdmin {
		searchReq.OwnerID = user.UserID
	}

	// 解析时间范围:非法格式直接返回 400,不再静默忽略(避免用户误以为已生效)。
	if req.From != "" {
		t, err := time.Parse(time.RFC3339, req.From)
		if err != nil {
			c.JSON(http.StatusBadRequest, response.Fail(response.ErrCodeParamInvalid, "from 需为 RFC3339 时间格式"))
			return
		}
		searchReq.From = t
	}
	if req.To != "" {
		t, err := time.Parse(time.RFC3339, req.To)
		if err != nil {
			c.JSON(http.StatusBadRequest, response.Fail(response.ErrCodeParamInvalid, "to 需为 RFC3339 时间格式"))
			return
		}
		searchReq.To = t
	}

	result, err := h.svc.Search(c.Request.Context(), searchReq)
	if err != nil {
		handleFileError(c, err)
		return
	}

	// 构造响应 DTO
	items := make([]response.FileNodeDTO, 0, len(result.Items))
	for _, item := range result.Items {
		if item.Node == nil {
			continue
		}
		dto := toFileNodeDTO(item.Node, service.PermRead)
		items = append(items, dto)
	}

	c.JSON(http.StatusOK, response.OK(gin.H{
		"items":    items,
		"total":    result.Total,
		"page":     result.Page,
		"pageSize": result.PageSize,
	}))
}
