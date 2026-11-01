// Package handler 的系统设置与统计 HTTP handler。
//
// system_handler.go 对应路由:
//   - GET    /admin/system/settings  获取系统设置
//   - PATCH  /admin/system/settings  批量更新
//   - OPTIONS /admin/system/settings  设置 schema(类型/范围/默认)
//   - POST   /admin/system/refresh    将 KV 变更刷新到内存缓存
//   - GET    /admin/stats             统计(用量/活跃)
//   - GET    /admin/stats/system      系统全局统计(读 Redis 缓存)
//   - GET    /admin/stats/users       用户空间排行
//   - GET    /admin/stats/storage     存储后端用量
//   - GET    /admin/stats/filetypes   文件类型分布
//   - GET    /admin/stats/trend       趋势图(读快照表)
//   - GET    /admin/stats/status      统计器运行状态
//   - GET    /admin/runtime           Go 运行时性能信息(内存/GC/协程)
//   - POST   /admin/system/cleanup    手动触发一轮清理(管理员,审计)
package handler

import (
	"encoding/json"
	"errors"
	"net/http"
	"runtime"
	"runtime/debug"
	"runtime/metrics"
	"sort"
	"time"

	"github.com/gin-gonic/gin"
	"go.uber.org/zap"

	"scloud/internal/cache"
	"scloud/internal/http/middleware"
	"scloud/internal/http/response"
	"scloud/internal/pkg/logger"
	"scloud/internal/service"
)

// ============================================================================
// 统计 Redis key 常量(由 scloud-stats 进程写入,本服务只读)
// ============================================================================

// 统一引用 cache/keys.go 中的常量,避免魔法字符串散落。
const (
	statsKeySystem    = cache.KeyStatsSystem
	statsKeyUsers     = cache.KeyStatsUsers
	statsKeyStorage   = cache.KeyStatsStorage
	statsKeyFileTypes = cache.KeyStatsFileTypes
	statsKeyTrend     = cache.KeyStatsTrend // 前缀,实际 key 为 scloud:stats:trend:<type>
	statsKeyStatus    = cache.KeyStatsStatus
)

// SystemHandler 系统设置与统计 HTTP handler。
type SystemHandler struct {
	settingSvc service.SettingService
	redis      *cache.Redis
	startTime  time.Time // 进程启动时间,用于计算 uptime
	// maintenance 手动维护服务(手动触发清理)。
	// 延迟注入而非构造参数:它依赖 tasks 层的 CleanupHandler,而后者在第 15 节
	// 才拼装完(需要 storage / 配额 / 设置),SystemHandler 在这之前就已构造。
	maintenance *service.MaintenanceService
}

// NewSystemHandler 创建 SystemHandler 实例。
//
// 参数:
//   - settingSvc: 系统设置服务接口
//   - redis: Redis 客户端(用于读取统计缓存)
func NewSystemHandler(settingSvc service.SettingService, redis *cache.Redis) *SystemHandler {
	return &SystemHandler{settingSvc: settingSvc, redis: redis, startTime: time.Now()}
}

// SetMaintenanceService 注入手动维护服务(见字段注释:构造顺序需要延后)。
//
// 未注入时 `/admin/system/cleanup` 返回 501 而不是 200/静默成功 —— 端点存在但
// 能力缺失,必须让调用方看得出来。
func (h *SystemHandler) SetMaintenanceService(svc *service.MaintenanceService) {
	h.maintenance = svc
}

// TriggerCleanup 手动触发一轮清理。
// POST /admin/system/cleanup
//
// 为什么返回 200 而不是 202:任务在同进程内**同步跑完或跑满预算**,结果直接可用
// (删了多少、有没有部分完成),丢给前端一个"请稍后看日志"的 202 是把负担转嫁给运维。
// Interrupted=true 表示预算内没跑完,剩余部分幂等,可再次调用。
func (h *SystemHandler) TriggerCleanup(c *gin.Context) {
	if h.maintenance == nil {
		response.RespondError(c, response.NewApiError(
			response.ErrCodeMaintenanceDisabled, "清理能力未启用(任务处理器未装配)"))
		return
	}

	op := service.CleanupOperator{
		UserID: middleware.GetUserID(c),
		IP:     c.ClientIP(),
		UA:     c.Request.UserAgent(),
		// Username 由 MaintenanceService 按 UserID 解析(可选,失败不影响清理)
	}

	report, err := h.maintenance.RunCleanupNow(c.Request.Context(), op)
	if err != nil {
		if errors.Is(err, service.ErrCleanupInProgress) {
			response.RespondError(c, response.NewApiError(
				response.ErrCodeCleanupRunning, "已有清理任务在执行中,请稍后重试"))
			return
		}
		response.RespondError(c, err)
		return
	}

	c.JSON(http.StatusOK, response.OK(gin.H{
		"shares":       report.Shares,
		"orphans":      report.Orphans,
		"sessions":     report.Sessions,
		"securityLogs": report.SecurityLogs,
		"shareVisits":  report.ShareVisits,
		"failed":       report.Failed,
		"interrupted":  report.Interrupted,
		"durationMs":   report.DurationMS,
	}))
}

// ============================================================================
// 系统设置
// ============================================================================

// GetSettings 获取系统设置(全部 KV)。
// GET /admin/system/settings
func (h *SystemHandler) GetSettings(c *gin.Context) {
	schema := h.settingSvc.GetSchemaMap()
	keys := make([]string, 0, len(schema))
	for k := range schema {
		keys = append(keys, k)
	}

	settings, err := h.settingSvc.BatchGet(keys)
	if err != nil {
		response.RespondError(c, err)
		return
	}

	// 转换为 SettingDTO 列表
	dtos := make([]response.SettingDTO, 0, len(settings))
	for key, val := range settings {
		// 敏感项(锁屏 PIN 哈希、第三方 API Key)只下发占位符:
		// PIN 空间仅 4-8 位数字,哈希外泄即可离线爆破;API Key 是长期凭据。
		// 读取侧(auth 校验 PIN、天气服务)走 GetString,不受掩码影响。
		if h.settingSvc.IsSensitive(key) && val != "" {
			val = service.SettingMaskPlaceholder
		}
		dtos = append(dtos, response.SettingDTO{
			Key:   key,
			Value: val,
		})
	}

	// 设置 ETag 头,供前端缓存校验
	etag := h.settingSvc.GetETag()
	c.Header("ETag", etag)
	c.JSON(http.StatusOK, response.OK(gin.H{
		"settings": dtos,
		"etag":     etag,
	}))
}

// GetPublicSettings 返回无需鉴权的公开设置子集（站点品牌/主题/锁屏等非敏感字段）。
// GET /settings/public
//
// 供登录页/锁屏页等公开页面读取全局主题与品牌信息；
// 普通用户（非 admin）无法访问 /admin/system/settings，此前会导致主题/自动锁屏配置加载失败。
func (h *SystemHandler) GetPublicSettings(c *gin.Context) {
	publicKeys := []string{
		"BRAND_NAME",
		"LOGO_URL",
		"THEME_MODE",
		"PRIMARY_COLOR",
		"SECONDARY_COLOR",
		"AUTO_LOCK_MINUTES",
		// 编辑器/文档限制：普通用户打开文件时也要用到，纳入公开子集
		"PREVIEW_MAX_TEXT",
		"PREVIEW_MAX_DOC",
		"SHEET_MAX_ROWS",
		"SHEET_MAX_COLS",
		"XLSX_IMPORT_MAX_ROWS",
		"XLSX_IMPORT_MAX_COLS",
		// 天气数据源：桌面/锁屏天气组件要先判断"是否已配置数据源"才能决定
		// 显示真实数据还是占位，因此 provider 与默认城市属于公开字段。
		// API Key 与自定义地址是凭据，绝不进公开子集。
		"WEATHER_PROVIDER",
		"WEATHER_CITY",
	}

	settings, err := h.settingSvc.BatchGet(publicKeys)
	if err != nil {
		response.RespondError(c, err)
		return
	}

	c.JSON(http.StatusOK, response.OK(gin.H{"settings": settings}))
}

// UpdateSettings 批量更新系统设置。
// PATCH /admin/system/settings
func (h *SystemHandler) UpdateSettings(c *gin.Context) {
	var req struct {
		Settings map[string]string `json:"settings" binding:"required"`
	}
	if err := response.BindJSON(c, &req); err != nil {
		return
	}

	if err := h.settingSvc.BatchSet(req.Settings); err != nil {
		handleAdminError(c, err)
		return
	}

	c.Header("ETag", h.settingSvc.GetETag())
	c.JSON(http.StatusOK, response.OK(gin.H{"message": "设置已更新"}))
}

// GetSettingsSchema 设置 schema(类型/范围/默认)。
// OPTIONS /admin/system/settings
func (h *SystemHandler) GetSettingsSchema(c *gin.Context) {
	schema := h.settingSvc.GetSchemaMap()
	dtos := make([]response.SettingSchemaDTO, 0, len(schema))
	// 按 key 排序后再输出:GetSchemaMap 返回的是 Go map,而 map 的遍历顺序是
	// 随机的 —— 不排序的话前端每次刷新拿到的字段顺序都不同,整个设置页会重排。
	for _, meta := range schema {
		dtos = append(dtos, response.SettingSchemaDTO{
			Key:       meta.Key,
			Desc:      meta.Desc,
			Type:      string(meta.Type),
			Default:   meta.Default,
			Min:       meta.Min,
			Max:       meta.Max,
			Group:     string(meta.Group),
			Sensitive: meta.Sensitive,
		})
	}
	sort.Slice(dtos, func(i, j int) bool { return dtos[i].Key < dtos[j].Key })
	c.JSON(http.StatusOK, response.OK(dtos))
}

// RefreshSettings 将 KV 变更刷新到内存缓存。
// POST /admin/system/refresh
func (h *SystemHandler) RefreshSettings(c *gin.Context) {
	if err := h.settingSvc.RefreshCache(); err != nil {
		response.RespondError(c, err)
		return
	}
	c.Header("ETag", h.settingSvc.GetETag())
	c.JSON(http.StatusOK, response.OK(gin.H{"message": "缓存已刷新"}))
}

// ============================================================================
// 统计端点(读 Redis 缓存,由 scloud-stats 写入)
// ============================================================================

// GetStats 统计概览(用量/活跃)。
// GET /admin/stats
func (h *SystemHandler) GetStats(c *gin.Context) {
	data := h.readStats(c, statsKeySystem)
	c.JSON(http.StatusOK, response.OK(data))
}

// GetSystemStats 系统全局统计。
// GET /admin/stats/system
func (h *SystemHandler) GetSystemStats(c *gin.Context) {
	data := h.readStats(c, statsKeySystem)
	c.JSON(http.StatusOK, response.OK(data))
}

// GetUserStats 用户空间排行。
// GET /admin/stats/users
func (h *SystemHandler) GetUserStats(c *gin.Context) {
	data := h.readStats(c, statsKeyUsers)
	c.JSON(http.StatusOK, response.OK(data))
}

// GetStorageStats 存储后端用量。
// GET /admin/stats/storage
func (h *SystemHandler) GetStorageStats(c *gin.Context) {
	data := h.readStats(c, statsKeyStorage)
	c.JSON(http.StatusOK, response.OK(data))
}

// GetFileTypeStats 文件类型分布。
// GET /admin/stats/filetypes
func (h *SystemHandler) GetFileTypeStats(c *gin.Context) {
	data := h.readStats(c, statsKeyFileTypes)
	c.JSON(http.StatusOK, response.OK(data))
}

// trendTypes / trendDays 趋势图参数白名单。
// type 与 days 直接拼进 Redis key,必须白名单校验,防止任意 key 注入。
var (
	trendTypes = map[string]struct{}{"upload": {}, "active": {}}
	trendDays  = map[string]struct{}{"1": {}, "7": {}, "30": {}}
)

// GetTrendStats 趋势图(读快照表/Redis 缓存)。
// GET /admin/stats/trend?type=&days=30
func (h *SystemHandler) GetTrendStats(c *gin.Context) {
	trendType := c.DefaultQuery("type", "upload")
	days := c.DefaultQuery("days", "30")

	// 白名单校验:type 枚举 + days ∈ 1/7/30
	if _, ok := trendTypes[trendType]; !ok {
		c.JSON(http.StatusBadRequest, response.Fail(response.ErrCodeParamInvalid, "type 仅支持 upload/active"))
		return
	}
	if _, ok := trendDays[days]; !ok {
		c.JSON(http.StatusBadRequest, response.Fail(response.ErrCodeParamInvalid, "days 仅支持 1/7/30"))
		return
	}

	// 构造 Redis key: scloud:stats:trend:<type>:<days>
	key := statsKeyTrend + ":" + trendType + ":" + days
	data := h.readStats(c, key)
	c.JSON(http.StatusOK, response.OK(data))
}

// GetStatsStatus 统计器运行状态。
// GET /admin/stats/status
func (h *SystemHandler) GetStatsStatus(c *gin.Context) {
	data := h.readStats(c, statsKeyStatus)
	c.JSON(http.StatusOK, response.OK(data))
}

// ============================================================================
// Go 运行时性能信息
// ============================================================================

// runtimeStatsDTO Go 运行时性能信息 DTO。
type runtimeStatsDTO struct {
	// 基本信息
	GoVersion  string `json:"goVersion"`  // Go 版本
	Compiler   string `json:"compiler"`   // 编译器
	Platform   string `json:"platform"`   // GOOS/GOARCH
	Goroutines int    `json:"goroutines"` // 当前协程数
	CPUNum     int    `json:"cpuNum"`     // 逻辑 CPU 核数
	CGOCalls   int64  `json:"cgoCalls"`   // CGO 调用次数
	Uptime     string `json:"uptime"`     // 进程运行时长
	UptimeSec  int64  `json:"uptimeSec"`  // 进程运行时长(秒)

	// 内存统计
	MemAlloc      uint64 `json:"memAlloc"`      // 当前分配的字节数
	MemTotalAlloc uint64 `json:"memTotalAlloc"` // 累计分配的字节数
	MemSys        uint64 `json:"memSys"`        // 从 OS 获取的内存
	MemHeapAlloc  uint64 `json:"memHeapAlloc"`  // 堆分配字节数
	MemHeapSys    uint64 `json:"memHeapSys"`    // 堆系统字节数
	MemHeapInUse  uint64 `json:"memHeapInUse"`  // 堆正在使用的字节数
	MemStackInUse uint64 `json:"memStackInUse"` // 栈正在使用的字节数
	MemNextGC     uint64 `json:"memNextGC"`     // 下次 GC 目标堆大小
	MemLastGC     string `json:"memLastGC"`     // 上次 GC 时间

	// GC 统计
	GCNum          uint32 `json:"gcNum"`          // GC 次数
	GCPauseTotal   string `json:"gcPauseTotal"`   // GC 总暂停时间
	GCPauseTotalNs uint64 `json:"gcPauseTotalNs"` // GC 总暂停时间(纳秒)
	GCLastPause    string `json:"gcLastPause"`    // 上次 GC 暂停时间
	GCPercent      int    `json:"gcPercent"`      // GOGC 百分比
	GOMAXPROCS     int    `json:"gomaxprocs"`     // GOMAXPROCS

	// 构建信息
	BuildMainPath string            `json:"buildMainPath"`
	BuildSettings []buildSettingDTO `json:"buildSettings"`
}

// buildSettingDTO 构建设置项。
type buildSettingDTO struct {
	Key   string `json:"key"`
	Value string `json:"value"`
}

// GetRuntimeStats 获取 Go 运行时性能信息。
// GET /admin/runtime
func (h *SystemHandler) GetRuntimeStats(c *gin.Context) {
	var memStats runtime.MemStats
	runtime.ReadMemStats(&memStats)

	var gcStats debug.GCStats
	gcStats.PauseQuantiles = make([]time.Duration, 5)
	debug.ReadGCStats(&gcStats)

	// 构建信息
	info, ok := debug.ReadBuildInfo()
	var buildMainPath string
	var buildSettings []buildSettingDTO
	if ok {
		buildMainPath = info.Main.Path
		for _, s := range info.Settings {
			buildSettings = append(buildSettings, buildSettingDTO{
				Key:   s.Key,
				Value: s.Value,
			})
		}
	}

	uptime := time.Since(h.startTime)

	lastGC := "N/A"
	if memStats.LastGC > 0 {
		lastGC = time.Unix(0, int64(memStats.LastGC)).Format(time.RFC3339)
	}

	lastPause := "N/A"
	if len(gcStats.Pause) > 0 && gcStats.Pause[0] > 0 {
		lastPause = gcStats.Pause[0].String()
	}

	// 读取当前 GC 百分比:通过 runtime/metrics 只读(/gc/gogc:percent,Go 1.21+),
	// 不再使用 SetGCPercent(-1) 临时禁用全局 GC(会引入 STW 并影响并发请求)。
	gcPercentVal := -1 // 读取失败时降级
	var gcSample [1]metrics.Sample
	gcSample[0] = metrics.Sample{Name: "/gc/gogc:percent"}
	metrics.Read(gcSample[:])
	if gcSample[0].Value.Kind() == metrics.KindFloat64 {
		gcPercentVal = int(gcSample[0].Value.Float64())
	}

	dto := runtimeStatsDTO{
		GoVersion:      runtime.Version(),
		Compiler:       runtime.Compiler,
		Platform:       runtime.GOOS + "/" + runtime.GOARCH,
		Goroutines:     runtime.NumGoroutine(),
		CPUNum:         runtime.NumCPU(),
		CGOCalls:       runtime.NumCgoCall(),
		Uptime:         uptime.Round(time.Second).String(),
		UptimeSec:      int64(uptime.Seconds()),
		MemAlloc:       memStats.Alloc,
		MemTotalAlloc:  memStats.TotalAlloc,
		MemSys:         memStats.Sys,
		MemHeapAlloc:   memStats.HeapAlloc,
		MemHeapSys:     memStats.HeapSys,
		MemHeapInUse:   memStats.HeapInuse,
		MemStackInUse:  memStats.StackInuse,
		MemNextGC:      memStats.NextGC,
		MemLastGC:      lastGC,
		GCNum:          memStats.NumGC,
		GCPauseTotal:   gcStats.PauseTotal.String(),
		GCPauseTotalNs: uint64(gcStats.PauseTotal),
		GCLastPause:    lastPause,
		GCPercent:      gcPercentVal,
		GOMAXPROCS:     runtime.GOMAXPROCS(0), // 读取当前值(0 不改变)
		BuildMainPath:  buildMainPath,
		BuildSettings:  buildSettings,
	}

	c.JSON(http.StatusOK, response.OK(dto))
}

// ============================================================================
// 内部方法
// ============================================================================

// readStats 从 Redis 读取统计数据,返回反序列化后的 interface{}。
//
// 若 key 不存在或统计器未启用,返回 nil(前端据此显示"暂无数据")。
func (h *SystemHandler) readStats(c *gin.Context, key string) interface{} {
	if h.redis == nil {
		return nil
	}

	val, err := h.redis.Get(c.Request.Context(), key)
	if err != nil {
		if errors.Is(err, cache.ErrNil) {
			return nil
		}
		// Redis 读取出错,记录日志但不中断请求
		logger.Error("system: read stats from redis failed",
			zap.String("key", key), zap.Error(err))
		return nil
	}
	if val == "" {
		return nil
	}

	var data interface{}
	if err := json.Unmarshal([]byte(val), &data); err != nil {
		// 反序列化失败,返回原始字符串
		return val
	}
	return data
}
