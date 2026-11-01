package indexer

import (
	"context"
	"encoding/json"
	"net/http"
	"sync/atomic"
	"time"

	"scloud/internal/pkg/daemonauth"
	"scloud/internal/pkg/logger"

	"go.uber.org/zap"
)

// reindexTimeout 单次全量重建的超时上限,防止卡死任务长期占用。
const reindexTimeout = 1 * time.Hour

// 搜索分页默认值与上限(上限比主进程 SQL 路径的 500 保守:
// 索引进程还要承担自身内存与 Meilisearch 的负载)。
const (
	defaultSearchPageSize = 20
	maxSearchPageSize     = 200
)

// SearchHandler 搜索 HTTP API。
type SearchHandler struct {
	engine  IndexEngine
	reindex func(ctx context.Context) error // 可为 nil:未注入时 /trigger 返回 503
	running atomic.Bool                     // 防止重复触发并发重建
}

// NewSearchHandler 创建搜索 handler。
func NewSearchHandler(engine IndexEngine) *SearchHandler {
	return &SearchHandler{engine: engine}
}

// WithReindex 注入全量重建触发函数(由 IndexerManager.FullReindex 提供)。
func (h *SearchHandler) WithReindex(fn func(ctx context.Context) error) *SearchHandler {
	h.reindex = fn
	return h
}

// Routes 返回需要注册的路由。
//   - GET  /health  — 健康检查
//   - POST /search  — 检索
//   - POST /trigger — 异步触发全量重建索引(主进程 /admin/indexer/reindex 代理此端点)
func (h *SearchHandler) Routes() map[string]http.HandlerFunc {
	return map[string]http.HandlerFunc{
		"/search":  h.handleSearch,
		"/health":  h.handleHealth,
		"/trigger": h.handleTrigger,
	}
}

// handleTrigger 异步触发全量重建索引。
// 重建在后台执行,本请求立即返回;同一时刻只允许一个重建任务。
func (h *SearchHandler) handleTrigger(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, `{"error":"method not allowed"}`, http.StatusMethodNotAllowed)
		return
	}
	if h.reindex == nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "reindex not available"})
		return
	}
	if !h.running.CompareAndSwap(false, true) {
		writeJSON(w, http.StatusConflict, map[string]string{"error": "reindex already running"})
		return
	}

	go func() {
		defer h.running.Store(false)
		ctx, cancel := context.WithTimeout(context.Background(), reindexTimeout)
		defer cancel()
		if err := h.reindex(ctx); err != nil {
			logger.Error("triggered full reindex failed", zap.Error(err))
			return
		}
		logger.Info("triggered full reindex completed")
	}()

	writeJSON(w, http.StatusOK, map[string]any{
		"triggered": true,
		"message":   "full reindex started",
	})
}

func (h *SearchHandler) handleSearch(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, `{"error":"method not allowed"}`, http.StatusMethodNotAllowed)
		return
	}

	var req SearchReq
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid request body"})
		return
	}

	// 分页钳制:未限制的 limit 会把压力直接转嫁给索引引擎。
	if req.PageSize <= 0 {
		req.PageSize = defaultSearchPageSize
	}
	if req.PageSize > maxSearchPageSize {
		req.PageSize = maxSearchPageSize
	}

	// 权限过滤由请求参数(ownerId/groupIds/userIds)决定,"不传 ownerId"
	// 等价于"全库枚举"。未配置 SCLOUD_DAEMON_TOKEN 时 daemonauth 仅放行
	// loopback,同机任意进程都能调用本端点 —— 必须拒绝这类全库搜索;
	// 配置 token 后中间件已校验调用方,主进程的管理员代理搜索正常可用。
	if req.OwnerID <= 0 && daemonauth.Token() == "" {
		writeJSON(w, http.StatusForbidden, map[string]string{
			"error": "cross-user search requires SCLOUD_DAEMON_TOKEN to be configured",
		})
		return
	}

	result, err := h.engine.Search(r.Context(), req)
	if err != nil {
		logger.Error("search failed", zap.Error(err))
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"code": 0,
		"data": result,
	})
}

func (h *SearchHandler) handleHealth(w http.ResponseWriter, r *http.Request) {
	// 依赖探活:引擎若实现 Health,则 Meilisearch 不可达时上报 503,
	// 避免"进程在但检索全挂"的 /health 误报(被主进程 monitor 误判在线)。
	if health, ok := h.engine.(interface{ Health(context.Context) error }); ok {
		if err := health.Health(r.Context()); err != nil {
			writeJSON(w, http.StatusServiceUnavailable, map[string]string{
				"status": "degraded",
				"reason": err.Error(),
			})
			return
		}
	}
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

func writeJSON(w http.ResponseWriter, status int, data any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(data)
}

// StartHTTPServer 启动搜索 HTTP 服务。
func StartHTTPServer(addr string, handler *SearchHandler) error {
	mux := http.NewServeMux()
	for path, fn := range handler.Routes() {
		mux.HandleFunc(path, fn)
	}

	logger.Info("indexer HTTP server starting", zap.String("addr", addr))
	// 监听地址取自配置(默认全部网卡) + 共享 token 认证(SCLOUD_DAEMON_TOKEN / SCLOUD_DAEMON_HOST)
	return daemonauth.ListenAndServe(addr, mux)
}
