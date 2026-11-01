// Package handler 的文件浏览 HTTP handler。
//
// file_handler.go 对应路由:
//   - GET  /files            列目录
//   - GET  /files/meta       单文件/目录元信息
//   - GET  /files/tree       目录树(只目录)
//   - GET  /files/properties 属性详情(目录含子项统计)
//   - POST /files/mkdir      新建目录
package handler

import (
	"net/http"
	"strconv"
	"time"

	"github.com/gin-gonic/gin"

	"scloud/internal/http/middleware"
	"scloud/internal/http/request"
	"scloud/internal/http/response"
	"scloud/internal/models"
	"scloud/internal/repository"
	"scloud/internal/service"
)

// FileHandler 文件浏览 HTTP handler。
type FileHandler struct {
	svc *service.FileService
}

// NewFileHandler 创建 FileHandler 实例。
func NewFileHandler(svc *service.FileService) *FileHandler {
	return &FileHandler{svc: svc}
}

// ============================================================================
// GET /files — 列目录
// ============================================================================

// List 列目录(分页/排序/目录优先/权限掩码)。
func (h *FileHandler) List(c *gin.Context) {
	user := currentUser(c)
	if user == nil {
		c.JSON(http.StatusUnauthorized, response.Fail(response.ErrCodeUnauthorized, "未登录"))
		return
	}

	var req request.ListReq
	if err := c.ShouldBindQuery(&req); err != nil {
		response.RespondParamError(c, err)
		return
	}

	opts := toListOptions(req)
	result, err := h.svc.List(c.Request.Context(), user, req.Path, opts)
	if err != nil {
		handleFileError(c, err)
		return
	}

	items := make([]response.FileNodeDTO, 0, len(result.Items))
	for _, item := range result.Items {
		items = append(items, toFileNodeDTO(item.Node, item.Perms))
	}

	c.JSON(http.StatusOK, response.OK(response.FileListResult{
		Items: items,
		Total: result.Total,
	}))
}

// ============================================================================
// GET /files/meta — 单文件/目录元信息
// ============================================================================

// Meta 单文件/目录元信息。
func (h *FileHandler) Meta(c *gin.Context) {
	user := currentUser(c)
	if user == nil {
		c.JSON(http.StatusUnauthorized, response.Fail(response.ErrCodeUnauthorized, "未登录"))
		return
	}

	p := c.Query("path")
	if p == "" {
		c.JSON(http.StatusBadRequest, response.Fail(response.ErrCodeParamMissing, "path 参数缺失"))
		return
	}

	result, err := h.svc.Meta(c.Request.Context(), user, p)
	if err != nil {
		handleFileError(c, err)
		return
	}

	dto := response.FileMetaDTO{
		FileNodeDTO: toFileNodeDTO(result.Node, result.Perms),
	}
	if result.Node.SHA256 != nil {
		dto.Sha256 = *result.Node.SHA256
	}
	dto.StorageID = result.Node.StorageID

	c.JSON(http.StatusOK, response.OK(dto))
}

// ============================================================================
// GET /files/tree — 目录树(惰性加载)
// ============================================================================

// Tree 目录树(只返回直接子目录)。
func (h *FileHandler) Tree(c *gin.Context) {
	user := currentUser(c)
	if user == nil {
		c.JSON(http.StatusUnauthorized, response.Fail(response.ErrCodeUnauthorized, "未登录"))
		return
	}

	p := c.Query("path")
	if p == "" {
		p = "/"
	}

	dirs, err := h.svc.Tree(c.Request.Context(), user, p)
	if err != nil {
		handleFileError(c, err)
		return
	}

	// 批量查询哪些目录含有子目录(用于前端展开箭头显示)
	dirIDs := make([]int64, 0, len(dirs))
	for _, dir := range dirs {
		dirIDs = append(dirIDs, dir.ID)
	}
	hasChildMap, err := h.svc.HasChildDirsBatch(c.Request.Context(), dirIDs)
	if err != nil {
		handleFileError(c, err)
		return
	}

	items := make([]response.FileNodeDTO, 0, len(dirs))
	for _, dir := range dirs {
		// 目录树场景权限掩码默认读位
		dto := toFileNodeDTO(dir, service.PermRead)
		dto.HasChildren = hasChildMap[dir.ID]
		items = append(items, dto)
	}

	c.JSON(http.StatusOK, response.OK(response.FileTreeResult{
		Items: items,
	}))
}

// ============================================================================
// GET /files/properties — 属性详情
// ============================================================================

// Properties 属性详情(目录含子项统计)。
func (h *FileHandler) Properties(c *gin.Context) {
	user := currentUser(c)
	if user == nil {
		c.JSON(http.StatusUnauthorized, response.Fail(response.ErrCodeUnauthorized, "未登录"))
		return
	}

	p := c.Query("path")
	if p == "" {
		c.JSON(http.StatusBadRequest, response.Fail(response.ErrCodeParamMissing, "path 参数缺失"))
		return
	}

	result, err := h.svc.Properties(c.Request.Context(), user, p)
	if err != nil {
		handleFileError(c, err)
		return
	}

	dto := response.FilePropertiesDTO{
		FileNodeDTO: toFileNodeDTO(result.Node, result.Perms),
		ChildCount:  result.ChildCount,
		TotalSize:   result.TotalSize,
	}
	if result.Node.SHA256 != nil {
		dto.Sha256 = *result.Node.SHA256
	}
	dto.StorageID = result.Node.StorageID

	c.JSON(http.StatusOK, response.OK(dto))
}

// ============================================================================
// POST /files/mkdir — 新建目录
// ============================================================================

// Mkdir 新建目录。
func (h *FileHandler) Mkdir(c *gin.Context) {
	user := currentUser(c)
	if user == nil {
		c.JSON(http.StatusUnauthorized, response.Fail(response.ErrCodeUnauthorized, "未登录"))
		return
	}

	var req request.MkdirReq
	if err := response.BindJSON(c, &req); err != nil {
		return
	}

	node, err := h.svc.Mkdir(c.Request.Context(), user, req.Path, req.Name)
	if err != nil {
		handleFileError(c, err)
		return
	}

	// 新建目录的 owner 为当前用户,返回全权限掩码
	c.JSON(http.StatusOK, response.OK(toFileNodeDTO(node, service.PermRead|service.PermWrite|service.PermDelete|service.PermShare|service.PermUpload)))
}

// ============================================================================
// GET /files/recent — 最近访问文件
// ============================================================================

// recentReq 最近文件列表查询参数。
type recentReq struct {
	Page     int `form:"page,default=1" binding:"min=1"`
	PageSize int `form:"pageSize,default=50" binding:"min=1,max=500"`
}

// Recent 返回当前用户最近更新的文件列表。
func (h *FileHandler) Recent(c *gin.Context) {
	user := currentUser(c)
	if user == nil {
		c.JSON(http.StatusUnauthorized, response.Fail(response.ErrCodeUnauthorized, "未登录"))
		return
	}

	var req recentReq
	if err := c.ShouldBindQuery(&req); err != nil {
		response.RespondParamError(c, err)
		return
	}

	opts := repository.ListOptions{
		Page:     req.Page,
		PageSize: req.PageSize,
	}
	result, err := h.svc.Recent(c.Request.Context(), user, opts)
	if err != nil {
		handleFileError(c, err)
		return
	}

	items := make([]response.FileNodeDTO, 0, len(result.Items))
	for _, item := range result.Items {
		items = append(items, toFileNodeDTO(item.Node, item.Perms))
	}

	c.JSON(http.StatusOK, response.OK(response.FileListResult{
		Items: items,
		Total: result.Total,
	}))
}

// ============================================================================
// 辅助函数
// ============================================================================

// currentUser 从 gin.Context 构造 UserContext。
func currentUser(c *gin.Context) *service.UserContext {
	userID := middleware.GetUserID(c)
	if userID == 0 {
		return nil
	}
	return &service.UserContext{
		UserID: userID,
		Role:   middleware.GetRole(c),
	}
}

// toListOptions 将请求参数转换为 repository.ListOptions。
func toListOptions(req request.ListReq) repository.ListOptions {
	return repository.ListOptions{
		Page:       req.Page,
		PageSize:   req.PageSize,
		Sort:       req.Sort,
		Order:      req.Dir,
		View:       req.View,
		ShowHidden: req.ShowHidden,
	}
}

// toFileNodeDTO 将 models.Node 转换为 response.FileNodeDTO。
func toFileNodeDTO(node *models.Node, perms int) response.FileNodeDTO {
	dto := response.FileNodeDTO{
		ID:      strconv.FormatInt(node.ID, 10),
		Name:    node.Name,
		Path:    node.Path,
		Type:    "file",
		Size:    node.SizeBytes,
		Perms:   perms,
		OwnerID: strconv.FormatInt(node.OwnerID, 10),
		// UpdatedAt 必须无损下发(RFC3339Nano,保留亚秒):
		// 办公室编辑器(swd/sxl/spt)把 properties 的 updatedAt 当作乐观锁基准
		// 回传,后端用 !baseUpdatedAt.Equal(node.UpdatedAt) 严格比对。
		// 而 sc_nodes.updated_at 是 TIMESTAMPTZ(微秒精度),用 time.RFC3339
		// 格式化会截断到秒,导致基准永远对不上 —— 保存恒定返回 3005 冲突,
		// 且冲突后重新拉 properties 拿到的仍是同一个截断值,用户永久无法保存。
		// (与 GET /files/content 保持同口径:那里是 time.Time,由 encoding/json
		//  按 RFC3339Nano 序列化,本就无损。)
		UpdatedAt: node.UpdatedAt.Format(time.RFC3339Nano),
		CreatedAt: node.CreatedAt.Format(time.RFC3339),
	}
	if node.IsDir {
		dto.Type = "dir"
	}
	if node.Mime != nil {
		dto.MIME = *node.Mime
	}
	if node.Ext != nil {
		dto.Ext = *node.Ext
	}
	return dto
}

// handleFileError 统一处理文件服务返回的错误(委托 respondError 收口,
// 非 ApiError 的内部错误详情只写日志,对外返回通用文案)。
func handleFileError(c *gin.Context, err error) {
	response.RespondError(c, err)
}
