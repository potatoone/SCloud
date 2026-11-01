// Package request 定义 HTTP 请求 DTO,带 Gin binding 验证标签。
// 字段与 API 文档(docs/api/README.md)严格对应。
package request

// UploadInitReq 上传初始化 / 秒传检查请求。
// POST /upload/init
type UploadInitReq struct {
	Path   string `json:"path" binding:"required"`               // 目标目录路径
	Name   string `json:"name" binding:"required,min=1,max=255"` // 文件名
	Size   int64  `json:"size" binding:"min=0"`                  // 文件大小(字节)
	Sha256 string `json:"sha256"`                                // 内容 SHA-256(秒传检查用)
	Mtime  int64  `json:"mtime"`                                 // 客户端文件修改时间(Unix 秒)
}

// UploadCompleteReq 合并分片请求。
// POST /upload/complete
type UploadCompleteReq struct {
	UploadID string `json:"uploadId" binding:"required"`           // 上传会话 ID
	Path     string `json:"path" binding:"required"`               // 目标目录路径
	Name     string `json:"name" binding:"required,min=1,max=255"` // 文件名
	Sha256   string `json:"sha256" binding:"required"`             // 最终内容 SHA-256(校验)
}

// UploadAbortReq 取消上传并清理临时分片请求。
// POST /upload/abort
type UploadAbortReq struct {
	UploadID string `json:"uploadId" binding:"required"` // 上传会话 ID
}
