// Package monitor 提供独立进程(scanner/stats/indexer)的连接状态探测:
// 启动时立即探测一次,之后按 ProbeInterval 周期探测,状态变化时写日志,
// 结果经主进程 /health 的 daemons 字段对外可见(便于反代/容器探活与排障)。
package monitor

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
	"time"

	"scloud/internal/pkg/daemonauth"
	"scloud/internal/pkg/logger"

	"go.uber.org/zap"
)

const (
	// ProbeInterval 探测周期。
	ProbeInterval = 60 * time.Second
	// probeTimeout 单次探测超时。
	probeTimeout = 3 * time.Second
)

// Target 单个待探测的守护进程。
type Target struct {
	Name string // scanner / stats / indexer
	Addr string // 形如 http://localhost:8091;空串表示未配置(daemon 未启用)
}

// Status 单个守护进程的探测结果。
type Status struct {
	Enabled    bool   `json:"enabled"`              // 是否配置了地址
	Online     bool   `json:"online"`               // 最近一次探测是否成功
	Error      string `json:"error,omitempty"`      // 失败原因(已归类,不含内部细节)
	LastSeenAt string `json:"lastSeenAt,omitempty"` // 最近一次探测成功时间(RFC3339)
}

// Monitor 周期性探测独立进程 /health。
type Monitor struct {
	targets []Target
	token   string
	client  *http.Client

	mu     sync.RWMutex
	status map[string]Status
}

// New 创建探测器。token 传 SCLOUD_DAEMON_TOKEN(daemonauth.Token())。
func New(token string, targets ...Target) *Monitor {
	return &Monitor{
		targets: targets,
		token:   token,
		client:  &http.Client{Timeout: probeTimeout},
		status:  make(map[string]Status, len(targets)),
	}
}

// Start 立即探测一次,随后每 ProbeInterval 探测一次;ctx 取消时停止。
func (m *Monitor) Start(ctx context.Context) {
	m.probeAll()
	go func() {
		ticker := time.NewTicker(ProbeInterval)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				m.probeAll()
			}
		}
	}()
}

// Snapshot 返回当前状态快照(供 /health 序列化)。
func (m *Monitor) Snapshot() map[string]Status {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make(map[string]Status, len(m.status))
	for name, st := range m.status {
		out[name] = st
	}
	return out
}

// probeAll 探测全部目标,仅在状态变化时写日志(避免每 60s 刷屏)。
func (m *Monitor) probeAll() {
	for _, t := range m.targets {
		st := m.probeOne(t)
		prev, existed := m.get(t.Name)
		m.set(t.Name, st)
		if !existed || prev.Enabled != st.Enabled || prev.Online != st.Online || prev.Error != st.Error {
			logTransition(t, st)
		}
	}
}

// probeOne 探测单个目标;错误原因按"连接失败/401/403/其他状态码"归类。
func (m *Monitor) probeOne(t Target) Status {
	if strings.TrimSpace(t.Addr) == "" {
		return Status{Enabled: false}
	}

	prev, _ := m.get(t.Name)
	st := Status{Enabled: true, LastSeenAt: prev.LastSeenAt}

	req, err := http.NewRequest(http.MethodGet, strings.TrimRight(t.Addr, "/")+"/health", nil)
	if err != nil {
		st.Error = "地址无效: " + err.Error()
		return st
	}
	if m.token != "" {
		req.Header.Set(daemonauth.TokenHeader, m.token)
	}

	resp, err := m.client.Do(req)
	if err != nil {
		st.Error = "无法连接(daemon 未启动或地址不可达)"
		return st
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, resp.Body) // 读完响应体以便连接复用

	switch {
	case resp.StatusCode == http.StatusUnauthorized:
		st.Error = "认证失败(HTTP 401):检查双方 SCLOUD_DAEMON_TOKEN 是否一致"
	case resp.StatusCode == http.StatusForbidden:
		st.Error = "拒绝访问(HTTP 403):未配置 token 时仅允许同机访问"
	case resp.StatusCode < 200 || resp.StatusCode >= 300:
		st.Error = fmt.Sprintf("daemon 返回 HTTP %d", resp.StatusCode)
	default:
		st.Online = true
		st.LastSeenAt = time.Now().Format(time.RFC3339)
	}
	return st
}

func (m *Monitor) get(name string) (Status, bool) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	st, ok := m.status[name]
	return st, ok
}

func (m *Monitor) set(name string, st Status) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.status[name] = st
}

// logTransition 记录状态变化。
func logTransition(t Target, st Status) {
	switch {
	case !st.Enabled:
		logger.Info("daemon 未配置(视为未启用)", zap.String("daemon", t.Name))
	case st.Online:
		logger.Info("daemon 在线", zap.String("daemon", t.Name), zap.String("addr", t.Addr))
	default:
		logger.Warn("daemon 不可用",
			zap.String("daemon", t.Name),
			zap.String("addr", t.Addr),
			zap.String("reason", st.Error))
	}
}
