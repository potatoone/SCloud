package monitor

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"scloud/internal/pkg/daemonauth"
)

// MON-001: 探测结果分类 —— 在线 / 认证失败 / 无法连接 / 未配置
func TestProbeClassification(t *testing.T) {
	const token = "test-daemon-token"
	t.Setenv("SCLOUD_DAEMON_TOKEN", token)

	// 需要 token 的 daemon(与 daemonauth 中间件行为一致)
	authed := httptest.NewServer(daemonauth.Middleware(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"status":"ok"}`))
	})))
	defer authed.Close()

	// 永远 401 的 daemon(模拟 token 不匹配)
	rejecting := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		http.Error(w, `{"error":"unauthorized"}`, http.StatusUnauthorized)
	}))
	defer rejecting.Close()

	// 已关闭的 daemon(模拟离线)
	offline := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	offlineURL := offline.URL
	offline.Close()

	m := New(token,
		Target{Name: "online", Addr: authed.URL},
		Target{Name: "auth-fail", Addr: rejecting.URL},
		Target{Name: "offline", Addr: offlineURL},
		Target{Name: "disabled", Addr: ""},
	)
	m.probeAll()
	snap := m.Snapshot()

	if st := snap["online"]; !st.Enabled || !st.Online || st.Error != "" || st.LastSeenAt == "" {
		t.Fatalf("在线目标应 Enabled+Online 且有 LastSeenAt,got %+v", st)
	}
	if st := snap["auth-fail"]; !st.Enabled || st.Online || !strings.Contains(st.Error, "认证失败") {
		t.Fatalf("401 目标应离线且归因为认证失败,got %+v", st)
	}
	if st := snap["offline"]; !st.Enabled || st.Online || !strings.Contains(st.Error, "无法连接") {
		t.Fatalf("已关闭目标应离线且归因为无法连接,got %+v", st)
	}
	if st := snap["disabled"]; st.Enabled || st.Online {
		t.Fatalf("未配置目标应 Enabled=false,got %+v", st)
	}
}

// MON-002: 状态变化检测 —— 之前在线、之后离线应触发日志分支(不 panic 即可)
func TestProbeTransitionKeepsLastSeen(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	addr := srv.URL
	m := New("", Target{Name: "d", Addr: addr})

	m.probeAll()
	if st := m.Snapshot()["d"]; !st.Online {
		t.Fatalf("首次探测应在离线,got %+v", st)
	}
	lastSeen := m.Snapshot()["d"].LastSeenAt

	srv.Close()
	m.probeAll()
	st := m.Snapshot()["d"]
	if st.Online {
		t.Fatalf("daemon 关闭后应转为离线,got %+v", st)
	}
	if st.LastSeenAt != lastSeen {
		t.Fatalf("离线后应保留最近成功时间: got %q want %q", st.LastSeenAt, lastSeen)
	}
}
