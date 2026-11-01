// Package response 定义全部错误码常量及 HTTP 状态映射。
// 错误码区间:1xxx 认证 / 2xxx 权限 / 3xxx 资源 / 4xxx 参数 / 5xxx 服务端。
// 与 API 文档(docs/api/README.md)严格对应。
package response

import (
	"net/http"

	"go.uber.org/zap"

	"scloud/internal/pkg/logger"
)

// ============================================================================
// 错误码常量
// ============================================================================

const (
	// ---- 认证类 1000-1999 ----
	ErrCodeUnauthorized    = 1001 // 未登录
	ErrCodeTokenExpired    = 1002 // token 已过期
	ErrCodeTokenRevoked    = 1004 // token/票据已被吊销
	ErrCodeAccountDisabled = 1003 // 账号已禁用
	// ErrCodeInvalidCredentials 原 1004 → 1005
	ErrCodeInvalidCredentials  = 1005 // 用户名或密码错误
	ErrCodeOAuthStateInvalid   = 1012 // OAuth state 校验失败（原 1005，与 InvalidCredentials 冲突，移至空闲值）
	ErrCodeOAuthTokenExchange  = 1006 // OAuth code 换 token 失败
	ErrCodeOAuthUserInfoFailed = 1007 // OAuth 用户信息获取失败
	ErrCodeOAuthUserNotAllowed = 1008 // OAuth 用户未注册且不允许自动建
	ErrCodeOAuthIdentityBound  = 1009 // 该第三方身份已绑定其他用户
	ErrCodeOrgSyncFailed       = 1010 // 组织同步失败(连接 IdP/LDAP 出错)
	ErrCodeOrgSyncRunning      = 1011 // 组织同步进行中,请勿重复触发
	ErrCodeAccountFrozen       = 1013 // 账号已冻结(软删除,可恢复)
	// ErrCodeCleanupRunning 清理任务进行中(HTTP 409)。
	//
	// 必须独立于 ErrCodeTooManyRequests(429):那样客户端会按"限流"退避重试,
	// 而这里要表达的是"别重复点,已经在干活了" —— 退避重试同样拿不到锁,
	// 还会让运维误以为系统在高负载。
	ErrCodeCleanupRunning = 1014 // 清理任务进行中,请勿重复触发

	// ---- 权限类 2000-2999 ----
	ErrCodeNoPermission   = 2001 // 无操作权限
	ErrCodeQuotaExceeded  = 2002 // 存储配额不足
	ErrCodeShareNeedPass  = 2003 // 分享需密码
	ErrCodeSharePassWrong = 2004 // 分享密码错误

	// ---- 资源类 3000-3999 ----
	ErrCodeNotFound       = 3001 // 文件/目录不存在
	ErrCodeAlreadyExists  = 3002 // 同名已存在
	ErrCodeShareExpired   = 3003 // 分享已过期
	ErrCodeShareExhausted = 3004 // 分享下载次数已用尽
	ErrCodeFileConflict   = 3005 // 文件已被修改,冲突

	// ---- 参数类 4000-4999 ----
	ErrCodeParamMissing = 4001 // 参数缺失
	ErrCodeParamInvalid = 4002 // 参数格式错误
	ErrCodeFileTooLarge = 4003 // 文件过大
	ErrCodeNotTextFile  = 4004 // 非文本文件不可编辑
	// ErrCodeTooManyRequests 触发频率限制 / 失败锁定(HTTP 429)。
	// 独立于 ErrCodeParamInvalid:限流不是"参数错误",客户端需要据此退避重试。
	ErrCodeTooManyRequests = 4005
	// ErrCodeRateLimited 全局限流中间件(每 IP / 每用户令牌桶)专用业务码。
	// 与 4005 的区别:4005 是「登录/分享密码失败锁定」等业务语义,由 service 判定;
	// 4290 由中间件在进入 handler 之前产生,历史上以裸 gin.H 下发且未登记,
	// 现纳入统一错误码表与 HTTPStatus 映射,避免未知码回退 500。
	ErrCodeRateLimited = 4290
	// ErrCodeMissingWriteBase 覆盖写缺少乐观锁基准(HTTP 400)。
	//
	// 必须独立于 ErrCodeFileConflict(3005)与 ErrCodeFileTooLarge(4003):
	// 前端 doc-editor.ts / slide-editor.ts 对 3005 的处理是"判定为多端冲突 →
	// 自动刷新基准后 800ms 重试",若缺基准也复用 3005,在基准始终取不到的场景
	// 下会变成一轮又一轮的退避重试循环,而重试同样无基准 → 静默重复提交。
	ErrCodeMissingWriteBase = 4006

	// ---- 服务端 5000-5999 ----
	ErrCodeStorageWriteFail = 5001 // 存储写入失败
	ErrCodeHashMismatch     = 5002 // hash 校验失败
	ErrCodeDatabaseError    = 5003 // 数据库错误
	// ErrCodeMaintenanceDisabled 维护能力未装配(HTTP 501)。
	//
	// 用于"端点存在但依赖未注入"的场景(如清理 handler 没配起来):不能返回 200
	// 静默成功,也不能回退 500 让人以为是数据崩了 —— 它是明确的"能力未启用"。
	ErrCodeMaintenanceDisabled = 5010 // 维护能力未装配

	// ---- office 协作服务 5020-5029 ----
	ErrCodeOfficeNotConfigured = 5021 // 协作服务未部署/未配置
	ErrCodeOfficeAuthFailed    = 5022 // office 内部调用鉴权失败

	// ---- daemon 代理 5030-5039 ----
	// 此前 daemon 代理的 502/503 复用了 5003(数据库错误),导致 status 与
	// HTTPStatus(5003)=500 不一致,客户端按业务码分支时无法区分「daemon 没配」
	// 与「数据库坏了」。这里给代理链路独立码,状态映射仍保持 503/502 的代理语义。
	ErrCodeDaemonNotConfigured = 5030 // daemon / indexer 未配置(HTTP 503)
	ErrCodeDaemonUnavailable   = 5031 // daemon 不可达或上游非 2xx(HTTP 502)
)

// ============================================================================
// ApiError — 携带错误码的错误类型
// ============================================================================

// ApiError 携带业务错误码的错误类型,供 service 层返回,
// handler 层调用 HTTPStatus() 映射为 HTTP 状态码。
type ApiError struct {
	Code    int
	Message string
}

// Error 实现 error 接口。
func (e *ApiError) Error() string {
	return e.Message
}

// NewApiError 创建一个 ApiError。
func NewApiError(code int, msg string) *ApiError {
	return &ApiError{Code: code, Message: msg}
}

// 预置常用错误,供 service 层直接 return。
var (
	ErrUnauthorized       = NewApiError(ErrCodeUnauthorized, "未登录")
	ErrTokenExpired       = NewApiError(ErrCodeTokenExpired, "token 已过期")
	ErrTokenRevoked       = NewApiError(ErrCodeTokenRevoked, "票据已被吊销")
	ErrAccountDisabled    = NewApiError(ErrCodeAccountDisabled, "账号已禁用")
	ErrInvalidCredentials = NewApiError(ErrCodeInvalidCredentials, "用户名或密码错误")
	ErrAccountFrozen      = NewApiError(ErrCodeAccountFrozen, "账号已冻结")
	ErrNoPermission       = NewApiError(ErrCodeNoPermission, "无操作权限")
	ErrQuotaExceeded      = NewApiError(ErrCodeQuotaExceeded, "存储配额不足")
	ErrNotFound           = NewApiError(ErrCodeNotFound, "文件/目录不存在")
	ErrAlreadyExists      = NewApiError(ErrCodeAlreadyExists, "同名已存在")
	ErrFileConflict       = NewApiError(ErrCodeFileConflict, "文件已被修改")
	ErrParamMissing       = NewApiError(ErrCodeParamMissing, "参数缺失")
	ErrParamInvalid       = NewApiError(ErrCodeParamInvalid, "参数格式错误")
	ErrFileTooLarge       = NewApiError(ErrCodeFileTooLarge, "文件过大")
	ErrNotTextFile        = NewApiError(ErrCodeNotTextFile, "非文本文件不可编辑")
	// ErrTooManyRequests 频率限制 / 失败锁定(鉴权爆破、分享密码爆破等)。
	ErrTooManyRequests = NewApiError(ErrCodeTooManyRequests, "尝试次数过多,请稍后再试")
	// ErrMissingWriteBase 覆盖写请求缺少乐观锁基准(baseUpdatedAt / If-Match)。
	ErrMissingWriteBase = NewApiError(ErrCodeMissingWriteBase, "缺少乐观锁基准,请先获取文件元信息再保存")
	ErrStorageWriteFail = NewApiError(ErrCodeStorageWriteFail, "存储写入失败")
	ErrHashMismatch     = NewApiError(ErrCodeHashMismatch, "hash 校验失败")
	ErrDatabaseError    = NewApiError(ErrCodeDatabaseError, "数据库错误")
)

// ============================================================================
// HTTP 状态映射
// ============================================================================

// HTTPStatus 将业务错误码映射为合适的 HTTP 状态码。
// handler 层在返回错误响应时调用此函数设置 HTTP status。
func HTTPStatus(code int) int {
	switch code {
	// 认证类
	case ErrCodeUnauthorized, ErrCodeTokenExpired, ErrCodeAccountDisabled,
		ErrCodeAccountFrozen, ErrCodeTokenRevoked,
		ErrCodeInvalidCredentials, ErrCodeOAuthStateInvalid,
		ErrCodeOAuthTokenExchange, ErrCodeOAuthUserInfoFailed:
		return http.StatusUnauthorized // 401
	case ErrCodeOAuthUserNotAllowed:
		return http.StatusForbidden // 403
	case ErrCodeOAuthIdentityBound:
		return http.StatusConflict // 409
	case ErrCodeOrgSyncFailed:
		return http.StatusBadGateway // 502
	case ErrCodeOrgSyncRunning:
		return http.StatusConflict // 409
	case ErrCodeCleanupRunning:
		return http.StatusConflict // 409

	// 权限类
	case ErrCodeNoPermission, ErrCodeQuotaExceeded,
		ErrCodeShareNeedPass, ErrCodeSharePassWrong:
		return http.StatusForbidden // 403

	// 资源类
	case ErrCodeNotFound:
		return http.StatusNotFound // 404
	case ErrCodeAlreadyExists, ErrCodeFileConflict:
		return http.StatusConflict // 409
	case ErrCodeShareExpired, ErrCodeShareExhausted:
		return http.StatusGone // 410

	// 参数类
	case ErrCodeParamMissing, ErrCodeParamInvalid,
		ErrCodeFileTooLarge, ErrCodeNotTextFile,
		ErrCodeMissingWriteBase:
		return http.StatusBadRequest // 400

	// 限流 / 失败锁定
	case ErrCodeTooManyRequests, ErrCodeRateLimited:
		return http.StatusTooManyRequests // 429

	// 服务端
	case ErrCodeStorageWriteFail, ErrCodeHashMismatch, ErrCodeDatabaseError:
		return http.StatusInternalServerError // 500
	case ErrCodeMaintenanceDisabled:
		return http.StatusNotImplemented // 501

	// office 协作服务
	case ErrCodeOfficeNotConfigured:
		return http.StatusServiceUnavailable // 503
	case ErrCodeOfficeAuthFailed:
		return http.StatusUnauthorized // 401

	// daemon 代理:保持 503/502 的代理语义,不再复用 5003(其映射为 500)
	case ErrCodeDaemonNotConfigured:
		return http.StatusServiceUnavailable // 503
	case ErrCodeDaemonUnavailable:
		return http.StatusBadGateway // 502

	default:
		// 未映射的错误码:回退 500,并记录 Warn 便于及时发现新增错误码遗漏映射。
		logger.Warn("response: unmapped error code, fallback to 500",
			zap.Int("code", code))
		return http.StatusInternalServerError // 500
	}
}
