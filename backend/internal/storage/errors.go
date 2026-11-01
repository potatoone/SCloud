// Package storage 定义统一的存储抽象层接口。
// 此文件定义存储层通用错误,供所有驱动和 Manager 使用。
package storage

import "errors"

// ============================================================================
// 存储层通用错误
// ============================================================================

var (
	// ErrNotFound 对象不存在。
	ErrNotFound = errors.New("storage: object not found")

	// ErrAlreadyExists 对象已存在。
	ErrAlreadyExists = errors.New("storage: object already exists")

	// ErrPermissionDenied 权限不足(路径越界等)。
	ErrPermissionDenied = errors.New("storage: permission denied")

	// ErrUnsupportedOperation 驱动不支持该操作。
	ErrUnsupportedOperation = errors.New("storage: unsupported operation")

	// ErrInvalidPath 路径非法。
	ErrInvalidPath = errors.New("storage: invalid path")

	// ErrUploadNotFound 分片上传会话不存在。
	ErrUploadNotFound = errors.New("storage: multipart upload not found")

	// ErrPartNotFound 指定分片不存在。
	ErrPartNotFound = errors.New("storage: part not found")

	// ErrStorageNotRegistered 存储后端未注册(Manager 中找不到对应 storageID)。
	ErrStorageNotRegistered = errors.New("storage: storage backend not registered")

	// ErrRouteNotFound 按路径前缀路由时未找到匹配的挂载点。
	ErrRouteNotFound = errors.New("storage: no mount point matched the path")

	// ErrUnknownDriver 未知的驱动类型。
	ErrUnknownDriver = errors.New("storage: unknown driver")

	// ErrConfigInvalid 存储后端配置无效。
	ErrConfigInvalid = errors.New("storage: invalid backend config")

	// ErrDecryptionFailed 凭证解密失败。
	ErrDecryptionFailed = errors.New("storage: credential decryption failed")
)

// ============================================================================
// 驱动类型常量
// ============================================================================

const (
	// DriverLocal 本地磁盘驱动。
	DriverLocal = "local"

	// DriverS3 S3 兼容驱动(MinIO/COS/OSS 等)。
	DriverS3 = "s3"

	// DriverWebDAV WebDAV 中转驱动。
	DriverWebDAV = "webdav"
)
