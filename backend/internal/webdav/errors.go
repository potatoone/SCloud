// Package webdav 的错误域定义与错误映射适配。
//
// 设计目标:fs.go 等文件系统适配层只与"领域错误"(os.ErrNotExist /
// os.ErrPermission / os.ErrExist 语义 + webdav 包内自定义错误)打交道,
// 不直接依赖 HTTP 业务错误码包(internal/http/response)。x/net/webdav 的
// Handler 会依据 os 语义错误自行映射出 404/403/405/409/423 等 HTTP 状态。
//
// 现状约束:service/repository 层当前仍返回 *response.ApiError(字段 Code)与
// gorm.ErrRecordNotFound。为在不改动其他模块的前提下完成解耦,
// 这里把"外部错误 → 领域错误"的翻译集中封装在 toOsError 一处,
// 由 fs.go 调用;fs.go 因此不再 import response/gorm。
// 待 service 层改为返回领域错误后,只需删除本文件中的映射实现即可。
package webdav

import (
	"context"
	"errors"
	"io/fs"
	"os"
	"sync/atomic"

	"gorm.io/gorm"

	"scloud/internal/http/response"
)

// 配额失败标记(per-request)。
//
// 背景:x/net/webdav 的 handlePut 对文件 Close() 返回的任何错误一律回 405
// (源码含 "TODO(rost): Returning 405 Method Not Allowed might not be appropriate"),
// 它根本不看 os.IsPermission —— 所以超配额 PUT 无论把 errQuotaExceeded 包装成
// 什么,客户端看到的都是 405(实测),既不像"空间不足",也无法与"方法不支持"区分。
//
// 要让客户端拿到语义正确的 507(webdav.StatusInsufficientStorage),只能在库层之外
// 改写状态码,而改写需要知道"失败原因是配额"。
//
// 做法:handleWebDAV 在调用库 Handler 前把一个 *atomic.Bool 注入请求 ctx;
// openWrite 的写入 goroutine 在配额预扣失败时置位;ServeHTTP 返回后由 handler.go
// 按此标记把 405 改写为 507。ctx 每请求独立,天然并发安全。
type quotaFlagKey struct{}

// withQuotaFlag 返回注入了配额失败标记的 ctx 与标记本身。
func withQuotaFlag(ctx context.Context) (context.Context, *atomic.Bool) {
	flag := &atomic.Bool{}
	return context.WithValue(ctx, quotaFlagKey{}, flag), flag
}

// markQuotaExceeded 标记本次请求因配额不足失败(未注入标记时静默忽略)。
func markQuotaExceeded(ctx context.Context) {
	if v, ok := ctx.Value(quotaFlagKey{}).(*atomic.Bool); ok {
		v.Store(true)
	}
}

// errQuotaExceeded 表示存储配额不足的领域错误。
//
// 供 openWrite 在配额预扣失败时返回。**注意**:x/net/webdav 对 OpenFile / Close
// 返回的错误并不按 os 语义映射(PUT 的 Close 错误一律 405),因此该错误值主要供
// 日志与调用方判断;对外的 HTTP 状态码由 handler.go 依据配额标记改写为 507。
// 用 *fs.PathError 承载 fs.ErrPermission:os.IsPermission 只解包 *PathError /
// *LinkError,对 fmt.Errorf("%w") 的包装返回 false(已实测)。
var errQuotaExceeded = &fs.PathError{
	Op:   "write",
	Path: "storage quota exceeded",
	Err:  fs.ErrPermission,
}

// errStorageWrite 表示底层存储写入/落位失败的领域错误。
// 供 openWrite 在 Move 到内容寻址路径失败(非"目标已存在"去重命中)时返回,
// 使客户端得到明确的错误分支,而不是"上传成功但文件内容缺失"的假成功。
var errStorageWrite = &fs.PathError{
	Op:   "write",
	Path: "storage write failed",
	Err:  fs.ErrInvalid,
}

// toOsError 将 service/repository 层错误映射为 os 包语义错误,
// 供 webdav.Handler 正确判断 HTTP 状态码(404/403/409 等)。
//
// 映射表(与解耦前的 response.ApiError.Code 分支保持一致):
//   - gorm.ErrRecordNotFound        → os.ErrNotExist   (404)
//   - response.ErrCodeNotFound      → os.ErrNotExist   (404)
//   - response.ErrCodeAlreadyExists → os.ErrExist      (409/405)
//   - response.ErrCodeNoPermission  → os.ErrPermission (403)
//   - response.ErrCodeQuotaExceeded → os.ErrPermission (403)
//   - 其他业务错误 / 未知错误       → 原样返回
func toOsError(err error) error {
	if err == nil {
		return nil
	}
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return os.ErrNotExist
	}
	var apiErr *response.ApiError
	if errors.As(err, &apiErr) {
		switch apiErr.Code {
		case response.ErrCodeNotFound:
			return os.ErrNotExist
		case response.ErrCodeAlreadyExists:
			return os.ErrExist
		case response.ErrCodeNoPermission, response.ErrCodeQuotaExceeded:
			return os.ErrPermission
		default:
			return err
		}
	}
	return err
}
