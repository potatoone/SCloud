// Package response 定义文件相关响应 DTO。
// 与 API 文档(docs/api/README.md)严格对应。
package response

// FileNodeDTO 文件/目录节点 DTO(列目录、搜索结果、上传完成等场景复用)。
type FileNodeDTO struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Path        string `json:"path"`
	Type        string `json:"type"` // file / dir
	Size        int64  `json:"size"` // 文件大小,目录为 0
	MIME        string `json:"mime,omitempty"`
	Ext         string `json:"ext,omitempty"`
	Perms       int    `json:"perms"` // 当前用户权限掩码(位运算)
	OwnerID     string `json:"ownerId,omitempty"`
	UpdatedAt   string `json:"updatedAt"`
	CreatedAt   string `json:"createdAt,omitempty"`
	HasChildren bool   `json:"hasChildren,omitempty"` // 目录树场景:是否有子目录
}

// FileListResult 列目录响应数据。
type FileListResult struct {
	Items []FileNodeDTO `json:"items"`
	Total int64         `json:"total"`
}

// FileTreeResult 目录树响应数据(只含目录节点)。
type FileTreeResult struct {
	Items []FileNodeDTO `json:"items"`
}

// FileMetaDTO 单文件/目录元信息。
type FileMetaDTO struct {
	FileNodeDTO
	Sha256    string `json:"sha256,omitempty"`
	StorageID string `json:"storageId,omitempty"`
}

// FilePropertiesDTO 属性详情(目录含子项统计)。
type FilePropertiesDTO struct {
	FileNodeDTO
	ChildCount int64  `json:"childCount,omitempty"` // 子项数量(目录)
	TotalSize  int64  `json:"totalSize,omitempty"`  // 子项合计大小(目录)
	Sha256     string `json:"sha256,omitempty"`
	StorageID  string `json:"storageId,omitempty"`
}

// ============================================================================
// 上传相关响应 DTO
// ============================================================================

// UploadInitResultDTO 上传初始化响应(需要上传分片)。
type UploadInitResultDTO struct {
	UploadID  string `json:"uploadId"`
	Uploaded  []int  `json:"uploaded"`  // 已上传分片索引列表(断点续传)
	ChunkSize int64  `json:"chunkSize"` // 分片大小
}

// UploadInstantResultDTO 秒传响应。
type UploadInstantResultDTO struct {
	Instant bool        `json:"instant"` // true=秒传成功
	Node    FileNodeDTO `json:"node"`
}

// UploadChunkResultDTO 分片上传响应。
type UploadChunkResultDTO struct {
	Index    int `json:"index"`    // 当前分片序号
	Uploaded int `json:"uploaded"` // 累计已上传分片数
}

// UploadCompleteResultDTO 合并完成响应。
type UploadCompleteResultDTO struct {
	Node FileNodeDTO `json:"node"`
}

// UploadStatusResultDTO 上传状态查询响应(断点续传)。
type UploadStatusResultDTO struct {
	UploadID string `json:"uploadId"`
	Uploaded []int  `json:"uploaded"`
}

// ============================================================================
// 文本内容相关响应 DTO
// ============================================================================

// TextContentDTO 获取文本内容响应(限 5MB)。
type TextContentDTO struct {
	Path      string `json:"path"`
	Content   string `json:"content"`
	UpdatedAt string `json:"updatedAt"`
	Size      int64  `json:"size"`
	MIME      string `json:"mime"`
}

// ContentConflictDTO 文本内容冲突响应(409)。
type ContentConflictDTO struct {
	CurrentUpdatedAt string `json:"currentUpdatedAt"`
}

// ============================================================================
// 搜索结果响应 DTO
// ============================================================================

// SearchResultDTO 全文检索结果。
type SearchResultDTO struct {
	Items []FileNodeDTO `json:"items"`
	Total int64         `json:"total"`
}
