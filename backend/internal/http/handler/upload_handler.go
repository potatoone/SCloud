// Package handler 实现上传与下载的 HTTP handler,使用 gin 框架。
//
// upload_handler.go 对应文档 docs/features/upload.md,提供
// /upload/init、/upload/chunk、/upload/complete、/upload/status、/upload/abort 端点。
package handler

import (
	"net/http"
	"strconv"

	"github.com/gin-gonic/gin"

	"scloud/internal/http/middleware"
	"scloud/internal/http/request"
	"scloud/internal/http/response"
	"scloud/internal/service"
)

// UploadHandler 处理上传相关 HTTP 请求。
type UploadHandler struct {
	svc *service.UploadService
}

// NewUploadHandler 创建上传 handler。
func NewUploadHandler(svc *service.UploadService) *UploadHandler {
	return &UploadHandler{svc: svc}
}

// RegisterRoutes 在指定路由组上注册上传端点。
func (h *UploadHandler) RegisterRoutes(rg *gin.RouterGroup) {
	rg.POST("/upload/init", h.Init)
	rg.POST("/upload/chunk", h.Chunk)
	rg.POST("/upload/complete", h.Complete)
	rg.GET("/upload/status", h.Status)
	rg.POST("/upload/abort", h.Abort)
}

// Init 初始化上传 / 秒传检查。POST /upload/init
func (h *UploadHandler) Init(c *gin.Context) {
	var req request.UploadInitReq
	if err := response.BindJSON(c, &req); err != nil {
		return
	}
	uid := middleware.GetUserID(c)
	res, err := h.svc.Init(c.Request.Context(), uid, service.UploadInitParams{
		Path:   req.Path,
		Name:   req.Name,
		Size:   req.Size,
		Sha256: req.Sha256,
		Mtime:  req.Mtime,
	})
	if err != nil {
		writeError(c.Writer, err)
		return
	}
	if res.Instant {
		c.JSON(http.StatusOK, response.OK(response.UploadInstantResultDTO{
			Instant: true,
			Node:    service.NodeToDTO(res.Node, service.OwnerPerms),
		}))
		return
	}
	c.JSON(http.StatusOK, response.OK(response.UploadInitResultDTO{
		UploadID:  res.UploadID,
		Uploaded:  res.Uploaded,
		ChunkSize: res.ChunkSize,
	}))
}

// Chunk 分片上传。POST /upload/chunk(multipart/form-data)
func (h *UploadHandler) Chunk(c *gin.Context) {
	uploadID := c.PostForm("uploadId")
	if uploadID == "" {
		c.JSON(http.StatusBadRequest, response.Fail(response.ErrCodeParamMissing, "uploadId 缺失"))
		return
	}
	index, err := strconv.Atoi(c.PostForm("index"))
	if err != nil || index < 0 {
		c.JSON(http.StatusBadRequest, response.Fail(response.ErrCodeParamInvalid, "index 必须为非负整数"))
		return
	}
	total, err := strconv.Atoi(c.PostForm("total"))
	if err != nil || total < 1 {
		c.JSON(http.StatusBadRequest, response.Fail(response.ErrCodeParamInvalid, "total 必须为正整数"))
		return
	}

	file, err := c.FormFile("chunk")
	if err != nil {
		c.JSON(http.StatusBadRequest, response.Fail(response.ErrCodeParamMissing, "chunk 文件缺失"))
		return
	}
	f, err := file.Open()
	if err != nil {
		writeError(c.Writer, response.ErrStorageWriteFail)
		return
	}
	defer f.Close()

	uid := middleware.GetUserID(c)
	res, err := h.svc.Chunk(c.Request.Context(), service.UploadChunkParams{
		UserID:   uid,
		UploadID: uploadID,
		Index:    index,
		Total:    total,
		Chunk:    f,
		Size:     file.Size,
	})
	if err != nil {
		writeError(c.Writer, err)
		return
	}
	c.JSON(http.StatusOK, response.OK(response.UploadChunkResultDTO{
		Index:    res.Index,
		Uploaded: res.Uploaded,
	}))
}

// Complete 合并分片。POST /upload/complete
func (h *UploadHandler) Complete(c *gin.Context) {
	var req request.UploadCompleteReq
	if err := response.BindJSON(c, &req); err != nil {
		return
	}
	uid := middleware.GetUserID(c)
	node, err := h.svc.Complete(c.Request.Context(), uid, service.UploadCompleteParams{
		UploadID: req.UploadID,
		Path:     req.Path,
		Name:     req.Name,
		Sha256:   req.Sha256,
	})
	if err != nil {
		writeError(c.Writer, err)
		return
	}
	c.JSON(http.StatusOK, response.OK(response.UploadCompleteResultDTO{
		Node: service.NodeToDTO(node, service.OwnerPerms),
	}))
}

// Status 查询已上传分片。GET /upload/status?uploadId=
func (h *UploadHandler) Status(c *gin.Context) {
	uploadID := c.Query("uploadId")
	if uploadID == "" {
		c.JSON(http.StatusBadRequest, response.Fail(response.ErrCodeParamMissing, "uploadId 缺失"))
		return
	}
	uid := middleware.GetUserID(c)
	uploaded, err := h.svc.Status(c.Request.Context(), uid, uploadID)
	if err != nil {
		writeError(c.Writer, err)
		return
	}
	c.JSON(http.StatusOK, response.OK(response.UploadStatusResultDTO{
		UploadID: uploadID,
		Uploaded: uploaded,
	}))
}

// Abort 取消并清理临时分片。POST /upload/abort
func (h *UploadHandler) Abort(c *gin.Context) {
	var req request.UploadAbortReq
	if err := response.BindJSON(c, &req); err != nil {
		return
	}
	uid := middleware.GetUserID(c)
	if err := h.svc.Abort(c.Request.Context(), uid, req.UploadID); err != nil {
		writeError(c.Writer, err)
		return
	}
	c.JSON(http.StatusOK, response.OK(nil))
}

// ============================================================================
// 包内共享辅助函数(供 download_handler.go 复用)
// ============================================================================

// (writeError 定义见 preview_handler.go,接受 http.ResponseWriter)
