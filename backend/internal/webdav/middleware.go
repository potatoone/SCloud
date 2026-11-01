// Package webdav 的中间件层。
//
// middleware.go 实现:
//   - Auth: 认证中间件(Basic Auth / Bearer Token),失败返回 401 + WWW-Authenticate。
//   - Log:  请求日志中间件(方法/路径/状态码/耗时)。
//
// 认证通过后将 UserContext 和用户名注入 request context,
// 供后续 Handler 和 FileSystem 使用。
package webdav

import (
	"bufio"
	"context"
	"io"
	"net"
	"net/http"
	"time"

	"go.uber.org/zap"

	"scloud/internal/pkg/logger"
	"scloud/internal/service"
)

// ============================================================================
// Context Key — 存储 WebDAV 认证用户信息
// ============================================================================

// ctxKey 是 context key 的类型,避免与其他包冲突。
type ctxKey string

const (
	ctxKeyUser     ctxKey = "webdav_user"
	ctxKeyUsername ctxKey = "webdav_username"
)

// UserFromContext 从 context 中提取当前 WebDAV 用户上下文。
// 供 DBFileSystem 各方法使用。
func UserFromContext(ctx context.Context) *service.UserContext {
	if u, ok := ctx.Value(ctxKeyUser).(*service.UserContext); ok {
		return u
	}
	return nil
}

// UsernameFromContext 从 context 中提取当前 WebDAV 用户名。
// 供 Handler 构造 per-user 前缀使用。
func UsernameFromContext(ctx context.Context) string {
	if s, ok := ctx.Value(ctxKeyUsername).(string); ok {
		return s
	}
	return ""
}

// withUserContext 将用户上下文和用户名注入 context。
func withUserContext(ctx context.Context, user *service.UserContext, username string) context.Context {
	ctx = context.WithValue(ctx, ctxKeyUser, user)
	ctx = context.WithValue(ctx, ctxKeyUsername, username)
	return ctx
}

// ============================================================================
// Middleware — 鉴权 / 日志中间件
// ============================================================================

// Middleware 提供 WebDAV 的鉴权与日志中间件。
type Middleware struct {
	auth *Authenticator
}

// NewMiddleware 创建中间件实例。
func NewMiddleware(auth *Authenticator) *Middleware {
	return &Middleware{auth: auth}
}

// webdavWriteMethods WebDAV 写方法集合(只读应用密码应被拦截)。
var webdavWriteMethods = map[string]bool{
	"PUT": true, "DELETE": true, "MKCOL": true, "COPY": true,
	"MOVE": true, "PROPPATCH": true, "LOCK": true, "POST": true,
}

// Auth 认证中间件。
// 从请求中提取 Basic Auth 或 Bearer Token 进行认证,
// 认证通过后将 UserContext 注入 context,继续执行后续 handler。
// 认证失败返回 401 + WWW-Authenticate: Basic realm="SCloud WebDAV"。
// 只读应用密码对写方法返回 403(R3#4)。
func (m *Middleware) Auth(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		userCtx, username, err := m.auth.Authenticate(r)
		if err != nil {
			w.Header().Set("WWW-Authenticate", AuthRealm)
			http.Error(w, "Unauthorized", http.StatusUnauthorized)
			return
		}
		// R3#4: 只读应用密码拦截写方法(读方法 GET/HEAD/PROPFIND/OPTIONS/UNLOCK 放行)。
		if userCtx.ReadOnly && webdavWriteMethods[r.Method] {
			http.Error(w, "Forbidden: app password is read-only", http.StatusForbidden)
			return
		}
		ctx := withUserContext(r.Context(), userCtx, username)
		// 应用密码限域随 ctx 透传到 DBFileSystem → PermissionService,
		// 使 REST 与 WebDAV 共用同一个判定点(见 service.WithPathScope)。
		ctx = service.WithPathScope(ctx, userCtx.PathPrefix)
		next.ServeHTTP(w, r.WithContext(ctx))
	})
}

// Log 请求日志中间件。
// 记录 WebDAV 请求的方法、路径、状态码和耗时。
func (m *Middleware) Log(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		start := time.Now()

		// 使用 statusRecorder 捕获状态码
		rec := &statusRecorder{ResponseWriter: w, status: http.StatusOK}
		next.ServeHTTP(rec, r)

		duration := time.Since(start)
		logger.Info("webdav request",
			zap.String("method", r.Method),
			zap.String("path", r.URL.Path),
			zap.Int("status", rec.status),
			zap.Duration("duration", duration),
		)
	})
}

// statusRecorder 包装 http.ResponseWriter 以捕获状态码。
//
// 除状态码外,还必须透传底层 ResponseWriter 的可选接口(Flusher/Hijacker/ReaderFrom),
// 否则 webdav.Handler 中的流式响应、http.ServeContent(Range/流式 GET)以及
// 需要连接劫持的场景会因接口丢失而无法工作(Go 的 ResponseWriter 接口类型断言失败)。
type statusRecorder struct {
	http.ResponseWriter
	status int
}

// WriteHeader 捕获状态码。
func (r *statusRecorder) WriteHeader(code int) {
	r.status = code
	r.ResponseWriter.WriteHeader(code)
}

// Flush 透传 http.Flusher(流式响应依赖)。
func (r *statusRecorder) Flush() {
	if f, ok := r.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}

// Hijack 透传 http.Hijacker(连接升级/劫持场景依赖)。
func (r *statusRecorder) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	if h, ok := r.ResponseWriter.(http.Hijacker); ok {
		return h.Hijack()
	}
	return nil, nil, http.ErrNotSupported
}

// ReadFrom 透传 io.ReaderFrom,保留底层实现(如 sendfile)的零拷贝优化。
func (r *statusRecorder) ReadFrom(src io.Reader) (int64, error) {
	if rf, ok := r.ResponseWriter.(io.ReaderFrom); ok {
		return rf.ReadFrom(src)
	}
	return io.Copy(r.ResponseWriter, src)
}

// Unwrap 暴露底层 ResponseWriter,兼容 http.ResponseController 的接口探测。
func (r *statusRecorder) Unwrap() http.ResponseWriter {
	return r.ResponseWriter
}
