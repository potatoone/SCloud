package handler

import (
	"net/http"

	"github.com/gin-gonic/gin"

	"scloud/internal/http/middleware"
	"scloud/internal/http/response"
	"scloud/internal/service"
)

// DownloadHandler 处理下载相关 HTTP 请求。
type DownloadHandler struct {
	svc *service.DownloadService
}

// NewDownloadHandler 创建下载 handler。
func NewDownloadHandler(svc *service.DownloadService) *DownloadHandler {
	return &DownloadHandler{svc: svc}
}

// RegisterRoutes 在指定路由组上注册普通下载端点。
// 分享下载(/s/:token/download)由 ShareHandler.ShareDownload 注册
// (支持 verify cookie 免密 + 错误脱敏;旧版 ShareDownload 已废弃移除)。
func (h *DownloadHandler) RegisterRoutes(rg *gin.RouterGroup) {
	rg.GET("/files/download", h.Download)
}

// Download 单文件(支持 Range)或目录 zip 下载。GET /files/download?path=&as=
func (h *DownloadHandler) Download(c *gin.Context) {
	p := c.Query("path")
	if p == "" {
		c.JSON(http.StatusBadRequest, response.Fail(response.ErrCodeParamMissing, "path 缺失"))
		return
	}
	as := c.Query("as")
	uid := middleware.GetUserID(c)
	if err := h.svc.Download(c.Request.Context(), uid, p, as, c.Writer, c.Request); err != nil {
		writeError(c.Writer, err)
	}
}

// ShareDownload 已移除:分享下载统一由 ShareHandler.ShareDownload 处理
// (cookie 免密 + ClientIP 审计 + 错误脱敏),本 handler 只保留登录态下载。
