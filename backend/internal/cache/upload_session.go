// Package cache 的上传会话公共结构。
//
// upload_session.go 定义分片上传会话在 Redis 中的唯一序列化结构,
// 作为写入方(upload_service)与读取方(cleanup_task / orphan_scanner)的
// 单一事实来源,避免三份定义 JSON tag 漂移导致会话解析失效。
package cache

// UploadSession 分片上传会话(Redis JSON 序列化结构)。
//
// JSON tag 为项目既有的驼峰格式,与历史写入格式兼容,不得更改。
// CreatedAt 为 Unix 秒(int64),零值表示未知(旧数据兼容)。
type UploadSession struct {
	UploadID    string `json:"uploadId"`
	UserID      int64  `json:"userId"`
	Path        string `json:"path"`
	Name        string `json:"name"`
	FullPath    string `json:"fullPath"`
	Size        int64  `json:"size"`
	Sha256      string `json:"sha256"`
	StorageID   string `json:"storageId"`
	StoragePath string `json:"storagePath"`
	TotalParts  int    `json:"totalParts"`
	ChunkSize   int64  `json:"chunkSize"`
	Mtime       int64  `json:"mtime"`
	CreatedAt   int64  `json:"createdAt"`
}

// UploadPendingPrefix 分片上传临时路径前缀(存储后端内路径)。
// 分片通过 PutPart(uploadID, UploadPendingPath(uploadID), ...) 写入该目录,
// Complete 时合并为 blob,孤儿清理(cleanup_task / orphan_scanner)共用此常量。
const UploadPendingPrefix = ".uploads/pending/"

// UploadPendingPath 返回指定上传会话的分片临时目录路径: .uploads/pending/<uploadID>。
func UploadPendingPath(uploadID string) string {
	return UploadPendingPrefix + uploadID
}
