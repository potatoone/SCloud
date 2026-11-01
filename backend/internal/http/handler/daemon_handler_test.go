package handler

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
)

// 解析 ApiResult 信封,断言 code 与 data。
func decodeEnvelope(t *testing.T, body string) (int, map[string]any) {
	t.Helper()
	var out struct {
		Code int            `json:"code"`
		Data map[string]any `json:"data"`
	}
	if err := json.Unmarshal([]byte(body), &out); err != nil {
		t.Fatalf("响应不是合法 JSON: %v, body=%s", err, body)
	}
	return out.Code, out.Data
}

// HANDLER-001: 代理转发 SCLOUD_DAEMON_TOKEN,并在上游非 2xx 时给出可读归因
func TestDaemonProxyTokenAndErrorClassification(t *testing.T) {
	gin.SetMode(gin.TestMode)
	t.Setenv("SCLOUD_DAEMON_TOKEN", "tok-123")

	// 目标 daemon:校验 token,正确时返回状态数据
	var gotToken string
	daemon := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotToken = r.Header.Get("X-Daemon-Token")
		if gotToken != "tok-123" {
			http.Error(w, `{"error":"unauthorized"}`, http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"scanners":[{"name":"recycle","success":true}]}`))
	}))
	defer daemon.Close()

	h := NewDaemonHandler(DaemonAddr{Scanner: daemon.URL})
	r := gin.New()
	r.GET("/status", h.GetScannerStatus)
	r.POST("/trigger", h.TriggerScanner)

	// 1) 正常:token 已转发,返回 200 且透传 daemon 数据
	w := httptest.NewRecorder()
	r.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/status", nil))
	if w.Code != http.StatusOK {
		t.Fatalf("在线场景应 200, got %d body=%s", w.Code, w.Body.String())
	}
	if gotToken != "tok-123" {
		t.Fatalf("代理未转发 X-Daemon-Token,daemon 收到 %q", gotToken)
	}
	code, data := decodeEnvelope(t, w.Body.String())
	if code != 0 || data["scanners"] == nil {
		t.Fatalf("应透传 daemon 数据, got code=%d data=%v", code, data)
	}

	// 2) token 不匹配场景:daemon 返回 401 → 502 + online:false + 原因
	reject := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		http.Error(w, `{"error":"unauthorized"}`, http.StatusUnauthorized)
	}))
	defer reject.Close()
	h2 := NewDaemonHandler(DaemonAddr{Scanner: reject.URL})
	r2 := gin.New()
	r2.GET("/status", h2.GetScannerStatus)
	r2.POST("/trigger", h2.TriggerScanner)

	w2 := httptest.NewRecorder()
	r2.ServeHTTP(w2, httptest.NewRequest(http.MethodGet, "/status", nil))
	if w2.Code != http.StatusBadGateway {
		t.Fatalf("上游 401 应映射为 502, got %d body=%s", w2.Code, w2.Body.String())
	}
	code2, data2 := decodeEnvelope(t, w2.Body.String())
	if code2 != 0 || data2["online"] != false || data2["enabled"] != true {
		t.Fatalf("状态查询应保留 code=0 且标记离线, got code=%d data=%v", code2, data2)
	}
	if reason, _ := data2["error"].(string); !strings.Contains(reason, "认证失败") {
		t.Fatalf("应给出认证失败归因, got %q", reason)
	}

	// 3) 触发类请求失败必须返回非 0 业务码(前端才会提示"触发失败")
	w3 := httptest.NewRecorder()
	r2.ServeHTTP(w3, httptest.NewRequest(http.MethodPost, "/trigger", nil))
	if w3.Code != http.StatusBadGateway {
		t.Fatalf("触发失败应 502, got %d body=%s", w3.Code, w3.Body.String())
	}
	code3, _ := decodeEnvelope(t, w3.Body.String())
	if code3 == 0 {
		t.Fatalf("触发失败必须返回非 0 业务码, got code=%d", code3)
	}
}

// HANDLER-002: 未配置地址时的既有语义保持不变
func TestDaemonProxyNotConfigured(t *testing.T) {
	gin.SetMode(gin.TestMode)
	h := NewDaemonHandler(DaemonAddr{})
	r := gin.New()
	r.GET("/status", h.GetScannerStatus)
	r.POST("/trigger", h.TriggerScanner)

	w := httptest.NewRecorder()
	r.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/status", nil))
	if w.Code != http.StatusOK {
		t.Fatalf("未配置时状态查询应 200, got %d", w.Code)
	}
	if code, data := decodeEnvelope(t, w.Body.String()); code != 0 || data["enabled"] != false {
		t.Fatalf("未配置应返回 enabled:false, got code=%d data=%v", code, data)
	}

	w2 := httptest.NewRecorder()
	r.ServeHTTP(w2, httptest.NewRequest(http.MethodPost, "/trigger", nil))
	if w2.Code != http.StatusServiceUnavailable {
		t.Fatalf("未配置时触发应 503, got %d", w2.Code)
	}
}
