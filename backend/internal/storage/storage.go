// Package storage 定义统一的存储抽象层接口。
// 后端可插拔:local / s3 / webdav_proxy 等驱动各自实现 Storage 接口。
// Manager 按 storage_id 或路径前缀路由到对应驱动。
// 此文件为不可变契约,接口说明见 docs/architecture/backend.md。
package storage

import (
	"context"
	"io"
	"time"
)

// Storage 统一存储接口,所有驱动(local/s3/webdav_proxy)均需实现。
type Storage interface {
	// ---- 读 ----
	// Get 读取整个对象,返回 ReadCloser 和元信息。
	Get(ctx context.Context, p string) (io.ReadCloser, *ObjectInfo, error)
	// RangeGet 读取对象指定字节范围(off 为偏移,length 为长度,-1 表示到末尾)。
	RangeGet(ctx context.Context, p string, off, length int64) (io.ReadCloser, error)

	// ---- 写 ----
	// Put 上传单个对象(完整写入)。
	Put(ctx context.Context, p string, r io.Reader, size int64, mime string) error
	// PutPart 上传分片(uploadID 标识一次分片上传会话)。
	// part 为 0-based 分片序号(与业务层一致);驱动内部自行转换为
	// 后端要求的基数(如 S3 PartNumber 为 1-based,驱动内 +1)。
	PutPart(ctx context.Context, uploadID, p string, part int, r io.Reader, size int64) error
	// CompleteMultipart 合并分片,完成上传。
	CompleteMultipart(ctx context.Context, uploadID, p string) error
	// AbortMultipart 取消分片上传,清理临时分片。
	AbortMultipart(ctx context.Context, uploadID, p string) error

	// ---- 管理 ----
	// Delete 删除对象。
	Delete(ctx context.Context, p string) error
	// Stat 获取对象元信息(不读内容)。
	Stat(ctx context.Context, p string) (*ObjectInfo, error)
	// List 列举指定前缀下的对象,返回 ObjectEntry 通道。
	// recursive=true 时递归列举。
	// 契约:调用方必须逐条检查 ObjectEntry.Err(非 nil 即表示列举过程中出错),
	// 不能仅依赖通道关闭判断成功。
	List(ctx context.Context, prefix string, recursive bool) (<-chan ObjectEntry, error)
	// Copy 同存储内复制对象。
	Copy(ctx context.Context, src, dst string) error
	// Move 同存储内重命名/移动对象。
	Move(ctx context.Context, src, dst string) error
}

// ObjectInfo 对象元信息。
type ObjectInfo struct {
	Size    int64
	ModTime time.Time
	ETag    string
	MIME    string
}

// ObjectEntry List 方法的列举条目。
//
// 契约(调用方必须检查 Err):Err 是通道内的错误信道。遍历过程中发生错误时,
// 驱动会下发一条仅含 Err 的条目,随后关闭通道。调用方必须逐条检查 entry.Err
// (非 nil 即中止或记录),否则会把列举错误当作"正常结束/空结果"而静默漏处理。
type ObjectEntry struct {
	Path    string
	Size    int64
	ModTime time.Time
	IsDir   bool
	ETag    string
	Err     error
}

// Manager 多后端路由管理器。
// 持有 map[storageID]Storage,按 node 的 storage_id 或路径前缀路由到对应驱动。
type Manager interface {
	// Get 按 storageID 获取对应的 Storage 实例。
	Get(storageID string) (Storage, error)
	// Route 按挂载点路径前缀路由到对应的 Storage 实例。
	Route(path string) (Storage, error)
	// CopyCross 跨存储复制:源 Get + 目标 Put 流式搬运。
	CopyCross(ctx context.Context, srcStorageID, srcPath, dstStorageID, dstPath string) error
}
