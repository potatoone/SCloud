// Package webdav 的 HTTP handler。
//
// handler.go 包装 golang.org/x/net/webdav.Handler:
//   - 每个请求按认证用户构造 per-user 前缀(/dav/<username>)。
//   - 集成 Auth + Log 中间件 + webdav.Handler。
//   - 支持 OPTIONS/PROPFIND/PROPPATCH/MKCOL/GET/HEAD/PUT/DELETE/COPY/MOVE/LOCK/UNLOCK。
//
// 路径映射:
//
//	WebDAV: /dav/<username>/docs/report.pdf
//	  → 用户空间 /docs/report.pdf
//	  → permission_service.Check(user, /docs/report.pdf, action)
//	  → storage manager 路由到对应存储后端
package webdav

import (
	"context"
	"net/http"
	"strconv"
	"strings"

	"go.uber.org/zap"
	"golang.org/x/net/webdav"

	"scloud/internal/cache"
	"scloud/internal/config"
	"scloud/internal/http/request"
	"scloud/internal/models"
	"scloud/internal/pkg/logger"
	"scloud/internal/repository"
	"scloud/internal/storage"
)

// ============================================================================
// Deps — Handler 的全部依赖
// ============================================================================

// Deps 聚合 WebDAV Handler 的全部依赖项。
// 由上层(cmd/wire)构造并注入。
type Deps struct {
	// Auth 认证器(Basic Auth + Bearer Token)
	Auth *Authenticator
	// NodeRepo 节点仓储(查询 sc_nodes 元数据)
	NodeRepo repository.NodeRepository
	// UserRepo 用户仓储(按名解析规范用户名,消除大小写变体导致的个人空间错位 P0-5)
	UserRepo repository.UserRepository
	// FileSvc 文件服务(创建目录)
	FileSvc FileMkdirer
	// OpSvc 文件操作服务(删除/重命名/移动)
	OpSvc FileOperator
	// PermSvc 权限校验服务
	PermSvc PermissionChecker
	// StorageMgr 存储管理器(多后端路由)
	StorageMgr storage.Manager
	// DefaultStorageID 默认存储后端 ID
	DefaultStorageID string
	// Redis 缓存客户端(锁系统使用,nil 则禁用锁)
	Redis *cache.Redis
	// Config WebDAV 配置
	Config config.WebDAVConfig
	// RateLimiter 速率限制器(可选,nil 则不启用防暴力破解)
	RateLimiter *RateLimiter
	// PersonalSpaceEnsurer 确保用户个人空间(/home/<username>)存在。
	// WebDAV 首次访问某用户空间时自愈式补建,避免"账号存在但 /home/<username> 404"
	// (账号经 create-admin CLI / 早期引导创建、未走 OnUserCreated 流程时易发)。
	// nil 则跳过(不强制依赖)。
	PersonalSpaceEnsurer PersonalSpaceEnsurer
}

// PersonalSpaceEnsurer 确保指定用户的个人空间已创建(幂等)。
// 由 service.UserService.OnUserCreated 实现。
type PersonalSpaceEnsurer interface {
	OnUserCreated(ctx context.Context, username string, userID int64)
}

// ============================================================================
// Handler — WebDAV HTTP handler
// ============================================================================

// Handler 包装 webdav.Handler,集成鉴权/日志中间件。
// 每个请求按认证用户构造 per-user 前缀,确保用户间隔离。
type Handler struct {
	middleware  *Middleware
	fs          *DBFileSystem
	ls          webdav.LockSystem
	cfg         config.WebDAVConfig
	rateLimiter *RateLimiter
	userRepo    repository.UserRepository
	ensurer     PersonalSpaceEnsurer
}

// NewHandler 创建 WebDAV handler 实例。
// 根据 Config.EnableLock 决定使用 Redis 锁系统还是空锁系统。
func NewHandler(deps Deps) *Handler {
	fs := NewDBFileSystem(
		deps.NodeRepo,
		deps.FileSvc,
		deps.OpSvc,
		deps.PermSvc,
		deps.StorageMgr,
		deps.DefaultStorageID,
	)

	var ls webdav.LockSystem
	if deps.Config.EnableLock && deps.Redis != nil {
		ls = NewRedisLockSystem(deps.Redis, deps.Config.LockTTL)
	} else {
		ls = NewNoopLockSystem()
	}

	return &Handler{
		middleware:  NewMiddleware(deps.Auth),
		fs:          fs,
		ls:          ls,
		cfg:         deps.Config,
		rateLimiter: deps.RateLimiter,
		userRepo:    deps.UserRepo,
		ensurer:     deps.PersonalSpaceEnsurer,
	}
}

// ServeHTTP 处理 WebDAV 请求。
// 内部链式调用 RateLimit(可选) → Auth → Log → webdav dispatch。
// RateLimit 始终放在 Auth 之前,确保未认证请求也有限速保护。
func (h *Handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	handler := h.middleware.Auth(h.middleware.Log(http.HandlerFunc(h.handleWebDAV)))
	if h.rateLimiter != nil {
		h.rateLimiter.RateLimit(handler).ServeHTTP(w, r)
		return
	}
	handler.ServeHTTP(w, r)
}

// handleWebDAV 核心处理逻辑:
// 1. 从 context 获取认证用户。
// 2. 从 URL 路径提取用户名。
// 3. 校验路径用户名与认证用户匹配(或 admin)。
// 4. 构造 per-user 前缀,创建 webdav.Handler 分发请求。
func (h *Handler) handleWebDAV(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	userCtx := UserFromContext(ctx)
	if userCtx == nil {
		http.Error(w, "Unauthorized", http.StatusUnauthorized)
		return
	}

	authUsername := UsernameFromContext(ctx)

	// 从 URL 路径提取用户名: /dav/<username>/...
	pathUsername := extractPathUsername(r.URL.Path, h.cfg.Prefix)

	// 个人空间的"家目录"以认证态的规范用户名(homeUsername)为准,而非 URL 里的原始大小写。
	// 此前用 pathUsername(URL 大小写)直接拼 /home/<pathUsername>:当 URL 大小写与存储
	// 用户名不一致(如登录后用 /dav/alice 但账号是 Alice)时,会映射到错误/不存在的个人
	// 空间,表现为 403 或空间错位(P0-5)。现改为大小写无关比较,home 始终用规范用户名。
	//
	// 注意:webdav.Handler 的 Prefix 必须与"请求 URL 的逐字大小写"一致才能正确剥离前缀,
	// 否则相对路径解析失败 → 404。因此 Prefix 用 URL 原始 pathUsername,home 用规范用户名,
	// 二者分离:URL /dav/Alice 与 /dav/alice 都能正确剥离并映射到同一规范空间 /home/alice。
	homeUsername := authUsername
	var target *models.User
	if pathUsername != "" && !strings.EqualFold(pathUsername, authUsername) {
		// 非本人空间:仅 admin 可访问他人空间
		if userCtx.Role != "admin" {
			http.Error(w, "Forbidden", http.StatusForbidden)
			return
		}
		// admin 访问他人空间:把 URL 里的用户名按存储规范形态解析,
		// 避免 URL 大小写与存储不一致导致映射到错误/不存在的个人空间(P0-5)。
		target, err := h.userRepo.FindByUsername(ctx, pathUsername)
		if err != nil || target == nil {
			http.Error(w, "Not Found", http.StatusNotFound)
			return
		}
		// 用规范用户名兜底防穿越(".."/"."/保留名经 Join("/home", x) 被扭曲到空间根之外)。
		if !request.ValidateUsername(target.Username) {
			http.Error(w, "Bad Request", http.StatusBadRequest)
			return
		}
		homeUsername = target.Username
	}

	// 自愈式确保目标个人空间 /home/<homeUsername> 存在。
	// 账号若经 create-admin CLI / 早期引导创建而未走 OnUserCreated,则 /home 缺失,
	// 直接 PROPFIND 根会 404;此处幂等补建(含 ACL),使 WebDAV 根始终可用。
	if h.ensurer != nil && homeUsername != "" {
		targetID := userCtx.UserID
		if pathUsername != "" && !strings.EqualFold(pathUsername, authUsername) {
			if target != nil {
				targetID = target.ID
			}
		}
		if targetID != 0 {
			h.ensurer.OnUserCreated(ctx, homeUsername, targetID)
		}
	}

	// 构造 per-user 前缀:必须用 URL 原始大小写(pathUsername),否则 webdav.Handler
	// 无法按前缀剥离路径 → 404。空路径(仅 /dav/)回退到认证态规范用户名。
	prefixUser := pathUsername
	if prefixUser == "" {
		prefixUser = authUsername
	}
	prefix := strings.TrimRight(h.cfg.Prefix, "/") + "/" + prefixUser

	// WebDAV URL 去掉 /dav/<username> 前缀后得到的是相对个人空间的路径,
	// 需映射回全局虚拟路径 /home/<homeUsername>/<rel>,与 REST 端一致。
	// home 用规范用户名(homeUsername),与 URL 大小写解耦(P0-5)。
	uff := newUserFileSystem(h.fs, homeUsername)

	// 把配额失败标记注入请求 ctx,供库 Handler 返回后判断是否改写状态码。
	ctx, quotaFlag := withQuotaFlag(r.Context())
	r = r.WithContext(ctx)

	// 锁系统按用户命名空间隔离,并把当前请求的 ctx 注入锁系统,
	// 使 Redis 锁操作可随请求取消。x/net/webdav 的 LockSystem 方法不接收
	// ctx/用户名,故只能在构造 per-request handler 前通过 forUser 注入。
	ls := h.ls
	if rls, ok := h.ls.(*RedisLockSystem); ok {
		ls = rls.forUser(homeUsername, ctx)
	}

	// 创建 per-request webdav.Handler
	// (Handler 是轻量结构体,每请求创建开销可忽略)
	handler := &webdav.Handler{
		Prefix:     prefix,
		FileSystem: uff,
		LockSystem: ls,
		Logger:     h.logFunc,
	}

	// PUT 的状态码改写:库层对写入失败的 Close() 错误一律回 405(见 errors.go 注释),
	// 超配额时客户端会看到"方法不支持"。PUT 的响应体极小(成功无体、失败仅短文本),
	// 因此延迟写状态码、按配额标记改写为 507 的开销可忽略。
	var capture *statusCapture
	w2 := w
	if r.Method == http.MethodPut {
		capture = newStatusCapture(w)
		w2 = capture
	}
	handler.ServeHTTP(w2, r)
	if capture != nil {
		if quotaFlag.Load() {
			capture.rewrite(webdav.StatusInsufficientStorage, "Insufficient Storage: storage quota exceeded")
		} else {
			capture.flush()
		}
	}
}

// statusCapture 延迟写入 HTTP 状态码的 ResponseWriter 包装。
//
// 用途:给 handler 一次"在真正输出前改状态码"的机会 —— 只用于 PUT
// (响应体极小、且库层会把一切写入失败硬编码成 405)。
// 普通方法直接透传给原始 ResponseWriter,不产生任何缓冲。
type statusCapture struct {
	http.ResponseWriter
	code    int
	body    []byte
	pending bool
}

func newStatusCapture(w http.ResponseWriter) *statusCapture {
	return &statusCapture{ResponseWriter: w}
}

func (c *statusCapture) WriteHeader(code int) {
	c.code = code
	c.pending = true
}

func (c *statusCapture) Write(b []byte) (int, error) {
	c.body = append(c.body, b...)
	return len(b), nil
}

// flush 按库层给出的状态码原样输出。
func (c *statusCapture) flush() {
	if !c.pending {
		return
	}
	c.pending = false
	code := c.code
	if code == 0 {
		code = http.StatusOK
	}
	c.ResponseWriter.WriteHeader(code)
	if len(c.body) > 0 {
		_, _ = c.ResponseWriter.Write(c.body)
	}
}

// rewrite 用指定状态码与消息覆盖库层给出的响应(仅当尚未真正输出时有效)。
func (c *statusCapture) rewrite(code int, message string) {
	if !c.pending {
		return
	}
	c.pending = false
	hdr := c.ResponseWriter.Header()
	hdr.Del("ETag") // 失败响应不应带成功语义的 ETag
	hdr.Set("Content-Type", "text/plain; charset=utf-8")
	hdr.Set("Content-Length", strconv.Itoa(len(message)+1))
	c.ResponseWriter.WriteHeader(code)
	_, _ = c.ResponseWriter.Write([]byte(message + "\n"))
}

// logFunc 是 webdav.Handler 的 Logger 回调,记录请求错误。
func (h *Handler) logFunc(r *http.Request, err error) {
	if err != nil {
		logger.Warn("webdav handler error",
			zap.String("method", r.Method),
			zap.String("path", r.URL.Path),
			zap.Error(err),
		)
	}
}

// extractPathUsername 从 URL 路径中提取用户名。
// 路径格式: /dav/<username>/... 或 /dav/<username>
// prefix 通常为 /dav。
//
// 严格要求前缀后紧跟 "/"(或整段等于前缀),按 "/" 分段解析首段:
//   - "/dav/user/docs" → "user"
//   - "/dav/user"      → "user"
//   - "/dav" / "/dav/" → ""
//   - "/davadmin/x"    → ""(注意:旧实现用 TrimPrefix 会误剥成 "admin")
//   - "/other/user"    → ""
//
// 返回 "" 表示 URL 不属于 /dav/<user> 形式;调用方据此按自身空间处理,
// 后续 webdav.Handler 会因 Prefix 不匹配返回 404。
func extractPathUsername(urlPath, prefix string) string {
	prefix = strings.TrimRight(prefix, "/")
	if prefix == "" {
		return ""
	}
	if urlPath == prefix {
		return ""
	}
	rest, ok := strings.CutPrefix(urlPath, prefix+"/")
	if !ok {
		// 前缀未以段边界匹配(如 "/davadmin"),不是本服务的 per-user 路径。
		return ""
	}
	if idx := strings.IndexByte(rest, '/'); idx >= 0 {
		return rest[:idx]
	}
	return rest
}
