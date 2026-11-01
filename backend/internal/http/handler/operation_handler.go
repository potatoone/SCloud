// Package handler 的文件操作 HTTP handler。
//
// operation_handler.go 对应路由:
//   - POST /files/mkdir   新建目录
//   - POST /files/rename  重命名
//   - POST /files/copy    复制
//   - POST /files/move    移动
//   - POST /files/delete  删除(进回收站)
//   - POST /files/zip     压缩
//   - POST /files/unzip   解压
package handler

import (
	"net/http"
	"strconv"
	"strings"

	"github.com/gin-gonic/gin"

	"scloud/internal/http/request"
	"scloud/internal/http/response"
	pathpkg "scloud/internal/pkg/path"
	"scloud/internal/service"
)

// OperationHandler 文件操作 HTTP handler。
type OperationHandler struct {
	svc *service.OperationService
}

// NewOperationHandler 创建 OperationHandler 实例。
func NewOperationHandler(svc *service.OperationService) *OperationHandler {
	return &OperationHandler{svc: svc}
}

// ============================================================================
// POST /files/rename — 重命名
// ============================================================================

// Rename 重命名文件/目录。
func (h *OperationHandler) Rename(c *gin.Context) {
	user := currentUser(c)
	if user == nil {
		c.JSON(http.StatusUnauthorized, response.Fail(response.ErrCodeUnauthorized, "未登录"))
		return
	}

	var req request.RenameReq
	if err := response.BindJSON(c, &req); err != nil {
		return
	}

	node, err := h.svc.Rename(c.Request.Context(), user, req.Path, req.Name)
	if err != nil {
		handleFileError(c, err)
		return
	}

	// 重命名后权限掩码需要重新计算,这里返回读位
	c.JSON(http.StatusOK, response.OK(toFileNodeDTO(node, service.PermRead|service.PermWrite)))
}

// ============================================================================
// POST /files/copy — 复制
// ============================================================================

// Copy 复制文件/目录。
func (h *OperationHandler) Copy(c *gin.Context) {
	user := currentUser(c)
	if user == nil {
		c.JSON(http.StatusUnauthorized, response.Fail(response.ErrCodeUnauthorized, "未登录"))
		return
	}

	var req request.CopyReq
	if err := response.BindJSON(c, &req); err != nil {
		return
	}

	if err := h.svc.Copy(c.Request.Context(), user, req.SrcPaths, req.DstPath); err != nil {
		handleFileError(c, err)
		return
	}

	c.JSON(http.StatusOK, response.OK(nil))
}

// ============================================================================
// POST /files/move — 移动
// ============================================================================

// Move 移动文件/目录。
func (h *OperationHandler) Move(c *gin.Context) {
	user := currentUser(c)
	if user == nil {
		c.JSON(http.StatusUnauthorized, response.Fail(response.ErrCodeUnauthorized, "未登录"))
		return
	}

	var req request.MoveReq
	if err := response.BindJSON(c, &req); err != nil {
		return
	}

	if err := h.svc.Move(c.Request.Context(), user, req.SrcPaths, req.DstPath); err != nil {
		handleFileError(c, err)
		return
	}

	c.JSON(http.StatusOK, response.OK(nil))
}

// ============================================================================
// POST /files/delete — 删除(进回收站)
// ============================================================================

// Delete 软删除文件/目录(进回收站)。
func (h *OperationHandler) Delete(c *gin.Context) {
	user := currentUser(c)
	if user == nil {
		c.JSON(http.StatusUnauthorized, response.Fail(response.ErrCodeUnauthorized, "未登录"))
		return
	}

	var req request.DeleteReq
	if err := response.BindJSON(c, &req); err != nil {
		return
	}

	// 保护用户配置文件夹 .SCloud-Config 不可删除
	for _, p := range req.Paths {
		normalized := pathpkg.Normalize(p)
		if strings.HasSuffix(normalized, "/.SCloud-Config") || normalized == "/.SCloud-Config" {
			c.JSON(http.StatusForbidden, response.Fail(response.ErrCodeNoPermission, "系统配置文件夹不可删除"))
			return
		}
	}

	if err := h.svc.Delete(c.Request.Context(), user, req.Paths); err != nil {
		handleFileError(c, err)
		return
	}

	c.JSON(http.StatusOK, response.OK(nil))
}

// ============================================================================
// POST /files/zip — 压缩
// ============================================================================

// Zip 压缩文件/目录。
func (h *OperationHandler) Zip(c *gin.Context) {
	user := currentUser(c)
	if user == nil {
		c.JSON(http.StatusUnauthorized, response.Fail(response.ErrCodeUnauthorized, "未登录"))
		return
	}

	var req request.ZipReq
	if err := response.BindJSON(c, &req); err != nil {
		return
	}

	node, err := h.svc.Zip(c.Request.Context(), user, req.Paths, req.DstName)
	if err != nil {
		handleFileError(c, err)
		return
	}

	c.JSON(http.StatusOK, response.OK(toFileNodeDTO(node, service.PermRead|service.PermWrite|service.PermDelete)))
}

// ============================================================================
// POST /files/unzip — 解压
// ============================================================================

// Unzip 解压 zip 文件。
func (h *OperationHandler) Unzip(c *gin.Context) {
	user := currentUser(c)
	if user == nil {
		c.JSON(http.StatusUnauthorized, response.Fail(response.ErrCodeUnauthorized, "未登录"))
		return
	}

	var req request.UnzipReq
	if err := response.BindJSON(c, &req); err != nil {
		return
	}

	// dstPath 为空时默认解压到 zip 文件所在目录
	dstPath := req.DstPath
	if dstPath == "" {
		dstPath = pathpkg.Dir(req.Path)
	}

	if err := h.svc.Unzip(c.Request.Context(), user, req.Path, dstPath); err != nil {
		handleFileError(c, err)
		return
	}

	c.JSON(http.StatusOK, response.OK(nil))
}

// ============================================================================
// 版本历史:列表与回滚(R4 P1-3)
// ============================================================================

// ListVersions GET /files/versions?nodeId= — 列出某文件的历史版本。
func (h *OperationHandler) ListVersions(c *gin.Context) {
	user := currentUser(c)
	if user == nil {
		c.JSON(http.StatusUnauthorized, response.Fail(response.ErrCodeUnauthorized, "未登录"))
		return
	}
	nodeID, err := strconv.ParseInt(c.Query("nodeId"), 10, 64)
	if err != nil || nodeID <= 0 {
		c.JSON(http.StatusBadRequest, response.Fail(response.ErrCodeParamInvalid, "nodeId 无效"))
		return
	}

	versions, err := h.svc.ListVersions(c.Request.Context(), user, nodeID)
	if err != nil {
		handleFileError(c, err)
		return
	}
	c.JSON(http.StatusOK, response.OK(versions))
}

// RestoreVersion POST /files/versions/restore {versionId} — 回滚到指定历史版本。
func (h *OperationHandler) RestoreVersion(c *gin.Context) {
	user := currentUser(c)
	if user == nil {
		c.JSON(http.StatusUnauthorized, response.Fail(response.ErrCodeUnauthorized, "未登录"))
		return
	}
	var req struct {
		VersionID int64 `json:"versionId"`
	}
	if err := c.ShouldBindJSON(&req); err != nil || req.VersionID <= 0 {
		c.JSON(http.StatusBadRequest, response.Fail(response.ErrCodeParamInvalid, "versionId 无效"))
		return
	}

	node, err := h.svc.RestoreVersion(c.Request.Context(), user, req.VersionID)
	if err != nil {
		handleFileError(c, err)
		return
	}
	c.JSON(http.StatusOK, response.OK(toFileNodeDTO(node, service.PermRead|service.PermWrite)))
}
