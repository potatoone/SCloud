// Package stats 实现独立统计器,负责空间使用量与文件统计。
package stats

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"sync"
	"time"

	"scloud/internal/cache"
	"scloud/internal/config"
	"scloud/internal/models"
	"scloud/internal/pkg/daemonauth"
	"scloud/internal/pkg/logger"
	"scloud/internal/repository"

	"go.uber.org/zap"
	"gorm.io/gorm"
)

// Collector 接口,所有统计收集器实现此接口。
type Collector interface {
	Name() string
	Run(ctx context.Context) error
}

// CollectorStatus 单个收集器的运行状态。
type CollectorStatus struct {
	Name     string    `json:"name"`
	LastRun  time.Time `json:"last_run"`
	Duration string    `json:"duration"`
	Success  bool      `json:"success"`
	Error    string    `json:"error,omitempty"`
	Running  bool      `json:"running"`
}

// StatsManager 管理多个统计收集器。
type StatsManager struct {
	collectors []Collector
	redis      *cache.Redis
	db         *gorm.DB
	intervals  map[Collector]time.Duration
	mu         sync.RWMutex
	statuses   map[string]*CollectorStatus
	ctx        context.Context
}

// NewStatsManager 创建统计管理器。
func NewStatsManager(redis *cache.Redis) *StatsManager {
	return &StatsManager{
		redis:     redis,
		intervals: make(map[Collector]time.Duration),
		statuses:  make(map[string]*CollectorStatus),
	}
}

// Register 注册一个收集器及其独立间隔。
func (m *StatsManager) Register(c Collector, interval string) {
	d, err := time.ParseDuration(interval)
	if err != nil {
		d = time.Hour
	}
	m.collectors = append(m.collectors, c)
	m.intervals[c] = d
	m.statuses[c.Name()] = &CollectorStatus{Name: c.Name()}
}

// SetDB 注入 *gorm.DB,用于从 sc_settings KV 表热更配置。
func (m *StatsManager) SetDB(db *gorm.DB) {
	m.db = db
}

// SetContext 设置主 context(供 trigger 使用)。
func (m *StatsManager) SetContext(ctx context.Context) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.ctx = ctx
}

// context 返回主 context(供 trigger 使用),未设置时返回 nil。
func (m *StatsManager) context() context.Context {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.ctx
}

// intervalOf 读取指定收集器的间隔(加锁)。
func (m *StatsManager) intervalOf(c Collector) time.Duration {
	m.mu.RLock()
	defer m.mu.RUnlock()
	if d, ok := m.intervals[c]; ok {
		return d
	}
	return time.Hour
}

// SetInterval 动态更新指定收集器的间隔(供热更使用)。
func (m *StatsManager) SetInterval(c Collector, d time.Duration) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.intervals[c] = d
}

// GetIntervals 返回所有收集器的当前间隔。
func (m *StatsManager) GetIntervals() map[string]string {
	m.mu.RLock()
	defer m.mu.RUnlock()
	result := make(map[string]string, len(m.intervals))
	for c, d := range m.intervals {
		result[c.Name()] = d.String()
	}
	return result
}

// Start 启动定时统计循环,每个 collector 在独立 goroutine 中按自己的间隔运行。
func (m *StatsManager) Start(ctx context.Context) {
	m.mu.Lock()
	m.ctx = ctx
	m.mu.Unlock()
	for _, c := range m.collectors {
		go m.runCollector(ctx, c)
	}
	<-ctx.Done()
}

func (m *StatsManager) runCollector(ctx context.Context, c Collector) {
	m.mu.RLock()
	interval := m.intervals[c]
	m.mu.RUnlock()
	// 启动即跑一次,避免首轮空等整个间隔(统计长期陈旧,见 R4 stats 不重算)。
	m.runOnce(ctx, c)
	timer := time.NewTimer(interval)
	defer timer.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case <-timer.C:
			m.runOnce(ctx, c)
			// 每次循环后重新读取间隔(支持热更)
			m.mu.RLock()
			interval = m.intervals[c]
			m.mu.RUnlock()
			timer.Reset(interval)
		}
	}
}

func (m *StatsManager) runOnce(ctx context.Context, c Collector) {
	// recover 防 panic 导致整个统计进程退出
	defer func() {
		if r := recover(); r != nil {
			logger.Error("stats panic recovered",
				zap.String("collector", c.Name()),
				zap.Any("panic", r))
			m.mu.Lock()
			if st, ok := m.statuses[c.Name()]; ok {
				st.Running = false
				st.Success = false
				st.Error = fmt.Sprintf("panic: %v", r)
			}
			m.mu.Unlock()
		}
	}()

	// 锁键必须带独立命名空间。
	//
	// 旧实现是 fmt.Sprintf("scloud:stats:%s", c.Name()),于是 "system" 收集器的
	// 锁键恰好等于它自己的数据键(system_collector.go 写 "scloud:stats:system"),
	// 而本函数末尾会 Del(lockKey) 释放锁 —— 等于把刚写好的统计数据删掉。
	// 实测:手动 trigger 后 scloud:stats:system 的 EXISTS 恒为 0,管理后台
	// "总用户数/存储用量/回收站/分享数"永久为 0。
	// 对照:filetype 收集器写 "…:filetypes"、锁键 "…:filetype",user 收集器写
	// "…:user:<id>"、锁键 "…:user" —— 键名不同名的都能存活,只有 system 精确撞名。
	lockKey := fmt.Sprintf("scloud:stats:lock:%s", c.Name())
	ok, err := m.redis.SetNX(ctx, lockKey, "1", m.intervalOf(c)+time.Minute)
	if err != nil {
		logger.Warn("stats lock failed", zap.String("collector", c.Name()), zap.Error(err))
		return
	}
	if !ok {
		logger.Info("stats skipped, already running", zap.String("collector", c.Name()))
		return
	}

	// 标记 running
	m.mu.Lock()
	m.statuses[c.Name()].Running = true
	m.mu.Unlock()

	start := time.Now()
	runErr := m.runCollectorSafe(ctx, c)
	duration := time.Since(start)

	// 更新状态
	m.mu.Lock()
	st := m.statuses[c.Name()]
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
		logger.Error("stats run failed",
			zap.String("collector", c.Name()),
			zap.Duration("duration", duration),
			zap.Error(runErr))
	} else {
		logger.Info("stats run completed",
			zap.String("collector", c.Name()),
			zap.Duration("duration", duration))
	}

	// 把收集器运行状态写回 Redis(cache.KeyStatsStatus,管理后台
	// GET /admin/stats/status 读取)。
	//
	// 此前该键**全仓无任何写入方**,管理后台"统计器运行状态"面板永远"暂无数据";
	// 运维只能靠 /admin/stats-daemon/status(HTTP 直连 stats 进程)看,而那条链路
	// 在 stats 进程与后端跨机部署时不可用。
	m.writeStatus(ctx)

	_, _ = m.redis.Del(ctx, lockKey)
}

// writeStatus 把当前全部收集器的运行状态写入 Redis,供管理后台展示。
// 失败只记日志:状态展示是旁路能力,不应影响统计主流程。
func (m *StatsManager) writeStatus(ctx context.Context) {
	statuses := m.Statuses()
	// 附带进程级心跳时间,便于前端判断"收集器已停止"与"数据陈旧"。
	payload := struct {
		Collectors []CollectorStatus `json:"collectors"`
		UpdatedAt  time.Time         `json:"updatedAt"`
	}{
		Collectors: statuses,
		UpdatedAt:  time.Now(),
	}
	if err := m.redis.SetJSON(ctx, cache.KeyStatsStatus, payload, 24*time.Hour); err != nil {
		logger.Warn("stats: write status to redis failed", zap.Error(err))
	}
}

// runCollectorSafe 运行收集器并捕获 panic,转为错误返回。
func (m *StatsManager) runCollectorSafe(ctx context.Context, c Collector) (err error) {
	defer func() {
		if r := recover(); r != nil {
			err = fmt.Errorf("collector %s panic: %v", c.Name(), r)
		}
	}()
	return c.Run(ctx)
}

// Trigger 手动触发全部收集器(异步)。
func (m *StatsManager) Trigger() {
	ctx := m.context()
	if ctx == nil {
		return
	}
	for _, c := range m.collectors {
		go m.runOnce(ctx, c)
	}
}

// TriggerOne 手动触发单个收集器(异步)。
func (m *StatsManager) TriggerOne(name string) bool {
	ctx := m.context()
	if ctx == nil {
		return false
	}
	for _, c := range m.collectors {
		if c.Name() == name {
			go m.runOnce(ctx, c)
			return true
		}
	}
	return false
}

// Statuses 返回所有收集器状态。
func (m *StatsManager) Statuses() []CollectorStatus {
	m.mu.RLock()
	defer m.mu.RUnlock()
	result := make([]CollectorStatus, 0, len(m.statuses))
	for _, st := range m.statuses {
		result = append(result, *st)
	}
	return result
}

// ---- HTTP Server ----

// StartHTTPServer 启动轻量 HTTP API。
//   - GET  /health   — 健康检查
//   - GET  /status   — 所有收集器状态
//   - POST /trigger  — 手动触发全部收集器
//   - POST /trigger/{name} — 手动触发单个收集器
func StartHTTPServer(addr string, mgr *StatsManager) error {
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
			"collectors": mgr.Statuses(),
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
			"message":   "all collectors triggered",
		})
	})

	mux.HandleFunc("/trigger/", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.Error(w, `{"error":"method not allowed"}`, http.StatusMethodNotAllowed)
			return
		}
		name := r.URL.Path[len("/trigger/"):]
		if name == "" {
			http.Error(w, `{"error":"collector name required"}`, http.StatusBadRequest)
			return
		}
		ok := mgr.TriggerOne(name)
		writeJSON(w, http.StatusOK, map[string]any{
			"triggered": ok,
			"collector": name,
		})
	})

	// GET /config — 读取当前配置(各收集器间隔)
	mux.HandleFunc("/config", func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet {
			writeJSON(w, http.StatusOK, map[string]any{
				"intervals": mgr.GetIntervals(),
			})
			return
		}
		// POST /config — 热更:从 DB 重新读取间隔配置
		if r.Method == http.MethodPost {
			if mgr.db != nil {
				// 收集器名到 KV key 的映射
				keyMap := map[string]string{
					"user":     "STATS_USER_INTERVAL",
					"storage":  "STATS_STORAGE_INTERVAL",
					"filetype": "STATS_FILE_TYPE_INTERVAL",
					"system":   "STATS_SYSTEM_INTERVAL",
				}
				for _, c := range mgr.collectors {
					if key, ok := keyMap[c.Name()]; ok {
						var s models.Setting
						if err := mgr.db.WithContext(r.Context()).
							Where(map[string]any{"key": key}).
							First(&s).Error; err == nil {
							var val string
							if err := json.Unmarshal(s.Value, &val); err != nil {
								val = string(s.Value)
							}
							if d, pErr := time.ParseDuration(val); pErr == nil {
								mgr.SetInterval(c, d)
								logger.Info("stats interval reloaded from DB",
									zap.String("collector", c.Name()),
									zap.String("interval", val))
							}
						}
					}
				}
			}
			writeJSON(w, http.StatusOK, map[string]any{
				"intervals": mgr.GetIntervals(),
			})
			return
		}
		http.Error(w, `{"error":"method not allowed"}`, http.StatusMethodNotAllowed)
	})

	logger.Info("stats HTTP server starting", zap.String("addr", addr))
	// 默认 127.0.0.1 监听 + 共享 token 认证(SCLOUD_DAEMON_TOKEN / SCLOUD_DAEMON_HOST)
	return daemonauth.ListenAndServe(addr, mux)
}

func writeJSON(w http.ResponseWriter, status int, data any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(data)
}

// ---- 依赖 ----

type Deps struct {
	UserRepo repository.UserRepository
	// NodeRepo 使用扩展接口:filetype/system collector 需要按 MIME 聚合的查询
	// (repository.NewNodeRepo 返回 NodeRepositoryExt,构造方无需改动)。
	NodeRepo    repository.NodeRepositoryExt
	GroupRepo   repository.GroupRepository
	RecycleRepo repository.RecycleRepository
	VersionRepo repository.VersionRepository
	ShareRepo   repository.ShareRepository
	// SecurityLogRepo 提供活跃用户统计(近 7 天成功登录去重)。
	SecurityLogRepo repository.SecurityLogRepository
	// Backends 是运行时实际注册的存储后端清单(来自 config.yaml 的 storage 段,
	// 与主进程 storage.Manager 同一来源)。不用 sc_storage_backends 表:该表
	// 目前只有管理端 CRUD 在写,运行时并不读取,拿它当口径会列出幽灵后端。
	Backends  []config.BackendConfig
	Redis     *cache.Redis
	BatchSize int
	DryRun    bool
}
