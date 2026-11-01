// Package server 封装 Gin HTTP 引擎,提供统一的中间件链与生命周期管理。
//
// 中间件顺序(全局):SecurityHeaders → Recover → Logger → CORS → RateLimit → MaxBody(/dav 豁免)。
// Auth、EnforceAppPasswordScope、UserRateLimit 按路由组按需挂载,不在此全局链中。
package server

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"hash/fnv"
	"net"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gin-gonic/gin"
	"go.uber.org/zap"
	"golang.org/x/time/rate"

	"scloud/internal/config"
	"scloud/internal/http/middleware"
	"scloud/internal/http/response"
	"scloud/internal/pkg/logger"
)

// envTrustedProxies 可信代理网段环境变量(逗号分隔的 IP/CIDR)。
const envTrustedProxies = "SCLOUD_TRUSTED_PROXIES"

// envLogLevel gin 模式回退读取的日志级别环境变量(与 SCLOUD_ 前缀绑定约定一致)。
const envLogLevel = "SCLOUD_LOG_LEVEL"

// envAllowedOrigins 允许的跨域来源(逗号分隔),优先级高于 config.yaml 的
// http.allowed_origins。生产部署换域名时无需改配置文件即可生效。
const envAllowedOrigins = "SCLOUD_ALLOWED_ORIGINS"

// Server 封装 *gin.Engine 与 *http.Server,管理 HTTP 生命周期。
type Server struct {
	engine      *gin.Engine
	httpServer  *http.Server
	limiter     *keyedLimiter // 每 IP 层(全局中间件,认证前即可生效)
	userLimiter *keyedLimiter // 每用户层(需要认证后才有 userID,挂在 authed/admin 组)
	started     atomic.Bool   // 防止重复 Listen
}

// NewServer 创建 Gin 引擎并注册全局中间件链。
//
// 全局中间件顺序:SecurityHeaders → Recover → Logger → CORS → RateLimit → MaxBody。
// 路由组级别的 Auth 中间件由 router.Register 按需挂载。
//
// gin 模式按环境变量 SCLOUD_LOG_LEVEL 判断(debug → DebugMode,否则 ReleaseMode)。
// 需要按配置精确控制时使用 NewServerWithLog。
func NewServer(cfg config.HTTPConfig, officeBaseURL, webdavPrefix string) *Server {
	return NewServerWithLog(cfg, officeBaseURL, webdavPrefix, os.Getenv(envLogLevel))
}

// NewServerWithLog 按日志级别创建 Gin 引擎与全局中间件链。
//
// 参数:
//   - cfg: HTTP 配置
//   - officeBaseURL: Office 协作服务地址(用于 CSP 指令拼接)
//   - webdavPrefix: WebDAV 挂载前缀(如 /dav);该前缀下的请求不做请求体大小限制
//     (WebDAV 的 PUT/COPY 需要流式搬运大文件,且自身有配额约束),否则会被全局
//     MaxRequestBody 把大文件上传/复制截断。
//   - logLevel: 日志级别(debug/info/warn/error),debug 使用 DebugMode,其余 ReleaseMode
func NewServerWithLog(cfg config.HTTPConfig, officeBaseURL, webdavPrefix, logLevel string) *Server {
	if strings.EqualFold(strings.TrimSpace(logLevel), "debug") {
		gin.SetMode(gin.DebugMode)
	} else {
		gin.SetMode(gin.ReleaseMode)
	}

	engine := gin.New()

	// 1. SecurityHeaders — 安全响应头(首位置,确保限流/CORS 等提前中断也带上)
	engine.Use(securityHeadersMiddleware(cfg.PublicURL, officeBaseURL, cfg.TrustProxy))

	// 2. Recover — 捕获 panic,返回 500
	engine.Use(gin.Recovery())

	// 3. Logger — 请求日志(方法/路径/状态码/耗时)
	engine.Use(requestLogger())

	// 4. CORS — 跨域资源共享(Origin 白名单校验)
	//
	// 优先级:环境变量 SCLOUD_ALLOWED_ORIGINS > config.yaml 的 http.allowed_origins
	// > http.public_url。
	//
	// 为什么需要环境变量覆盖:config.yaml 里的默认值是开发期端口
	// (localhost:3000/8080/5300 等),生产部署换域名/端口时必须改配置才能用 ——
	// 实测用 vite preview 以生产构建跑在 :3100 时,登录直接被拒「跨域来源不在
	// 允许列表」。容器化部署下改配置文件远不如注入环境变量方便,这里补上。
	allowedOrigins := cfg.AllowedOrigins
	if env := strings.TrimSpace(os.Getenv(envAllowedOrigins)); env != "" {
		parts := strings.Split(env, ",")
		merged := make([]string, 0, len(parts)+len(allowedOrigins))
		for _, p := range parts {
			if p = strings.TrimSpace(p); p != "" {
				merged = append(merged, p)
			}
		}
		if len(merged) > 0 {
			allowedOrigins = merged
		}
	}
	if len(allowedOrigins) == 0 && cfg.PublicURL != "" {
		allowedOrigins = []string{cfg.PublicURL}
	}
	engine.Use(corsMiddleware(allowedOrigins))

	// 5. RateLimit — 每 IP 限流(令牌桶)
	//
	// IP 是**共享维度**:NAT/反代出口下几百个用户共用一个 IP,只靠这一层
	// 会让"少数用户突发"把同出口的所有人都限掉(R8 性能 #6)。因此服务端
	// 另有"每用户"一层(见 UserRateLimitMiddleware),挂在认证之后的路由组上:
	// 两层叠加后,IP 层只作为粗粒度兜底,真正的公平性由用户层保证。
	limiter := newKeyedLimiter(rateRPS(cfg), rateBurst(cfg))
	engine.Use(rateLimitMiddleware(limiter))

	// 6. MaxBody — 请求体大小上限(普通接口;分片上传接口的单片体积受此约束)
	if cfg.MaxRequestBody > 0 {
		engine.Use(maxBodyMiddleware(cfg.MaxRequestBody, webdavPrefix))
	}

	// 信任代理头:
	//   - trust_proxy=false: 不信任任何代理头,ClientIP 即 TCP 对端地址
	//   - trust_proxy=true:  按环境变量 SCLOUD_TRUSTED_PROXIES(逗号分隔 IP/CIDR),
	//     未设置时默认仅信任本机 127.0.0.1
	_ = engine.SetTrustedProxies(trustedProxies(cfg.TrustProxy))

	//
	// 超时设置。
	//
	// 此前这里只有 Addr/Handler,四个超时字段全是零值(永不超时):单个连接可以
	// 无限期占用 goroutine 与文件描述符,慢速攻击可低成本耗尽资源。
	//
	// 但**不能**简单地把 ReadTimeout/WriteTimeout 设成固定值:
	//   - WriteTimeout 会截断"报文小、耗时长"的响应 —— /files/download 的流式
	//     下载与目录 zip 打包都是这类,120s 写不完就会被切断;
	//   - ReadTimeout 会截断带停顿的 WebDAV 分片 PUT(客户端边算边传)。
	// 而 maxBodyMiddleware 恰恰对 /dav 整体豁免了请求体上限,一边豁免 body
	// 限制、一边用全局读超时把截断重新引进来,是机制层面自相矛盾。
	//
	// 因此只设这两个**不作用于在途请求**的超时:
	//   - ReadHeaderTimeout:只覆盖"连接建立 → 请求头读完"这一段,防慢速攻击;
	//   - IdleTimeout:只覆盖 keep-alive 两次请求之间的空闲期,请求体一旦进入
	//     读取阶段计时就归 ReadTimeout(零值=不限)管,不影响大文件上传。
	// 读写超时保持 0,长流式请求不受影响。
	// 每用户限流层:阈值来自配置,<=0 表示不启用(保持"只有 IP 层"的旧行为)。
	var userLimiter *keyedLimiter
	if cfg.UserRateRPS > 0 && cfg.UserRateBurst > 0 {
		userLimiter = newKeyedLimiter(cfg.UserRateRPS, cfg.UserRateBurst)
	}

	srv := &Server{
		engine:      engine,
		limiter:     limiter,
		userLimiter: userLimiter,
		httpServer: &http.Server{
			Addr:              cfg.Addr,
			Handler:           engine,
			ReadHeaderTimeout: 15 * time.Second,
			IdleTimeout:       120 * time.Second,
		},
	}

	return srv
}

// trustedProxies 解析可信代理列表。
func trustedProxies(trust bool) []string {
	if !trust {
		return []string{}
	}
	if v := strings.TrimSpace(os.Getenv(envTrustedProxies)); v != "" {
		var out []string
		for _, p := range strings.Split(v, ",") {
			p = strings.TrimSpace(p)
			if p != "" {
				out = append(out, p)
			}
		}
		if len(out) > 0 {
			return out
		}
	}
	// 默认仅信任本机反向代理
	return []string{"127.0.0.1"}
}

// maxBodyMiddleware 用 http.MaxBytesReader 包裹请求体,超限读取时返回 400 + 4002。
// 注:MaxBytesReader 产生的 *http.MaxBytesError 目前由 BindJSON 当成一般绑定
// 错误处理,不会映射为 413;若需要语义化的 413,应在 RespondError 里单独识别。
// 仅在读取超出上限时生效,不影响依赖 Content-Length 的上传流程的正常读取。
//
// exemptPrefix 下的请求(默认 WebDAV /dav)不做限制:WebDAV 的 PUT/COPY 需要流式
// 搬运大文件,若套用全局上限会把大文件上传/复制截断。WebDAV 自身有配额约束,
// 即便放开请求体上限也不会突破存储配额。
func maxBodyMiddleware(max int64, exemptPrefix string) gin.HandlerFunc {
	return func(c *gin.Context) {
		if exemptPrefix != "" && strings.HasPrefix(c.Request.URL.Path, exemptPrefix) {
			c.Next()
			return
		}
		c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, max)
		c.Next()
	}
}

// securityHeadersMiddleware 设置安全响应头,作为后端侧纵深防御。
//
// 为什么需要:前端 index.html 里的 CSP meta 只作用于它所在的那个 HTML 文档,
// 覆盖不到 /preview、/thumbnail、/files/content、/files/download 这类直接返回
// 用户上传内容的响应。这些响应 Content-Type 各异且非 HTML,缺少 nosniff 时
// 浏览器会自行做 MIME 嗅探,放大"用户可控内容被以非预期类型解释"的风险。
//
// 各响应头取值说明:
//   - X-Content-Type-Options: nosniff —— 禁止 MIME 嗅探,一律按 Content-Type 解释。
//   - X-Frame-Options: SAMEORIGIN —— 本服务的响应无需被外站嵌入;取 SAMEORIGIN
//     而非 DENY,保留同源页面 iframe 内部套用同源子资源的能力(如应用面板)。
//   - Referrer-Policy: strict-origin-when-cross-origin —— 跨站只发源信息,
//     避免 /preview?ticket=... 这类带凭证的 URL 经 Referer 外泄。
//   - Strict-Transport-Security —— 仅在确认为 HTTPS 时下发。默认 http.public_url
//     为 http:// 时不设置,否则会把一个纯内网 HTTP 站点锁进浏览器强制跳转黑名单。
//
// buildCSPDirective 依据对外公开 URL 与 office 协作服务地址动态拼出 CSP。
//
// 关键:connect-src 必须包含 office 服务的 ws(s)/http(s) 源与公开 URL 源,二者都从
// 配置推导(而非写死域名),换域名/端口/协议时 CSP 自动跟随,不会发生"配了新 office
// 地址但 CSP 没改 → 协作 WebSocket 被浏览器拦截"(前端 index.html 同源占位 {{CSP}} 同理)。
// 其余指令保持与原前端 index.html meta 一致。
func buildCSPDirective(publicURL, officeBaseURL, frameAncestors string) string {
	origins := []string{"'self'"}
	if u, err := url.Parse(publicURL); err == nil && u.Host != "" {
		origins = append(origins, u.Scheme+"://"+u.Host)
	}
	if u, err := url.Parse(officeBaseURL); err == nil && u.Host != "" {
		wsScheme, httpScheme := "ws", "http"
		if u.Scheme == "https" {
			wsScheme, httpScheme = "wss", "https"
		}
		origins = append(origins, wsScheme+"://"+u.Host, httpScheme+"://"+u.Host)
	}
	connectSrc := strings.Join(origins, " ")
	// meta CSP 无法表达 frame-ancestors,必须由响应头下发;空值默认 'self',
	// 防止外站用 iframe 嵌套登录页/桌面(点击劫持)。
	if strings.TrimSpace(frameAncestors) == "" {
		frameAncestors = "'self'"
	}
	return fmt.Sprintf(
		"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; "+
			"img-src 'self' data: blob: https:; media-src 'self' blob:; font-src 'self' data:; "+
			"connect-src %s; worker-src 'self' blob:; frame-src 'self' https:; "+
			"object-src 'none'; base-uri 'self'; form-action 'self'; "+
			"frame-ancestors %s",
		connectSrc, frameAncestors,
	)
}

// cspFrameAncestors 读取 frame-ancestors 指令（默认 'self'）。
//
// index.html 的 meta CSP 无法表达 frame-ancestors，必须由响应头下发；
// 否则外站可用 iframe 嵌套登录页/桌面实施点击劫持。
func cspFrameAncestors() string {
	return strings.TrimSpace(os.Getenv("SCLOUD_CSP_FRAME_ANCESTORS"))
}

// trustForwardedProto 决定是否采信 X-Forwarded-Proto。
//
// 仅在 trust_proxy=true **且显式配置了可信代理网段**时采信：否则直连客户端
// 伪造该头就能让服务端下发 HSTS —— 从「缺失」变成「可被操纵」。
func trustForwardedProto(trustProxy bool) bool {
	if !trustProxy {
		return false
	}
	return strings.TrimSpace(os.Getenv("SCLOUD_TRUSTED_PROXIES")) != ""
}

func securityHeadersMiddleware(publicURL, officeBaseURL string, trustProxy bool) gin.HandlerFunc {
	hsts := strings.HasPrefix(strings.ToLower(strings.TrimSpace(publicURL)), "https://")
	readXFP := trustForwardedProto(trustProxy)
	frameAncestors := cspFrameAncestors()
	return func(c *gin.Context) {
		h := c.Writer.Header()
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("X-Frame-Options", "SAMEORIGIN")
		h.Set("Referrer-Policy", "strict-origin-when-cross-origin")
		// Content-Security-Policy —— 动态生成:connect-src 放行 office 协作 WS 源与公开 URL。
		h.Set("Content-Security-Policy", buildCSPDirective(publicURL, officeBaseURL, frameAncestors))
		// HSTS:public_url 为 https 或请求本身走 TLS;反代终止 TLS 时,
		// 仅在显式配置可信代理网段后才采信 X-Forwarded-Proto。
		if hsts || c.Request.TLS != nil ||
			(readXFP && strings.EqualFold(c.GetHeader("X-Forwarded-Proto"), "https")) {
			h.Set("Strict-Transport-Security", "max-age=31536000")
		}
		c.Next()
	}
}

// Engine 返回底层 *gin.Engine,供路由注册使用。
func (s *Server) Engine() *gin.Engine {
	return s.engine
}

// Start 同步绑定端口后非阻塞启动 HTTP 服务器。
// 绑定失败(端口占用等)直接返回错误给调用方,不再假启动。
func (s *Server) Start() error {
	if s.started.Swap(true) {
		return fmt.Errorf("server: already started")
	}
	ln, err := net.Listen("tcp", s.httpServer.Addr)
	if err != nil {
		s.started.Store(false)
		return fmt.Errorf("server: listen %s: %w", s.httpServer.Addr, err)
	}
	logger.Info("http: server starting", zap.String("addr", s.httpServer.Addr))
	go func() {
		if err := s.httpServer.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			logger.Error("http: server failed", zap.Error(err))
		}
	}()
	return nil
}

// StartTLS 同步绑定端口后非阻塞启动 HTTPS 服务器。
// 证书加载或端口绑定失败直接返回错误给调用方。
func (s *Server) StartTLS(certFile, keyFile string) error {
	if s.started.Swap(true) {
		return fmt.Errorf("server: already started")
	}
	cer, err := tls.LoadX509KeyPair(certFile, keyFile)
	if err != nil {
		s.started.Store(false)
		return fmt.Errorf("server: load tls cert: %w", err)
	}
	tlsCfg := &tls.Config{
		MinVersion:   tls.VersionTLS12,
		Certificates: []tls.Certificate{cer},
	}
	ln, err := net.Listen("tcp", s.httpServer.Addr)
	if err != nil {
		s.started.Store(false)
		return fmt.Errorf("server: listen %s: %w", s.httpServer.Addr, err)
	}
	logger.Info("https: server starting(TLS)", zap.String("addr", s.httpServer.Addr))
	go func() {
		if err := s.httpServer.Serve(tls.NewListener(ln, tlsCfg)); err != nil && !errors.Is(err, http.ErrServerClosed) {
			logger.Error("https: server failed", zap.Error(err))
		}
	}()
	return nil
}

// Shutdown 优雅关闭 HTTP 服务器,等待进行中的请求完成(最多 30s),
// 同时停止限流器后台清理 goroutine。
func (s *Server) Shutdown() error {
	if s.limiter != nil {
		s.limiter.Close()
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if err := s.httpServer.Shutdown(ctx); err != nil {
		return fmt.Errorf("server: shutdown: %w", err)
	}
	logger.Info("http: server stopped")
	return nil
}

// ============================================================================
// 中间件实现
// ============================================================================

// requestLogger 请求日志中间件,记录方法/路径/状态码/耗时。
//
// 日志级别策略(降噪):
//   - 5xx:Error(便于告警,必须保留)。
//   - 探活路径(/health 等)与 WebDAV 探测方法(PROPFIND/OPTIONS):Debug,
//     避免健康检查与 WebDAV 客户端轮询淹没业务日志。
//   - 其余:Info。
func requestLogger() gin.HandlerFunc {
	return func(c *gin.Context) {
		start := time.Now()
		c.Next()
		latency := time.Since(start)

		method := c.Request.Method
		path := c.Request.URL.Path
		status := c.Writer.Status()
		fields := []zap.Field{
			zap.String("method", method),
			zap.String("path", path),
			zap.Int("status", status),
			zap.Duration("latency", latency),
			zap.String("ip", c.ClientIP()),
		}

		switch {
		case status >= 500:
			logger.Error("http request", fields...)
		case isHealthPath(path) || isWebDAVProbe(method, path):
			logger.Debug("http request", fields...)
		default:
			logger.Info("http request", fields...)
		}
	}
}

// isHealthPath 判断是否为探活/健康检查路径(如 /health、/api/v1/system/health)。
func isHealthPath(path string) bool {
	if path == "/health" {
		return true
	}
	return strings.HasSuffix(path, "/health") ||
		strings.HasSuffix(path, "/healthz") ||
		strings.HasSuffix(path, "/readyz") ||
		strings.HasSuffix(path, "/livez")
}

// isWebDAVProbe 判断是否为 WebDAV 探测请求(PROPFIND/OPTIONS)。
// WebDAV 客户端会频繁发送这两类请求,正常级别下会淹没业务日志。
func isWebDAVProbe(method, path string) bool {
	switch method {
	case "PROPFIND", "OPTIONS":
		return strings.HasPrefix(path, "/dav")
	default:
		return false
	}
}

// corsMiddleware CORS 跨域中间件,允许常见方法和头。
// allowedOrigins 为允许的 Origin 白名单;为空时拒绝所有跨域请求。
func corsMiddleware(allowedOrigins []string) gin.HandlerFunc {
	// 预处理: 构建白名单 set, 去除尾部斜杠
	originSet := make(map[string]bool, len(allowedOrigins))
	for _, o := range allowedOrigins {
		originSet[strings.TrimRight(o, "/")] = true
	}

	return func(c *gin.Context) {
		origin := c.Request.Header.Get("Origin")
		if origin == "" {
			c.Next()
			return
		}
		// Origin 白名单校验: 仅允许配置中的 Origin。返回统一 JSON 错误体,
		// 避免裸 403(客户端无法解析错误原因)。
		if !originSet[strings.TrimRight(origin, "/")] {
			c.AbortWithStatusJSON(http.StatusForbidden,
				response.Fail(response.ErrCodeNoPermission, "跨域来源不在允许列表"))
			return
		}
		c.Header("Access-Control-Allow-Origin", origin)
		c.Header("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS, HEAD")
		c.Header("Access-Control-Allow-Headers", "Authorization, Content-Type, X-Requested-With, X-File-Path, X-Upload-Id")
		c.Header("Access-Control-Expose-Headers", "Content-Disposition, Content-Length, Content-Range")
		c.Header("Access-Control-Allow-Credentials", "true")
		c.Header("Access-Control-Max-Age", "86400")

		if c.Request.Method == http.MethodOptions {
			c.AbortWithStatus(http.StatusNoContent)
			return
		}
		c.Next()
	}
}

// ipLimiterShardCount 限流器分片数,按 key 哈希分散锁竞争。
const ipLimiterShardCount = 16

// keyedLimiter 按任意字符串 key 限流的令牌桶集合。
//
// 原名为 ipLimiter(key 只传客户端 IP);引入"每用户限流"后同一套实现要同时
// 服务两个维度,故改名为 keyedLimiter —— key 的语义由调用方决定
// (IP 字符串 / 用户 ID),这里只负责"按 key 分桶 + 分片加锁 + 空闲回收"。
//
// 按 key 哈希分散到多个分片,每片独立加锁,避免单把全局 Mutex
// 在高并发下成为瓶颈。
// 内置后台清理 goroutine,定期移除超过 maxIdle 未使用的条目,防止内存泄漏。
// 通过 Close 停止清理 goroutine(server 关闭时调用)。
type keyedLimiter struct {
	shards   [ipLimiterShardCount]ipLimiterShard
	rps      rate.Limit
	burst    int
	maxIdle  time.Duration // 条目最大空闲时间,超过则被清理
	stop     chan struct{}
	stopOnce sync.Once
}

// ipLimiterShard 单个分片:独立锁 + 条目表。
type ipLimiterShard struct {
	mu       sync.Mutex
	limiters map[string]*ipEntry
}

// ipEntry 记录限流器及其最后访问时间。
type ipEntry struct {
	limiter  *rate.Limiter
	lastSeen time.Time
}

func newKeyedLimiter(rps, burst int) *keyedLimiter {
	l := &keyedLimiter{
		rps:     rate.Limit(rps),
		burst:   burst,
		maxIdle: 10 * time.Minute,
		stop:    make(chan struct{}),
	}
	for i := range l.shards {
		l.shards[i].limiters = make(map[string]*ipEntry)
	}
	// 启动后台清理 goroutine
	go l.cleanupLoop()
	return l
}

// Close 停止后台清理 goroutine(幂等)。
func (l *keyedLimiter) Close() {
	l.stopOnce.Do(func() {
		close(l.stop)
	})
}

// shardFor 按 key 的 FNV-1a 哈希定位分片。
func (l *keyedLimiter) shardFor(key string) *ipLimiterShard {
	h := fnv.New32a()
	_, _ = h.Write([]byte(key))
	return &l.shards[h.Sum32()%ipLimiterShardCount]
}

func (l *keyedLimiter) get(key string) *rate.Limiter {
	shard := l.shardFor(key)
	shard.mu.Lock()
	defer shard.mu.Unlock()
	entry, ok := shard.limiters[key]
	if !ok {
		entry = &ipEntry{
			limiter:  rate.NewLimiter(l.rps, l.burst),
			lastSeen: time.Now(),
		}
		shard.limiters[key] = entry
	}
	entry.lastSeen = time.Now()
	return entry.limiter
}

// cleanupLoop 定期清理超过 maxIdle 未访问的条目,直到 stop 被关闭。
func (l *keyedLimiter) cleanupLoop() {
	ticker := time.NewTicker(5 * time.Minute)
	defer ticker.Stop()
	for {
		select {
		case <-l.stop:
			return
		case <-ticker.C:
			now := time.Now()
			for i := range l.shards {
				shard := &l.shards[i]
				shard.mu.Lock()
				for ip, entry := range shard.limiters {
					if now.Sub(entry.lastSeen) > l.maxIdle {
						delete(shard.limiters, ip)
					}
				}
				shard.mu.Unlock()
			}
		}
	}
}

// rateLimitMiddleware 每 IP 令牌桶限流,复用传入的 limiter(其清理 goroutine 由 server 关闭时停止)。
func rateLimitMiddleware(limiter *keyedLimiter) gin.HandlerFunc {
	return func(c *gin.Context) {
		if !limiter.get(c.ClientIP()).Allow() {
			c.Abort()
			response.RespondError(c, response.NewApiError(
				response.ErrCodeRateLimited, "请求过于频繁,请稍后再试"))
			return
		}
		c.Next()
	}
}

// rateLimitByUserMiddleware 每用户令牌桶限流。
//
// 为什么需要这一层:每 IP 限流把"同一个出口 IP 上的所有用户"当作一个主体。
// NAT 出口、反代、办公网 Wi-Fi 都会让几百人共用一个 IP,于是少数人的突发
// 会把所有人的请求一起限掉(R8 性能 #6)。挂在认证之后的路由组上后,
// 限流主体变成账号本身 —— 单用户突发只影响自己,同出口的其他人不受牵连。
//
// 未取到 userID(理论上是认证组之后的异常态)时降级为按 IP 判定,
// 宁可回到粗粒度也不能放行。
func rateLimitByUserMiddleware(limiter *keyedLimiter) gin.HandlerFunc {
	return func(c *gin.Context) {
		key := strconv.FormatInt(middleware.GetUserID(c), 10)
		if key == "0" {
			key = "ip:" + c.ClientIP()
		}
		if !limiter.get(key).Allow() {
			c.Abort()
			response.RespondError(c, response.NewApiError(
				response.ErrCodeRateLimited, "请求过于频繁,请稍后再试"))
			return
		}
		c.Next()
	}
}

// UserRateLimitMiddleware 暴露每用户限流中间件,供路由组(authed/admin)挂载。
// 未配置每用户阈值时返回 nil,调用方跳过挂载即可保持旧行为。
func (s *Server) UserRateLimitMiddleware() gin.HandlerFunc {
	if s == nil || s.userLimiter == nil {
		return nil
	}
	return rateLimitByUserMiddleware(s.userLimiter)
}

// rateRPS / rateBurst 读取每 IP 限流阈值,配置缺失或非法时回落到历史默认值
// (100 req/s,突发 200)—— 限流参数写错不该让服务起不来,也不该变成"不限流"。
func rateRPS(cfg config.HTTPConfig) int {
	if cfg.RateRPS > 0 {
		return cfg.RateRPS
	}
	return 100
}

func rateBurst(cfg config.HTTPConfig) int {
	if cfg.RateBurst > 0 {
		return cfg.RateBurst
	}
	return 200
}
