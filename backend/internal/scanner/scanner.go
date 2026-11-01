// Package scanner 实现独立扫描器,负责回收站过期清理与版本控制清理。
package scanner

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"sync"
	"time"

	"scloud/internal/cache"
	"scloud/internal/models"
	"scloud/internal/pkg/daemonauth"
	"scloud/internal/pkg/logger"

	"go.uber.org/zap"
	"gorm.io/gorm"
)

// Scanner 接口,所有扫描器实现此接口。
type Scanner interface {
	Name() string
	Run(ctx context.Context) error
}

// ScannerStatus 单个扫描器的运行状态。
type ScannerStatus struct {
	Name     string    `json:"name"`
	LastRun  time.Time `json:"last_run"`
	Duration string    `json:"duration"`
	Success  bool      `json:"success"`
	Error    string    `json:"error,omitempty"`
	Running  bool      `json:"running"`
}

// ScanManager 管理多个扫描器,按配置间隔定时触发。
type ScanManager struct {
	scanners []Scanner
	redis    *cache.Redis
	db       *gorm.DB
	interval time.Duration
	mu       sync.RWMutex
	statuses map[string]*ScannerStatus
	ctx      context.Context
}

// NewScanManager 创建扫描管理器。
func NewScanManager(redis *cache.Redis, interval string) *ScanManager {
	d, err := time.ParseDuration(interval)
	if err != nil {
		d = 6 * time.Hour
	}
	return &ScanManager{
		redis:    redis,
		interval: d,
		statuses: make(map[string]*ScannerStatus),
	}
}

// Register 注册一个扫描器。
func (m *ScanManager) Register(s Scanner) {
	m.scanners = append(m.scanners, s)
	m.statuses[s.Name()] = &ScannerStatus{Name: s.Name()}
}

// SetDB 注入 *gorm.DB,用于从 sc_settings KV 表热更配置。
func (m *ScanManager) SetDB(db *gorm.DB) {
	m.db = db
}

// SetContext 设置主 context(供 trigger 使用)。
func (m *ScanManager) SetContext(ctx context.Context) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.ctx = ctx
}

// context 返回主 context(供 trigger 使用),未设置时返回 nil。
func (m *ScanManager) context() context.Context {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.ctx
}

// SetInterval 动态更新扫描间隔(供热更使用)。
func (m *ScanManager) SetInterval(d time.Duration) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.interval = d
}

// GetInterval 返回当前扫描间隔。
func (m *ScanManager) GetInterval() time.Duration {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.interval
}

// Start 启动定时扫描循环,阻塞直到 ctx 取消。
func (m *ScanManager) Start(ctx context.Context) {
	m.mu.Lock()
	m.ctx = ctx
	m.mu.Unlock()
	timer := time.NewTimer(0)
	defer timer.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case <-timer.C:
			m.runAll(ctx)
			m.mu.RLock()
			iv := m.interval
			m.mu.RUnlock()
			timer.Reset(iv)
		}
	}
}

func (m *ScanManager) runAll(ctx context.Context) {
	for _, s := range m.scanners {
		m.runOne(ctx, s)
	}
}

// runOne 运行单个扫描器(含锁 + 状态记录)。
// 内置 recover,防止单个扫描器 panic 导致整个扫描进程退出。
func (m *ScanManager) runOne(ctx context.Context, s Scanner) {
	// recover 防 panic 导致整个扫描进程退出
	defer func() {
		if r := recover(); r != nil {
			logger.Error("scanner panic recovered",
				zap.String("scanner", s.Name()),
				zap.Any("panic", r))
			m.mu.Lock()
			if st, ok := m.statuses[s.Name()]; ok {
				st.Running = false
				st.Success = false
				st.Error = fmt.Sprintf("panic: %v", r)
			}
			m.mu.Unlock()
		}
	}()

	lockKey := fmt.Sprintf("scloud:scanner:%s", s.Name())
	ok, err := m.redis.SetNX(ctx, lockKey, "1", m.GetInterval()+time.Minute)
	if err != nil {
		logger.Warn("scanner lock failed", zap.String("scanner", s.Name()), zap.Error(err))
		return
	}
	if !ok {
		logger.Info("scanner skipped, already running", zap.String("scanner", s.Name()))
		return
	}

	// 标记 running
	m.mu.Lock()
	m.statuses[s.Name()].Running = true
	m.mu.Unlock()

	start := time.Now()
	runErr := m.runScannerSafe(ctx, s)
	duration := time.Since(start)

	// 更新状态
	m.mu.Lock()
	st := m.statuses[s.Name()]
	st.LastRun = start
	st.Duration = duration.String()
	st.Running = false
	if runErr != nil {
		st.Success = false
		st.Error = runErr.Error()
	} else {
		st.Success = true
		st.Error = ""
	}
	m.mu.Unlock()

	if runErr != nil {
		logger.Error("scanner run failed",
			zap.String("scanner", s.Name()),
			zap.Duration("duration", duration),
			zap.Error(runErr))
	} else {
		logger.Info("scanner run completed",
			zap.String("scanner", s.Name()),
			zap.Duration("duration", duration))
	}

	_, _ = m.redis.Del(ctx, lockKey)
}

// runScannerSafe 运行扫描器并捕获 panic,转为错误返回。
func (m *ScanManager) runScannerSafe(ctx context.Context, s Scanner) (err error) {
	defer func() {
		if r := recover(); r != nil {
			err = fmt.Errorf("scanner %s panic: %v", s.Name(), r)
		}
	}()
	return s.Run(ctx)
}

// Trigger 手动触发全部扫描器(异步,不阻塞)。
func (m *ScanManager) Trigger() {
	ctx := m.context()
	if ctx == nil {
		return
	}
	go m.runAll(ctx)
}

// TriggerOne 手动触发单个扫描器(异步)。
func (m *ScanManager) TriggerOne(name string) bool {
	ctx := m.context()
	if ctx == nil {
		return false
	}
	for _, s := range m.scanners {
		if s.Name() == name {
			go m.runOne(ctx, s)
			return true
		}
	}
	return false
}

// Statuses 返回所有扫描器状态。
func (m *ScanManager) Statuses() []ScannerStatus {
	m.mu.RLock()
	defer m.mu.RUnlock()
	result := make([]ScannerStatus, 0, len(m.statuses))
	for _, st := range m.statuses {
		result = append(result, *st)
	}
	return result
}

// ---- HTTP Server ----

// StartHTTPServer 启动轻量 HTTP API。
//   - GET  /health   — 健康检查
//   - GET  /status   — 所有扫描器状态
//   - POST /trigger  — 手动触发全部扫描器
//   - POST /trigger/{name} — 手动触发单个扫描器
func StartHTTPServer(addr string, mgr *ScanManager) error {
	mux := http.NewServeMux()

	mux.HandleFunc("/health", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
	})

	mux.HandleFunc("/status", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			http.Error(w, `{"error":"method not allowed"}`, http.StatusMethodNotAllowed)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"scanners": mgr.Statuses(),
		})
	})

	mux.HandleFunc("/trigger", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.Error(w, `{"error":"method not allowed"}`, http.StatusMethodNotAllowed)
			return
		}
		mgr.Trigger()
		writeJSON(w, http.StatusOK, map[string]any{
			"triggered": true,
			"message":   "all scanners triggered",
		})
	})

	mux.HandleFunc("/trigger/", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.Error(w, `{"error":"method not allowed"}`, http.StatusMethodNotAllowed)
			return
		}
		name := r.URL.Path[len("/trigger/"):]
		if name == "" {
			http.Error(w, `{"error":"scanner name required"}`, http.StatusBadRequest)
			return
		}
		ok := mgr.TriggerOne(name)
		writeJSON(w, http.StatusOK, map[string]any{
			"triggered": ok,
			"scanner":   name,
		})
	})

	// GET /config — 读取当前配置(间隔/批次等)
	mux.HandleFunc("/config", func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet {
			// GetInterval 内部已加锁,外层不再持 RLock(避免 RWMutex 写者饥饿死锁)
			cfg := map[string]any{
				"interval": mgr.GetInterval().String(),
			}
			writeJSON(w, http.StatusOK, cfg)
			return
		}
		// POST /config — 热更:从 DB 重新读取间隔配置
		if r.Method == http.MethodPost {
			if mgr.db != nil {
				var s models.Setting
				if err := mgr.db.WithContext(r.Context()).
					Where(map[string]any{"key": "SCANNER_INTERVAL"}).
					First(&s).Error; err == nil {
					var val string
					if err := json.Unmarshal(s.Value, &val); err != nil {
						val = string(s.Value)
					}
					if d, pErr := time.ParseDuration(val); pErr == nil {
						mgr.SetInterval(d)
						logger.Info("scanner interval reloaded from DB", zap.String("interval", val))
					}
				}
			}
			writeJSON(w, http.StatusOK, map[string]any{
				"interval": mgr.GetInterval().String(),
			})
			return
		}
		http.Error(w, `{"error":"method not allowed"}`, http.StatusMethodNotAllowed)
	})

	logger.Info("scanner HTTP server starting", zap.String("addr", addr))
	// 默认 127.0.0.1 监听 + 共享 token 认证(SCLOUD_DAEMON_TOKEN / SCLOUD_DAEMON_HOST)
	return daemonauth.ListenAndServe(addr, mux)
}

func writeJSON(w http.ResponseWriter, status int, data any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(data)
}
