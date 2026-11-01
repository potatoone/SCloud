// Package service 实现预览分发、缩略图生成与文本编辑服务。
//
// 本文件定义预览分发服务 PreviewService:按 MIME / 扩展名将文件分发到对应
// viewer(图片/视频/音频/PDF/代码文本),并对媒体类型做流式输出(支持 Range)。
//
// 跨模块依赖通过 FileNodeService / NodePermissionChecker 接口注入,不直接访问
// repository / storage 实现文件(遵循"跨模块调用只走接口"约束)。
package service

import (
	"context"
	"io"
	"strings"

	"scloud/internal/config"
	"scloud/internal/http/response"
	"scloud/internal/models"
	"scloud/internal/pkg/mime"
)

// ============================================================================
// 跨模块依赖接口(由 file 模块 / permission 模块实现并注入)
// ============================================================================

// FileNodeService 是预览/缩略图/文本编辑模块跨模块调用的文件操作接口。
// 实现由 file 模块(BE-CORE)提供;本模块只依赖此接口,不直接访问
// repository / storage 实现文件。
type FileNodeService interface {
	// GetNodeByPath 按虚拟路径获取文件节点元数据。
	GetNodeByPath(ctx context.Context, path string) (*models.Node, error)
	// OpenContent 打开节点完整内容流,返回读取器、总大小与 MIME。
	OpenContent(ctx context.Context, node *models.Node) (io.ReadCloser, int64, string, error)
	// RangeContent 读取节点指定字节范围(off 偏移,length 长度,-1 表示到末尾)。
	RangeContent(ctx context.Context, node *models.Node, off, length int64) (io.ReadCloser, error)
	// PutContent 写入节点新内容(供文本编辑),返回新 sha256 与字节数。
	PutContent(ctx context.Context, node *models.Node, content []byte) (sha256 string, size int64, err error)
	// ApplyEdit 提交编辑事务:更新节点元数据(size/sha256/updated_at)并调整 owner 配额差值。
	ApplyEdit(ctx context.Context, node *models.Node, newSize int64, newSHA256 string, editorID int64) error
	// SaveVersion 保存节点历史版本(旧内容),并按 MaxPerNode 保留策略清理最旧版本。
	// 是否启用版本控制 / 白名单判定由调用方(text_editor_service)负责。
	SaveVersion(ctx context.Context, node *models.Node, oldContent []byte, editorID int64) error
	// InvalidateThumbnails 失效节点相关缩略图缓存(删除 .thumbnails/<sha256>_* 条目)。
	InvalidateThumbnails(ctx context.Context, node *models.Node) error
	// GetThumbnailCache 读取缩略图缓存对象;未命中返回 (nil, false, nil)。
	GetThumbnailCache(ctx context.Context, key string) (io.ReadCloser, bool, error)
	// PutThumbnailCache 写入缩略图缓存对象。
	PutThumbnailCache(ctx context.Context, key string, r io.Reader, size int64) error
}

// NodePermissionChecker 是跨模块权限校验接口(由 permission 模块实现)。
// 权限位常量 PermRead / PermWrite 等见 permission_service.go。
type NodePermissionChecker interface {
	// Check 校验 userID 对 node 是否具备 perm 权限位;不具备时返回无权限错误。
	Check(ctx context.Context, userID int64, node *models.Node, perm int) error
}

// ============================================================================
// 预览 viewer 类型常量
// ============================================================================

// 预览分发 viewer 类型,handler 与 service 共享。
const (
	ViewerImage       = "image"
	ViewerVideo       = "video"
	ViewerAudio       = "audio"
	ViewerPDF         = "pdf"
	ViewerText        = "text"
	ViewerOffice      = "office"
	ViewerUnsupported = "unsupported"
)

// ============================================================================
// PreviewService
// ============================================================================

// PreviewRange 描述 HTTP Range 请求区间。
type PreviewRange struct {
	Has    bool  // 是否携带 Range 头
	Offset int64 // 起始偏移(字节)
	Length int64 // 读取长度,-1 表示到末尾
}

// PreviewResult 预览结果。
type PreviewResult struct {
	Viewer        string        // viewer 类型
	Reader        io.ReadCloser // 媒体/PDF 流式内容(关闭由调用方负责)
	Text          string        // 文本 viewer 内容
	Language      string        // 文本 viewer 的 Monaco 语言(按扩展名推断)
	ContentType   string        // Content-Type
	Size          int64         // 对象总大小(用于 Content-Range 总量)
	ContentLength int64         // 本次返回字节数(用于 Content-Length)
	Range         *PreviewRange // 非 nil 表示本次为区间响应
	RedirectURL   string        // 重定向到签名 URL(非空时 handler 做 302)
	NotSupported  bool          // 不支持预览(Office 等)
	Message       string        // 提示信息(不支持时)
}

// PreviewService 预览分发服务:按 MIME/扩展名选择 viewer 并返回内容。
type PreviewService struct {
	files FileNodeService
	perms NodePermissionChecker
	cfg   config.PreviewConfig
}

// NewPreviewService 构造预览分发服务。
func NewPreviewService(files FileNodeService, perms NodePermissionChecker, cfg config.PreviewConfig) *PreviewService {
	return &PreviewService{files: files, perms: perms, cfg: cfg}
}

// Preview 按路径分发预览。
//   - userID 为当前用户 ID(由 auth 中间件注入 context);
//   - rg 为 HTTP Range 区间(无 Range 时 Has=false)。
func (s *PreviewService) Preview(ctx context.Context, path string, userID int64, rg PreviewRange) (*PreviewResult, error) {
	node, err := s.files.GetNodeByPath(ctx, path)
	if err != nil {
		return nil, err
	}
	if node.IsDir {
		return nil, response.ErrParamInvalid
	}
	if err := s.perms.Check(ctx, userID, node, PermRead); err != nil {
		return nil, err
	}

	viewer := viewerOf(node)
	switch viewer {
	case ViewerImage, ViewerVideo, ViewerAudio, ViewerPDF:
		return s.streamContent(ctx, node, viewer, rg)
	case ViewerText:
		return s.textContent(ctx, node)
	case ViewerOffice:
		return &PreviewResult{
			Viewer:       ViewerOffice,
			NotSupported: true,
			Message:      "Office 文档暂不支持在线预览",
		}, nil
	default:
		return &PreviewResult{
			Viewer:       ViewerUnsupported,
			NotSupported: true,
			Message:      "不支持预览此文件类型",
		}, nil
	}
}

// streamContent 流式输出媒体/PDF 内容(支持 Range)。
func (s *PreviewService) streamContent(ctx context.Context, node *models.Node, viewer string, rg PreviewRange) (*PreviewResult, error) {
	contentType := nodeMime(node)
	if contentType == "" {
		contentType = mime.DefaultMIME
	}
	total := node.SizeBytes

	if rg.Has {
		if rg.Offset < 0 || rg.Offset >= total {
			return nil, response.NewApiError(response.ErrCodeParamInvalid, "无效的请求范围")
		}
		length := rg.Length
		if length < 0 || rg.Offset+length > total {
			length = total - rg.Offset
		}
		r, err := s.files.RangeContent(ctx, node, rg.Offset, length)
		if err != nil {
			return nil, err
		}
		return &PreviewResult{
			Viewer:        viewer,
			Reader:        r,
			ContentType:   contentType,
			Size:          total,
			ContentLength: length,
			Range:         &rg,
		}, nil
	}

	r, size, _, err := s.files.OpenContent(ctx, node)
	if err != nil {
		return nil, err
	}
	return &PreviewResult{
		Viewer:        viewer,
		Reader:        r,
		ContentType:   contentType,
		Size:          size,
		ContentLength: size,
	}, nil
}

// textContent 读取文本/代码内容(限制大小),供前端 Monaco 只读预览。
func (s *PreviewService) textContent(ctx context.Context, node *models.Node) (*PreviewResult, error) {
	if node.SizeBytes > s.cfg.MaxTextSize {
		return nil, response.ErrFileTooLarge
	}
	r, _, _, err := s.files.OpenContent(ctx, node)
	if err != nil {
		return nil, err
	}
	defer r.Close()

	data, err := io.ReadAll(r)
	if err != nil {
		return nil, err
	}
	// magic number 二次判定:二进制文件不做文本预览。
	header := data
	if len(header) > 512 {
		header = header[:512]
	}
	if len(header) > 0 && mime.Detect(header) == mime.DefaultMIME {
		return &PreviewResult{
			Viewer:       ViewerUnsupported,
			NotSupported: true,
			Message:      "非文本文件,不支持预览",
		}, nil
	}

	contentType := nodeMime(node)
	if contentType == "" {
		contentType = "text/plain; charset=utf-8"
	}
	return &PreviewResult{
		Viewer:        ViewerText,
		Text:          string(data),
		Language:      LanguageByExt(nodeExt(node)),
		ContentType:   contentType,
		Size:          int64(len(data)),
		ContentLength: int64(len(data)),
	}, nil
}

// ============================================================================
// viewer 分类与扩展名/语言映射(包级共享)
// ============================================================================

// viewerOf 按 MIME / 扩展名决定预览 viewer 类型。
func viewerOf(node *models.Node) string {
	m := nodeMime(node)
	ext := nodeExt(node)
	switch {
	case strings.HasPrefix(m, "image/") && m != "image/svg+xml":
		return ViewerImage
	case strings.HasPrefix(m, "video/"):
		return ViewerVideo
	case strings.HasPrefix(m, "audio/"):
		return ViewerAudio
	case m == "application/pdf":
		return ViewerPDF
	case isOfficeExt(ext) || isOfficeMime(m):
		return ViewerOffice
	case isTextMime(m) || isTextExt(ext) || m == "image/svg+xml":
		return ViewerText
	default:
		return ViewerUnsupported
	}
}

// nodeMime 返回节点 MIME(小写),无则空串。
func nodeMime(node *models.Node) string {
	if node == nil || node.Mime == nil {
		return ""
	}
	return strings.ToLower(*node.Mime)
}

// nodeExt 返回节点扩展名(小写,不含点)。
func nodeExt(node *models.Node) string {
	if node == nil {
		return ""
	}
	if node.Ext != nil {
		return strings.ToLower(strings.TrimPrefix(*node.Ext, "."))
	}
	return extOfName(node.Name)
}

// extOfName 从文件名提取小写扩展名(不含点)。
func extOfName(name string) string {
	i := strings.LastIndex(name, ".")
	if i < 0 {
		return ""
	}
	return strings.ToLower(name[i+1:])
}

// officeExts Office 文档扩展名(不支持在线编辑/预览)。
var officeExts = map[string]bool{
	"doc": true, "docx": true, "xls": true, "xlsx": true,
	"ppt": true, "pptx": true, "odt": true, "ods": true, "odp": true,
}

func isOfficeExt(ext string) bool { return officeExts[ext] }

func isOfficeMime(m string) bool {
	return strings.HasPrefix(m, "application/vnd.openxmlformats-officedocument") ||
		strings.HasPrefix(m, "application/vnd.ms-") ||
		m == "application/msword"
}

// textExts 文本/代码扩展名集合。
var textExts = map[string]bool{
	"md": true, "markdown": true, "txt": true, "log": true, "json": true,
	"yaml": true, "yml": true, "xml": true, "html": true, "htm": true,
	"css": true, "scss": true, "less": true, "js": true, "jsx": true,
	"ts": true, "tsx": true, "vue": true, "svelte": true, "py": true,
	"rb": true, "go": true, "rs": true, "java": true, "c": true, "h": true,
	"cpp": true, "hpp": true, "cc": true, "cs": true, "php": true,
	"swift": true, "kt": true, "scala": true, "sh": true, "bash": true,
	"zsh": true, "sql": true, "toml": true, "ini": true, "conf": true,
	"env": true, "gitignore": true, "dockerfile": true, "makefile": true,
}

func isTextExt(ext string) bool { return textExts[ext] }

func isTextMime(m string) bool {
	return strings.HasPrefix(m, "text/") ||
		m == "application/json" ||
		m == "application/javascript" ||
		m == "application/xml" ||
		m == "application/x-yaml" ||
		m == "application/yaml" ||
		m == "application/x-sh" ||
		m == "image/svg+xml"
}

// langByExt 扩展名 → Monaco 语言 ID 映射。
var langByExt = map[string]string{
	"js": "javascript", "jsx": "javascript", "mjs": "javascript", "cjs": "javascript",
	"ts": "typescript", "tsx": "typescript",
	"json": "json",
	"html": "html", "htm": "html", "vue": "html", "svelte": "html",
	"css": "css", "scss": "scss", "less": "less",
	"md": "markdown", "markdown": "markdown",
	"py": "python", "rb": "ruby", "go": "go", "rs": "rust",
	"java": "java", "c": "c", "h": "c", "cpp": "cpp", "hpp": "cpp", "cc": "cpp",
	"cs": "csharp", "php": "php", "swift": "swift", "kt": "kotlin", "scala": "scala",
	"sh": "shell", "bash": "shell", "zsh": "shell",
	"sql": "sql", "yaml": "yaml", "yml": "yaml", "xml": "xml",
	"toml": "toml", "ini": "ini", "conf": "ini",
	"dockerfile": "dockerfile", "makefile": "makefile",
}

// LanguageByExt 按扩展名返回 Monaco 语言 ID;未知返回 "plaintext"。
func LanguageByExt(ext string) string {
	if lang, ok := langByExt[ext]; ok {
		return lang
	}
	return "plaintext"
}
