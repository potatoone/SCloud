// Package service 文本编辑服务。
//
// 本文件实现 TextEditorService:文本/代码的读取与写入,支持
//   - 5MB 上限与二进制判定(拒绝编辑);
//   - 乐观锁冲突检测(ETag/If-Match ↔ updated_at,不一致返回 409);
//   - 版本控制(默认关闭,启用后仅对白名单扩展名保存旧内容,每节点保留最近 N 个)。
//
// 仅支持文本/代码编辑,不支持 Office 文档协同编辑。
// 跨模块依赖通过 FileNodeService / NodePermissionChecker 接口注入。
package service

import (
	"context"
	"io"
	"strings"
	"time"

	"scloud/internal/config"
	"scloud/internal/http/response"
	"scloud/internal/models"
	"scloud/internal/pkg/hotsetting"
	"scloud/internal/pkg/mime"
	"scloud/internal/pkg/officedoc"
)

// TextContent 读取文本内容响应(JSON 字段与文档 {content, language, updatedAt} 对齐)。
type TextContent struct {
	Path      string    `json:"path"`
	Content   string    `json:"content"`
	Language  string    `json:"language,omitempty"` // Monaco 语言(按扩展名推断)
	UpdatedAt time.Time `json:"updatedAt"`
	Size      int64     `json:"size"`
	MIME      string    `json:"mime"`
}

// PutContentResult 保存文本内容响应。
type PutContentResult struct {
	UpdatedAt time.Time `json:"updatedAt"`
	Size      int64     `json:"size"`
	SHA256    string    `json:"sha256,omitempty"`
}

// ConflictError 表示保存时检测到版本冲突(409),携带当前 updated_at 供前端展示。
type ConflictError struct {
	CurrentUpdatedAt time.Time
}

// Error 实现 error 接口。
func (e *ConflictError) Error() string { return "文件已被修改" }

// TextEditorService 文本编辑服务。
type TextEditorService struct {
	files      FileNodeService
	perms      NodePermissionChecker
	cfg        config.PreviewConfig
	versioning config.VersioningConfig
	// settings 热更设置读取器(可为 nil)。非空时 VERSIONING_ENABLED 以
	// sc_settings KV 为准,后台"版本控制"开关才真正生效。
	settings hotsetting.Reader
}

// NewTextEditorService 构造文本编辑服务。
//   - cfg:预览配置(取 MaxTextSize);
//   - versioning:版本控制配置。
func NewTextEditorService(files FileNodeService, perms NodePermissionChecker, cfg config.PreviewConfig, versioning config.VersioningConfig) *TextEditorService {
	return &TextEditorService{files: files, perms: perms, cfg: cfg, versioning: versioning}
}

// GetContent 读取文本内容。
//   - 校验:非目录;大小 ≤ MaxTextSize;非二进制(magic number 判定)。
func (s *TextEditorService) GetContent(ctx context.Context, path string, userID int64) (*TextContent, error) {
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
	if node.SizeBytes > s.cfg.MaxTextSize {
		return nil, response.ErrFileTooLarge
	}

	r, _, m, err := s.files.OpenContent(ctx, node)
	if err != nil {
		return nil, err
	}
	defer r.Close()

	data, err := io.ReadAll(r)
	if err != nil {
		return nil, err
	}

	// magic number 判定二进制:头部无法识别为文本 → 拒绝。
	header := data
	if len(header) > 512 {
		header = header[:512]
	}
	if len(header) > 0 && mime.Detect(header) == mime.DefaultMIME {
		return nil, response.ErrNotTextFile
	}

	mimeStr := m
	if mimeStr == "" {
		mimeStr = nodeMime(node)
	}
	if mimeStr == "" {
		mimeStr = "text/plain; charset=utf-8"
	}

	return &TextContent{
		Path:      path,
		Content:   string(data),
		Language:  LanguageByExt(nodeExt(node)),
		UpdatedAt: node.UpdatedAt,
		Size:      int64(len(data)),
		MIME:      mimeStr,
	}, nil
}

// PutContent 保存文本内容。
//   - 权限 Write;大小 ≤ MaxTextSize;
//   - 冲突检测:baseUpdatedAt(或 If-Match)与当前 node.updated_at 不一致 → 409;
//   - 版本保存:启用 + 白名单 + MaxPerNode>0 时,先把旧内容存为版本(保留最近 N);
//   - 写新内容 → 算 sha256 → 更新 node 元数据/配额 → 失效缩略图缓存。
func (s *TextEditorService) PutContent(ctx context.Context, path string, userID int64, content string, baseUpdatedAt time.Time) (*PutContentResult, error) {
	node, err := s.files.GetNodeByPath(ctx, path)
	if err != nil {
		return nil, err
	}
	if node.IsDir {
		return nil, response.ErrParamInvalid
	}
	if err := s.perms.Check(ctx, userID, node, PermWrite); err != nil {
		return nil, err
	}

	contentBytes := []byte(content)
	if int64(len(contentBytes)) > s.cfg.MaxTextSize {
		return nil, response.ErrFileTooLarge
	}

	// 冲突检测:乐观锁,baseUpdatedAt 与当前 updated_at 不一致即冲突。
	if !baseUpdatedAt.IsZero() && !baseUpdatedAt.Equal(node.UpdatedAt) {
		return nil, &ConflictError{CurrentUpdatedAt: node.UpdatedAt}
	}

	// 版本保存:先读旧内容(覆盖前),再交给 FileNodeService 存版本并做保留清理。
	if s.shouldVersion(node) {
		if oldContent, ok := s.readOldContent(ctx, node); ok {
			_ = s.files.SaveVersion(ctx, node, oldContent, userID)
		}
	}

	// 写入新内容,得到新 sha256 / size。
	sha, size, err := s.files.PutContent(ctx, node, contentBytes)
	if err != nil {
		return nil, err
	}

	// 更新节点元数据(size/sha256/updated_at)并调整 owner 配额差值。
	if err := s.files.ApplyEdit(ctx, node, size, sha, userID); err != nil {
		return nil, err
	}

	// 失效相关缩略图缓存(忽略错误,不影响保存成功)。
	_ = s.files.InvalidateThumbnails(ctx, node)

	// 重新读取节点以拿到更新后的 updated_at。
	updated := node.UpdatedAt
	if n, err := s.files.GetNodeByPath(ctx, path); err == nil {
		updated = n.UpdatedAt
	}

	return &PutContentResult{UpdatedAt: updated, Size: size, SHA256: sha}, nil
}

// MaxBinarySize 二进制覆盖保存的单文件上限(自研文档容器,含资源)。
// 与 handler 侧的请求体读取上限共用同一数值。
const MaxBinarySize = 64 << 20

// PutBinaryContent 覆盖保存二进制文件内容(自研文档格式 .swd/.sxl/.spt)。
//   - 权限 Write;仅覆盖已存在文件(不存在 → 404,新建走分片上传);
//   - 冲突检测:baseUpdatedAt 非零时与当前 updated_at 比对,不一致 → 409;
//   - 版本保存:与文本保存同一管线(白名单需含 swd/sxl/spt 才生效);
//   - 写入/元数据/配额差额与文本保存共用 PutContent + ApplyEdit。
func (s *TextEditorService) PutBinaryContent(ctx context.Context, path string, userID int64, data []byte, baseUpdatedAt time.Time) (*PutContentResult, error) {
	node, err := s.files.GetNodeByPath(ctx, path)
	if err != nil {
		return nil, err
	}
	if node.IsDir {
		return nil, response.ErrParamInvalid
	}
	// 扩展名准入:本端点仅供自研文档容器(.swd/.sxl/.spt)回写,不是通用的
	// "任意文件二进制覆写"接口。
	//
	// 此前这里只有 IsDir / PermWrite / 大小三道校验,缺扩展名判定 —— 于是任何
	// 对该节点有写权限的用户(含被 ACL 授权的协作者)都能把 .txt/.pdf/.zip 的
	// 内容替换成任意字节,且 size/sha256/mime 随之更新、原内容不可恢复(版本
	// 控制还默认关闭)。实测:PUT /files/binary 覆盖一个 .txt,200,21→37 字节,
	// 内容被整体替换。
	//
	// 与 office_handler.isCollabExt 共用 pkg/officedoc 同一份口径。注意该校验
	// 放在 PermWrite **之后**:不能让新的门禁顶替掉权限校验,否则"无写权限的自研
	// 文档"会拿到与现在不同的错误码。
	if !officedoc.IsOfficeExt(nodeExt(node)) {
		return nil, response.NewApiError(response.ErrCodeParamInvalid, "仅支持自研文档格式(.swd/.sxl/.spt)的二进制覆写")
	}
	if err := s.perms.Check(ctx, userID, node, PermWrite); err != nil {
		return nil, err
	}
	if int64(len(data)) > MaxBinarySize {
		return nil, response.ErrFileTooLarge
	}

	// 冲突检测:乐观锁(编辑器回传上次保存的 updated_at)。
	if !baseUpdatedAt.IsZero() && !baseUpdatedAt.Equal(node.UpdatedAt) {
		return nil, &ConflictError{CurrentUpdatedAt: node.UpdatedAt}
	}

	// 版本保存:先读旧内容(覆盖前),再交给 FileNodeService 存版本并做保留清理。
	if s.shouldVersion(node) {
		if oldContent, ok := s.readOldContent(ctx, node); ok {
			_ = s.files.SaveVersion(ctx, node, oldContent, userID)
		}
	}

	// 写入新内容,得到新 sha256 / size。
	sha, size, err := s.files.PutContent(ctx, node, data)
	if err != nil {
		return nil, err
	}

	// 更新节点元数据(size/sha256/updated_at)并调整 owner 配额差值。
	if err := s.files.ApplyEdit(ctx, node, size, sha, userID); err != nil {
		return nil, err
	}

	// 失效相关缩略图缓存(忽略错误,不影响保存成功)。
	_ = s.files.InvalidateThumbnails(ctx, node)

	// 重新读取节点以拿到更新后的 updated_at。
	updated := node.UpdatedAt
	if n, err := s.files.GetNodeByPath(ctx, path); err == nil {
		updated = n.UpdatedAt
	}

	return &PutContentResult{UpdatedAt: updated, Size: size, SHA256: sha}, nil
}

// readOldContent 读取节点当前(旧)内容;失败返回 (nil, false)。
func (s *TextEditorService) readOldContent(ctx context.Context, node *models.Node) ([]byte, bool) {
	r, _, _, err := s.files.OpenContent(ctx, node)
	if err != nil {
		return nil, false
	}
	defer r.Close()
	data, err := io.ReadAll(r)
	if err != nil {
		return nil, false
	}
	return data, true
}

// shouldVersion 判定是否对该节点保存版本:
// 版本控制启用 + MaxPerNode>0 + 扩展名在白名单。
func (s *TextEditorService) versioningEnabled() bool {
	// 优先读热更 KV(管理后台 VERSIONING_ENABLED 开关),回退到启动期配置。
	//
	// 此前这里只读 s.versioning.Enabled(在 main.go 构造时由 cfg 固化),
	// 于是后台开关写了 KV 却没有任何消费者 —— 实测 PATCH 打开开关 +
	// 刷新缓存后,两次成功编辑仍然保存 0 个版本(sc_node_versions 全表 0 行),
	// 而 README 与 docs/features/files.md 都把版本控制作为已交付能力描述。
	if s.settings != nil {
		return s.settings.GetBool(hotsetting.KeyVersioningEnabled, s.versioning.Enabled)
	}
	return s.versioning.Enabled
}

// SetSettingReader 注入热更设置读取器(由 main.go 用 settingService 注入)。
func (s *TextEditorService) SetSettingReader(r hotsetting.Reader) {
	s.settings = r
}

func (s *TextEditorService) shouldVersion(node *models.Node) bool {
	if !s.versioningEnabled() || s.versioning.MaxPerNode <= 0 {
		return false
	}
	ext := nodeExt(node)
	if ext == "" {
		return false
	}
	for _, w := range s.versioning.WhitelistExt {
		if strings.EqualFold(w, ext) {
			return true
		}
	}
	return false
}
