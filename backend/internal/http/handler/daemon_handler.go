// Package handler — 独立进程(scanner/stats/indexer)状态代理。
//
// 该 handler 代理前端请求到三个独立进程的 HTTP API:
//   - scanner  :8091 (/health, /status, /trigger)
//   - stats    :8092 (/health, /status, /trigger)
//   - indexer  :8090 (/health, /search, /trigger)
//
// 路由:
//   - GET  /admin/scanner/status
//   - POST /admin/scanner/trigger
//   - POST /admin/scanner/trigger/:name
//   - GET  /admin/scanner/config
//   - POST /admin/scanner/config
//   - GET  /admin/stats-daemon/status
//   - POST /admin/stats-daemon/trigger
//   - POST /admin/stats-daemon/trigger/:name
//   - GET  /admin/stats-daemon/config
//   - POST /admin/stats-daemon/config
//   - GET  /admin/indexer/status
//   - POST /admin/indexer/reindex
package handler

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"time"

	"github.com/gin-gonic/gin"
	"go.uber.org/zap"

	"scloud/internal/http/response"
	"scloud/internal/pkg/daemonauth"
	"scloud/internal/pkg/logger"
)

// DaemonAddr 独立进程地址配置。
type DaemonAddr struct {
	Scanner string // scanner HTTP 地址,如 http://localhost:8091
	Stats   string // stats HTTP 地址,如 http://localhost:8092
	Indexer string // indexer HTTP 地址,如 http://localhost:8090
}

// DaemonHandler 独立进程代理 handler。
type DaemonHandler struct {
	addrs  DaemonAddr
	client *http.Client
	token  string // SCLOUD_DAEMON_TOKEN,非空时随请求转发(daemon 侧强制校验)
}

// NewDaemonHandler 创建独立进程代理 handler。
// token 取自 SCLOUD_DAEMON_TOKEN:不转发会让"已设置 token 的部署"
// 所有代理调用被 daemon 以 401 拒绝,状态面板因此永远不可用。
func NewDaemonHandler(addrs DaemonAddr) *DaemonHandler {
	return &DaemonHandler{
		addrs:  addrs,
		client: &http.Client{Timeout: 10 * time.Second},
		token:  daemonauth.Token(),
	}
}

// newDaemonRequest 构造带共享 token 的 daemon 请求(无请求体)。
func (h *DaemonHandler) newDaemonRequest(ctx context.Context, method, baseURL, path string) (*http.Request, error) {
	return h.newDaemonRequestWithBody(ctx, method, baseURL, path, nil)
}

// newDaemonRequestWithBody 同 newDaemonRequest,但允许携带请求体
// (如 indexer 搜索代理需要原样转发原始 JSON body)。
//
// 必须复用本函数而不是手写 http.NewRequest:daemon 侧配置了 SCLOUD_DAEMON_TOKEN 时,
// 缺少 X-Daemon-Token 的调用一律 401,而"手工构造请求"正是此前漏掉该头的入口。
func (h *DaemonHandler) newDaemonRequestWithBody(ctx context.Context, method, baseURL, path string, body io.Reader) (*http.Request, error) {
	req, err := http.NewRequestWithContext(ctx, method, baseURL+path, body)
	if err != nil {
		return nil, err
	}
	if h.token != "" {
		req.Header.Set(daemonauth.TokenHeader, h.token)
	}
	return req, nil
}

// classifyDaemonError 将 daemon 的非 2xx 响应归类为可读原因(不含内部细节)。
func classifyDaemonError(status int) string {
	switch status {
	case http.StatusUnauthorized:
		return "daemon 认证失败(HTTP 401):检查双方 SCLOUD_DAEMON_TOKEN 是否一致"
	case http.StatusForbidden:
		return "daemon 拒绝访问(HTTP 403):未配置 token 时仅允许同机访问"
	case http.StatusNotFound:
		return "daemon 无此端点(HTTP 404):主进程与 daemon 版本可能不一致"
	default:
		return fmt.Sprintf("daemon 返回 HTTP %d", status)
	}
}

// daemonScannerNames scanner 进程注册的扫描器白名单
// (与 cmd/scloud-scanner/main.go 中 Register 的 Name() 对应)。
var daemonScannerNames = map[string]struct{}{
	"recycle":     {},
	"version":     {},
	"orphan":      {},
	"consistency": {},
	"blob_gc":     {},
	"dedup":       {},
}

// daemonStatsNames stats 进程注册的收集器白名单
// (与 cmd/scloud-stats/main.go 中 Register 的 Name() 对应)。
var daemonStatsNames = map[string]struct{}{
	"user":     {},
	"storage":  {},
	"system":   {},
	"filetype": {},
}

// proxyGet 代理 GET 请求到目标地址。
//
// 状态码语义:daemon 未配置 → 200 + enabled:false(前端展示"未启用");
// daemon 不可达 → 502(对外不透传底层错误详情,只记日志)。
func (h *DaemonHandler) proxyGet(c *gin.Context, baseURL, path string) {
	if baseURL == "" {
		c.JSON(http.StatusOK, response.OK(map[string]any{
			"enabled": false,
			"message": "daemon not configured",
		}))
		return
	}

	req, err := h.newDaemonRequest(c.Request.Context(), http.MethodGet, baseURL, path)
	if err != nil {
		response.RespondError(c, err)
		return
	}

	resp, err := h.client.Do(req)
	if err != nil {
		logger.Warn("daemon: proxy get failed", zap.String("url", baseURL+path), zap.Error(err))
		c.JSON(http.StatusBadGateway, response.OK(map[string]any{
			"enabled": true,
			"online":  false,
			"error":   "无法连接(daemon 未启动或地址不可达)",
		}))
		return
	}
	defer resp.Body.Close()

	// 上游非 2xx 必须显式归因:此前统一回 200 + 错误体,前端按
	// "online !== false" 会把它显示成"在线",导致状态面板长期失真。
	// 保持 ApiResult code=0(前端可解包渲染"离线 + 原因"),HTTP 用 502。
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		msg := classifyDaemonError(resp.StatusCode)
		logger.Warn("daemon: proxy get non-2xx",
			zap.String("url", baseURL+path), zap.Int("status", resp.StatusCode))
		c.JSON(http.StatusBadGateway, response.OK(map[string]any{
			"enabled": true,
			"online":  false,
			"error":   msg,
		}))
		return
	}

	body, _ := io.ReadAll(resp.Body)
	var data any
	_ = json.Unmarshal(body, &data)
	c.JSON(http.StatusOK, response.OK(data))
}

// proxyPost 代理 POST 请求。
//
// 状态码语义:daemon 未配置 → 503;构造请求失败 → 500(respondError);
// daemon 不可达 → 502(对外不透传底层错误详情,只记日志)。
func (h *DaemonHandler) proxyPost(c *gin.Context, baseURL, path string) {
	if baseURL == "" {
		response.RespondError(c, response.NewApiError(response.ErrCodeDaemonNotConfigured, "daemon 未配置"))
		return
	}

	req, err := h.newDaemonRequest(c.Request.Context(), http.MethodPost, baseURL, path)
	if err != nil {
		response.RespondError(c, err)
		return
	}

	resp, err := h.client.Do(req)
	if err != nil {
		logger.Warn("daemon: proxy post failed", zap.String("url", baseURL+path), zap.Error(err))
		response.RespondError(c, response.NewApiError(response.ErrCodeDaemonUnavailable,
			"无法连接 daemon(未启动或地址不可达)"))
		return
	}
	defer resp.Body.Close()

	// 触发类请求失败必须返回非 0 业务码,前端才会提示"触发失败";
	// 若沿用 200 + 错误体,页面会误报成功。
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		msg := classifyDaemonError(resp.StatusCode)
		logger.Warn("daemon: proxy post non-2xx",
			zap.String("url", baseURL+path), zap.Int("status", resp.StatusCode))
		response.RespondError(c, response.NewApiError(response.ErrCodeDaemonUnavailable, msg))
		return
	}

	body, _ := io.ReadAll(resp.Body)
	var data any
	_ = json.Unmarshal(body, &data)
	c.JSON(http.StatusOK, response.OK(data))
}

// ============================================================================
// Scanner
// ============================================================================

// GetScannerStatus GET /admin/scanner/status
func (h *DaemonHandler) GetScannerStatus(c *gin.Context) {
	h.proxyGet(c, h.addrs.Scanner, "/status")
}

// TriggerScanner POST /admin/scanner/trigger
func (h *DaemonHandler) TriggerScanner(c *gin.Context) {
	h.proxyPost(c, h.addrs.Scanner, "/trigger")
}

// TriggerScannerOne POST /admin/scanner/trigger/:name
func (h *DaemonHandler) TriggerScannerOne(c *gin.Context) {
	name := c.Param("name")
	if !validDaemonName(daemonScannerNames, name) {
		c.JSON(http.StatusBadRequest, response.Fail(response.ErrCodeParamInvalid, "无效的扫描器名称"))
		return
	}
	h.proxyPost(c, h.addrs.Scanner, "/trigger/"+name)
}

// GetScannerConfig GET /admin/scanner/config
func (h *DaemonHandler) GetScannerConfig(c *gin.Context) {
	h.proxyGet(c, h.addrs.Scanner, "/config")
}

// ReloadScannerConfig POST /admin/scanner/config
func (h *DaemonHandler) ReloadScannerConfig(c *gin.Context) {
	h.proxyPost(c, h.addrs.Scanner, "/config")
}

// ============================================================================
// Stats
// ============================================================================

// GetStatsStatus GET /admin/stats-daemon/status
func (h *DaemonHandler) GetStatsStatus(c *gin.Context) {
	h.proxyGet(c, h.addrs.Stats, "/status")
}

// TriggerStats POST /admin/stats-daemon/trigger
func (h *DaemonHandler) TriggerStats(c *gin.Context) {
	h.proxyPost(c, h.addrs.Stats, "/trigger")
}

// TriggerStatsOne POST /admin/stats-daemon/trigger/:name
func (h *DaemonHandler) TriggerStatsOne(c *gin.Context) {
	name := c.Param("name")
	if !validDaemonName(daemonStatsNames, name) {
		c.JSON(http.StatusBadRequest, response.Fail(response.ErrCodeParamInvalid, "无效的收集器名称"))
		return
	}
	h.proxyPost(c, h.addrs.Stats, "/trigger/"+name)
}

// GetStatsConfig GET /admin/stats-daemon/config
func (h *DaemonHandler) GetStatsConfig(c *gin.Context) {
	h.proxyGet(c, h.addrs.Stats, "/config")
}

// ReloadStatsConfig POST /admin/stats-daemon/config
func (h *DaemonHandler) ReloadStatsConfig(c *gin.Context) {
	h.proxyPost(c, h.addrs.Stats, "/config")
}

// ============================================================================
// Indexer
// ============================================================================

// GetIndexerStatus GET /admin/indexer/status
func (h *DaemonHandler) GetIndexerStatus(c *gin.Context) {
	h.proxyGet(c, h.addrs.Indexer, "/health")
}

// Reindex POST /admin/indexer/reindex
func (h *DaemonHandler) Reindex(c *gin.Context) {
	h.proxyPost(c, h.addrs.Indexer, "/trigger")
}

// SearchProxy POST /admin/indexer/search — 代理搜索(给管理后台用)
func (h *DaemonHandler) SearchProxy(c *gin.Context) {
	if h.addrs.Indexer == "" {
		response.RespondError(c, response.NewApiError(response.ErrCodeDaemonNotConfigured, "indexer 未配置"))
		return
	}

	// 转发请求体(带 X-Daemon-Token;缺该头时配置了 token 的部署会 401)
	req, err := h.newDaemonRequestWithBody(
		c.Request.Context(), http.MethodPost, h.addrs.Indexer, "/search", c.Request.Body,
	)
	if err != nil {
		response.RespondError(c, err)
		return
	}
	req.Header.Set("Content-Type", "application/json")

	resp, err := h.client.Do(req)
	if err != nil {
		logger.Warn("daemon: indexer search proxy failed", zap.Error(err))
		c.JSON(http.StatusBadGateway, response.OK(map[string]any{
			"online": false,
		}))
		return
	}
	defer resp.Body.Close()

	body, _ := io.ReadAll(resp.Body)
	var data any
	_ = json.Unmarshal(body, &data)
	c.JSON(http.StatusOK, response.OK(data))
}

// validDaemonName 校验 daemon 触发名是否在注册名单白名单内。
// 白名单校验可防止把任意路径段拼接进代理 URL(SSRF/路径穿越)。
func validDaemonName(whitelist map[string]struct{}, name string) bool {
	_, ok := whitelist[name]
	return ok
}
