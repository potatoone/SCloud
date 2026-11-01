// Package handler 实现预览/缩略图/文本编辑的 HTTP 处理层。
//
// 本文件提供 PreviewHandler,处理以下端点(由路由层装配):
//   - GET    /preview        预览分发(流式 / 重定向 / 文本 JSON)
//   - GET    /thumbnail      缩略图
//   - GET    /files/content  获取文本内容
//   - PUT    /files/content  保存文本内容(带 If-Match 冲突检测)
//
// 使用标准库 net/http,不引入额外 Web 框架依赖。
// 当前用户 ID 由 auth 中间件通过 context 注入(见 WithUserID / UserIDFromContext)。
package handler

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"

	"go.uber.org/zap"
	"gorm.io/gorm"

	"scloud/internal/http/middleware"
	"scloud/internal/http/request"
	"scloud/internal/http/response"
	"scloud/internal/pkg/logger"
	"scloud/internal/service"
)

// ============================================================================
// PreviewHandler
// ============================================================================

// PreviewHandler 预览/缩略图/文本编辑 HTTP 处理器。
type PreviewHandler struct {
	preview   *service.PreviewService
	thumbnail *service.ThumbnailService
	editor    *service.TextEditorService
}

// NewPreviewHandler 构造预览处理器。
func NewPreviewHandler(p *service.PreviewService, t *service.ThumbnailService, e *service.TextEditorService) *PreviewHandler {
	return &PreviewHandler{preview: p, thumbnail: t, editor: e}
}

// ============================================================================
// GET /preview
// ============================================================================

// HandlePreview 预览分发。
func (h *PreviewHandler) HandlePreview(w http.ResponseWriter, r *http.Request) {
	path := r.URL.Query().Get("path")
	if path == "" {
		writeError(w, response.ErrParamMissing)
		return
	}
	userID, ok := middleware.UserIDFromContext(r.Context())
	if !ok {
		writeError(w, response.ErrUnauthorized)
		return
	}
	rg, err := parseRange(r)
	if err != nil {
		writeError(w, response.NewApiError(response.ErrCodeParamInvalid, "无效的 Range 头"))
		return
	}

	res, err := h.preview.Preview(r.Context(), path, userID, rg)
	if err != nil {
		writeError(w, err)
		return
	}

	// 签名 URL 重定向(可选,如 S3 预签名)。
	if res.RedirectURL != "" {
		http.Redirect(w, r, res.RedirectURL, http.StatusFound)
		return
	}

	// 不支持预览:返回 JSON 提示。
	if res.NotSupported {
		writeJSON(w, http.StatusOK, response.OK(map[string]any{
			"previewable": false,
			"viewer":      res.Viewer,
			"message":     res.Message,
		}))
		return
	}

	switch res.Viewer {
	case service.ViewerText:
		// 文本 viewer:返回 JSON(供前端 Monaco 只读)。
		writeJSON(w, http.StatusOK, response.OK(map[string]any{
			"viewer":      service.ViewerText,
			"content":     res.Text,
			"language":    res.Language,
			"contentType": res.ContentType,
			"size":        res.Size,
		}))
	case service.ViewerImage, service.ViewerVideo, service.ViewerAudio, service.ViewerPDF:
		writeMedia(w, res)
	default:
		writeJSON(w, http.StatusOK, response.OK(map[string]any{
			"previewable": false,
			"viewer":      res.Viewer,
			"message":     res.Message,
		}))
	}
}

// writeMedia 流式输出媒体/PDF 内容(支持 Range)。
func writeMedia(w http.ResponseWriter, res *service.PreviewResult) {
	defer res.Reader.Close()
	if res.ContentType != "" {
		w.Header().Set("Content-Type", res.ContentType)
	}
	w.Header().Set("Content-Length", strconv.FormatInt(res.ContentLength, 10))
	if res.Range != nil && res.Range.Has {
		end := res.Range.Offset + res.ContentLength - 1
		w.Header().Set("Content-Range",
			fmt.Sprintf("bytes %d-%d/%d", res.Range.Offset, end, res.Size))
		w.Header().Set("Accept-Ranges", "bytes")
		w.WriteHeader(http.StatusPartialContent)
	} else {
		w.Header().Set("Accept-Ranges", "bytes")
		w.WriteHeader(http.StatusOK)
	}
	if _, err := io.Copy(w, res.Reader); err != nil {
		// 客户端断连等,忽略。
		return
	}
}

// parseRange 解析 Range: bytes=START-END / bytes=START- / bytes=-N。
// 后缀范围(bytes=-N)需要先知道内容总大小才能定位偏移,此处降级为全量返回
// (Has=false),由上层按完整内容 200 响应,而非返回 400。
func parseRange(r *http.Request) (service.PreviewRange, error) {
	h := r.Header.Get("Range")
	if h == "" {
		return service.PreviewRange{}, nil
	}
	const prefix = "bytes="
	if !strings.HasPrefix(h, prefix) {
		return service.PreviewRange{}, errors.New("invalid range unit")
	}
	spec := strings.TrimPrefix(h, prefix)
	parts := strings.SplitN(spec, "-", 2)
	if len(parts) != 2 {
		return service.PreviewRange{}, errors.New("invalid range spec")
	}
	rg := service.PreviewRange{Has: true}
	if parts[0] == "" {
		// 后缀范围(bytes=-N):语法有效,但需先知道总大小才能定位偏移。
		// 降级为全量返回(Has=false),上层写 200 完整内容。
		return service.PreviewRange{}, nil
	}
	start, err := strconv.ParseInt(parts[0], 10, 64)
	if err != nil || start < 0 {
		return rg, fmt.Errorf("invalid range start: %w", err)
	}
	rg.Offset = start
	if parts[1] == "" {
		rg.Length = -1 // 到末尾。
	} else {
		end, err := strconv.ParseInt(parts[1], 10, 64)
		if err != nil || end < start {
			return rg, fmt.Errorf("invalid range end: %w", err)
		}
		rg.Length = end - start + 1
	}
	return rg, nil
}

// ============================================================================
// GET /thumbnail
// ============================================================================

// HandleThumbnail 缩略图。
func (h *PreviewHandler) HandleThumbnail(w http.ResponseWriter, r *http.Request) {
	path := r.URL.Query().Get("path")
	if path == "" {
		writeError(w, response.ErrParamMissing)
		return
	}
	userID, ok := middleware.UserIDFromContext(r.Context())
	if !ok {
		writeError(w, response.ErrUnauthorized)
		return
	}
	size := 0
	if s := r.URL.Query().Get("size"); s != "" {
		if n, err := strconv.Atoi(s); err == nil && n > 0 {
			size = n
		}
	}

	res, err := h.thumbnail.Thumbnail(r.Context(), path, size, userID)
	if err != nil {
		writeError(w, err)
		return
	}
	defer res.Reader.Close()

	w.Header().Set("Content-Type", res.ContentType)
	// 缩略图内容与访问权限绑定,而 URL 只含 path(无用户维度):
	// 必须 private,避免共享缓存/CDN 把 A 的私有缩略图回给 B。
	w.Header().Set("Cache-Control", "private, max-age=86400")
	if res.FromCache {
		w.Header().Set("X-Thumbnail-Cache", "HIT")
	}
	if res.Placeholder {
		w.Header().Set("X-Thumbnail-Status", "GENERATING")
	}
	w.WriteHeader(http.StatusOK)
	_, _ = io.Copy(w, res.Reader)
}

// ============================================================================
// GET /files/content
// ============================================================================

// HandleGetContent 获取文本内容。
func (h *PreviewHandler) HandleGetContent(w http.ResponseWriter, r *http.Request) {
	path := r.URL.Query().Get("path")
	if path == "" {
		writeError(w, response.ErrParamMissing)
		return
	}
	userID, ok := middleware.UserIDFromContext(r.Context())
	if !ok {
		writeError(w, response.ErrUnauthorized)
		return
	}
	c, err := h.editor.GetContent(r.Context(), path, userID)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, response.OK(c))
}

// ============================================================================
// PUT /files/content
// ============================================================================

// HandlePutContent 保存文本内容(带 If-Match / baseUpdatedAt 冲突检测)。
func (h *PreviewHandler) HandlePutContent(w http.ResponseWriter, r *http.Request) {
	var req request.ContentPutReq
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, response.NewApiError(response.ErrCodeParamInvalid, "请求体格式错误"))
		return
	}
	userID, ok := middleware.UserIDFromContext(r.Context())
	if !ok {
		writeError(w, response.ErrUnauthorized)
		return
	}

	// 冲突检测基准:优先 If-Match 头,其次请求体 baseUpdatedAt。
	base := req.BaseUpdatedAt
	if hm := r.Header.Get("If-Match"); hm != "" {
		if t, err := http.ParseTime(hm); err == nil {
			base = t
		}
	}
	// 缺少基准时必须拒绝,而不是"跳过冲突检测直接覆盖":
	// service 层对零值基准走的是 !baseUpdatedAt.IsZero() 短路,一旦放行,
	// 任何不带基准的请求都能无条件覆盖他人正在编辑的内容(乐观锁形同虚设)。
	// 注意:结构体上的 binding:"required" 对本 handler 无效(走 json.Decoder
	// 手动解码,不经过 gin 的绑定校验),因此必须在业务侧显式判零。
	//
	// 错误码用独立的 4006(与 /files/binary 一致,而不是 4002):前端把 4006
	// 识别为"缺基准"并先刷新基准再重试;若这里返回 4002,文本编辑器只能按通用
	// 失败处理,刷新基准这条路径永远不会被触发(见 R8 P3-1)。
	if base.IsZero() {
		writeError(w, response.ErrMissingWriteBase)
		return
	}

	res, err := h.editor.PutContent(r.Context(), req.Path, userID, req.Content, base)
	if err != nil {
		var ce *service.ConflictError
		if errors.As(err, &ce) {
			writeJSON(w, http.StatusConflict, response.ApiResult{
				Code:    response.ErrCodeFileConflict,
				Message: response.ErrFileConflict.Message,
				// 与 properties 同口径:保留亚秒,否则前端拿它作新基准仍会再次冲突
				Data: response.ContentConflictDTO{CurrentUpdatedAt: ce.CurrentUpdatedAt.Format(time.RFC3339Nano)},
			})
			return
		}
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, response.OK(res))
}

// HandlePutBinaryContent 覆盖保存二进制文件内容(自研文档格式 .swd/.sxl/.spt)。
// body 为原始字节;path 与 baseUpdatedAt 走 query。冲突语义与文本保存一致。
func (h *PreviewHandler) HandlePutBinaryContent(w http.ResponseWriter, r *http.Request) {
	userID, ok := middleware.UserIDFromContext(r.Context())
	if !ok {
		writeError(w, response.ErrUnauthorized)
		return
	}
	path := r.URL.Query().Get("path")
	if path == "" {
		writeError(w, response.NewApiError(response.ErrCodeParamMissing, "path 缺失"))
		return
	}

	// 冲突检测基准:优先 If-Match 头,其次 query baseUpdatedAt。
	base := time.Time{}
	if bu := r.URL.Query().Get("baseUpdatedAt"); bu != "" {
		if t, err := time.Parse(time.RFC3339, bu); err == nil {
			base = t
		}
	}
	if hm := r.Header.Get("If-Match"); hm != "" {
		if t, err := http.ParseTime(hm); err == nil {
			base = t
		}
	}

	// 乐观锁基准是覆盖写的必要条件。
	//
	// base 为空时 service.PutBinaryContent 的 `!baseUpdatedAt.IsZero()` 会让
	// 冲突检测被整段跳过 —— 实测对同一文件连续 5 次无基准写入全部 200,
	// 没有任何一次 409,多人并发保存因此退化为"最后写入者静默胜出"。
	// 该降级路径是可达的:collab.ts 与 doc-editor.ts 在 properties 查询失败时
	// 都会把 baseUpdatedAt 置为 undefined 并继续保存。
	//
	// 这里返回**独立的** 4006(而非 3005 冲突 / 4003 过大):前端对 3005 的处理
	// 是"自动刷新基准后 800ms 重试",复用 3005 会在基准始终取不到时形成退避
	// 重试循环,而每次重试同样无基准 → 静默重复提交。
	if base.IsZero() {
		writeError(w, response.ErrMissingWriteBase)
		return
	}

	// 大小保护:超出上限直接拒绝(与 service.MaxBinarySize 一致)。
	data, err := io.ReadAll(io.LimitReader(r.Body, service.MaxBinarySize+1))
	if err != nil {
		writeError(w, response.NewApiError(response.ErrCodeParamInvalid, "读取请求体失败"))
		return
	}
	if int64(len(data)) > service.MaxBinarySize {
		writeError(w, response.ErrFileTooLarge)
		return
	}

	res, err := h.editor.PutBinaryContent(r.Context(), path, userID, data, base)
	if err != nil {
		var ce *service.ConflictError
		if errors.As(err, &ce) {
			writeJSON(w, http.StatusConflict, response.ApiResult{
				Code:    response.ErrCodeFileConflict,
				Message: response.ErrFileConflict.Message,
				// 与 properties 同口径:保留亚秒,否则前端拿它作新基准仍会再次冲突
				Data: response.ContentConflictDTO{CurrentUpdatedAt: ce.CurrentUpdatedAt.Format(time.RFC3339Nano)},
			})
			return
		}
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, response.OK(res))
}

// ============================================================================
// 辅助函数
// ============================================================================

// writeJSON 写出统一 JSON 响应体。
func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

// writeError 将业务错误(ApiError)映射为合适的 HTTP 状态码并写出统一响应体。
// 若响应已开始写入(流式下载中途出错),则不再改写状态码。
// 非 ApiError 的内部错误详情只写日志,对外返回通用文案(与 respondError 收口一致)。
func writeError(w http.ResponseWriter, err error) {
	if rw, ok := w.(interface{ Written() bool }); ok && rw.Written() {
		return
	}
	var ae *response.ApiError
	if errors.As(err, &ae) {
		writeJSON(w, response.HTTPStatus(ae.Code), response.Fail(ae.Code, ae.Message))
		return
	}
	// 仓储层对"记录不存在"返回原始 gorm.ErrRecordNotFound(nodeRepo.FindByPath 等
	// 并未包装成 ApiError)。此前它落到下面的内部错误分支,导致
	// "对不存在的路径保存文本"返回 500 服务器内部错误 —— 前端无法区分
	// "文件不存在"(应引导新建/上传)与"服务故障"(可重试)。
	// 这里显式映射为 404,与 GET /files/content 的口径一致。
	if errors.Is(err, gorm.ErrRecordNotFound) {
		writeJSON(w, http.StatusNotFound, response.Fail(response.ErrCodeNotFound, response.ErrNotFound.Message))
		return
	}
	logger.Warn("preview: internal error", zap.Error(err))
	writeJSON(w, http.StatusInternalServerError, response.Fail(response.ErrCodeDatabaseError, "服务器内部错误"))
}
