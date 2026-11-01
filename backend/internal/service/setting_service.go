// Package service 的系统设置服务。
//
// setting_service.go 实现:
//   - 业务类配置 KV 表(sc_settings)热更
//   - 内存缓存(TTL 1min,变更时自动 refresh)
//   - ETag 标志(变更时更新,供前端轮询/WS 推送)
//   - 类型校验(bool/int/string/list)
//   - Schema 元信息(类型/范围/默认值)
//
// 设计原则:
//   - 核心基础设施类配置(DB/Redis/Storage/Log/TLS/Addr)不支持热更,只存在于 config/viper。
//   - 业务类配置存 sc_settings KV 表,由本服务管理热更。
//   - 环境变量/配置文件在建库时作为 default;KV 存在时以 KV 为准(热更覆盖)。
package service

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"strconv"
	"strings"
	"sync"
	"time"

	"go.uber.org/zap"
	"gorm.io/datatypes"

	"scloud/internal/cache"
	"scloud/internal/config"
	"scloud/internal/http/response"
	"scloud/internal/models"
	"scloud/internal/pkg/logger"
	"scloud/internal/repository"
)

// ============================================================================
// 类型定义
// ============================================================================

// SettingType 系统设置值类型。
type SettingType string

const (
	SettingTypeBool SettingType = "bool"
	SettingTypeInt  SettingType = "int"
	SettingTypeStr  SettingType = "string"
	SettingTypeList SettingType = "list" // 逗号分离
)

// SettingGroup 设置项归属的进程。
//
// 为什么需要它:配置都存同一张 KV 表,但**管理它的页面不一样** ——
// 系统设置页只管主进程,三个独立进程(scanner/stats/indexer)的配置各自独立,
// 由各自的面板管理。此前没有这个字段,系统设置页就把 schema 全量渲染了一遍,
// 于是同一批 SCANNER_*/STATS_*/INDEXER_* 项在两个页面都能改,标签还各写一套。
type SettingGroup string

const (
	// SettingGroupCore 主进程(系统设置页)
	SettingGroupCore SettingGroup = "core"
	// SettingGroupScanner 扫描器 scloud-scanner
	SettingGroupScanner SettingGroup = "scanner"
	// SettingGroupStats 统计器 scloud-stats
	SettingGroupStats SettingGroup = "stats"
	// SettingGroupIndexer 索引服务 scloud-indexer
	SettingGroupIndexer SettingGroup = "indexer"
	// SettingGroupFile 文件与协作：文件体积/预览/表格导入限制 + 协作席位
	SettingGroupFile SettingGroup = "file"
)

// SettingMeta 系统设置项的元信息(类型/范围/默认值/归属进程)。
type SettingMeta struct {
	Key           string
	Desc          string
	Type          SettingType
	Min           *int64
	Max           *int64
	ElemValidator string // 字符串类型的枚举白名单(逗号分隔,留空=不限制)
	Default       string
	// Group 归属进程。由 key 前缀推导,见 assignGroups。
	Group SettingGroup
	// Sensitive 敏感项:值不得经管理接口明文下发,也不得写入日志。
	//
	// 典型是"本身就是凭据或凭据派生值"的设置项(锁屏 PIN 的 bcrypt 哈希、
	// 第三方 API Key)。这类值此前会随 GET /admin/system/settings 全量下发,
	// 并在每次写入时被原文记进日志 —— 等于把可离线爆破的哈希和长期有效的
	// Key 扩散到每一个能看日志的地方。
	Sensitive bool
}

// ============================================================================
// SettingService 接口
// ============================================================================

// SettingService 系统设置服务接口。
// 提供业务配置的读取(带缓存)、更新(带类型校验)、批量操作及 ETag 标志。
type SettingService interface {
	// 读取与批量
	GetString(key string, def string) string
	GetBool(key string, def bool) bool
	GetInt(key string, def int64) int64
	GetList(key string, def []string) []string // split comma
	// BatchGet 给前端一次性传送
	BatchGet(keys []string) (map[string]string, error)
	// 更新
	Set(key, value string) error // 类型校验
	BatchSet(kv map[string]string) error
	// schema
	GetSchemaMap() map[string]SettingMeta // 返回所有元信息
	// IsSensitive 判断设置项是否为敏感项(值不明文下发、不入日志)。
	IsSensitive(key string) bool
	// 标志/ETag
	GetETag() string     // 变更时更新
	RefreshCache() error // 更新内存缓存
}

// SettingMaskPlaceholder 敏感设置项经管理接口下发时的占位符。
//
// 语义约定:GET 返回该值表示"已设置但不展示原文";PATCH 收到该值表示"不修改"
// (管理页常见交互:密码框留空即保持原值)。这样"拉取配置 → 原样保存"的往返
// 不会把真实值覆盖成占位符。
const SettingMaskPlaceholder = "********"

// ============================================================================
// settingService 实现
// ============================================================================

// settingService SettingService 接口的具体实现。
//
// 内存缓存: map[key]value(TTL 1min,或变更时自动 refresh)。
// ETag: 基于 KV 全量内容的 SHA-256 摘要前 16 字符,变更时更新。
// 存储格式: sc_settings.Value 为 datatypes.JSON,存储 JSON 字符串(json.Marshal(value))。
type settingService struct {
	repo     repository.SettingRepository
	redis    *cache.Redis
	cfg      *config.Config
	schema   map[string]SettingMeta
	mu       sync.RWMutex
	cache    map[string]string
	cacheExp time.Time
	cacheTTL time.Duration
	etag     string
}

// NewSettingService 创建系统设置服务实例。
//
// 参数:
//   - repo: SettingRepository(KV 数据访问层)
//   - redis: Redis 客户端(用于 WS 推送标识,可选)
//   - cfg: 全局配置(用于从环境变量/配置文件读取 default)
func NewSettingService(
	repo repository.SettingRepository,
	redis *cache.Redis,
	cfg *config.Config,
) SettingService {
	s := &settingService{
		repo:     repo,
		redis:    redis,
		cfg:      cfg,
		schema:   make(map[string]SettingMeta),
		cache:    make(map[string]string),
		cacheTTL: 1 * time.Minute,
	}
	s.initSchema()
	s.seedDefaults()
	_ = s.RefreshCache()
	return s
}

// ============================================================================
// Schema 初始化
// ============================================================================

// initSchema 初始化业务配置 schema。
//
// 只包含业务类配置(可热更);核心基础设施类配置不在其中(只支持重启变更)。
func (s *settingService) initSchema() {
	s.schema = map[string]SettingMeta{
		"USER_REGISTRATION": {
			Key:     "USER_REGISTRATION",
			Desc:    "允许注册",
			Type:    SettingTypeBool,
			Default: "false",
		},
		"VERSIONING_ENABLED": {
			Key:     "VERSIONING_ENABLED",
			Desc:    "是否开启版本控制",
			Type:    SettingTypeBool,
			Default: "false",
		},
		"PREVIEW_MAX_TEXT": {
			Key:     "PREVIEW_MAX_TEXT",
			Desc:    "文本编辑上限",
			Type:    SettingTypeInt,
			Min:     ptrInt64(0),
			Max:     ptrInt64(1073741824),
			Default: "5242880",
		},
		"PREVIEW_MAX_DOC": {
			Key:     "PREVIEW_MAX_DOC",
			Desc:    "文档预览上限(字节)",
			Type:    SettingTypeInt,
			Min:     ptrInt64(0),
			Max:     ptrInt64(1073741824),
			Default: "52428800",
		},
		"SHEET_MAX_ROWS": {
			Key:     "SHEET_MAX_ROWS",
			Desc:    "表格编辑行数上限",
			Type:    SettingTypeInt,
			Min:     ptrInt64(1),
			Max:     ptrInt64(1000000),
			Default: "5000",
		},
		"SHEET_MAX_COLS": {
			Key:     "SHEET_MAX_COLS",
			Desc:    "表格编辑列数上限",
			Type:    SettingTypeInt,
			Min:     ptrInt64(1),
			Max:     ptrInt64(16384),
			Default: "256",
		},
		"XLSX_IMPORT_MAX_ROWS": {
			Key:     "XLSX_IMPORT_MAX_ROWS",
			Desc:    "xlsx 导入行数上限",
			Type:    SettingTypeInt,
			Min:     ptrInt64(1),
			Max:     ptrInt64(1000000),
			Default: "2000",
		},
		"XLSX_IMPORT_MAX_COLS": {
			Key:     "XLSX_IMPORT_MAX_COLS",
			Desc:    "xlsx 导入列数上限",
			Type:    SettingTypeInt,
			Min:     ptrInt64(1),
			Max:     ptrInt64(16384),
			Default: "256",
		},
		"COLLAB_MAX_EDITORS": {
			Key:     "COLLAB_MAX_EDITORS",
			Desc:    "文档协作编辑席位数上限",
			Type:    SettingTypeInt,
			Min:     ptrInt64(1),
			Max:     ptrInt64(1000),
			Default: "8",
		},
		"MAX_UPLOAD_SIZE": {
			Key:     "MAX_UPLOAD_SIZE",
			Desc:    "上传文件大小上限(字节)，0 = 不限",
			Type:    SettingTypeInt,
			Min:     ptrInt64(0),
			Max:     ptrInt64(8 * 1024 * 1024 * 1024),
			Default: "1073741824",
		},
		"RECYCLE_EXPIRE_DAYS": {
			Key:     "RECYCLE_EXPIRE_DAYS",
			Desc:    "回收站保留天",
			Type:    SettingTypeInt,
			Min:     ptrInt64(1),
			Max:     ptrInt64(365),
			Default: "30",
		},
		"WEBDAV_LOCK_TTL": {
			Key:     "WEBDAV_LOCK_TTL",
			Desc:    "WebDAV 锁超时秒(需重启生效:运行时由 config.yaml 的 webdav.lock_ttl 决定)",
			Type:    SettingTypeInt,
			Min:     ptrInt64(60),
			Max:     ptrInt64(86400),
			Default: "3600",
		},
		"BRAND_NAME": {
			Key:     "BRAND_NAME",
			Desc:    "站点名",
			Type:    SettingTypeStr,
			Default: "SCloud",
		},
		"ALLOWED_LIST": {
			Key:     "ALLOWED_LIST",
			Desc:    "图片预览格式",
			Type:    SettingTypeList,
			Default: "png,jpg",
		},
		"CREATE_PERSONAL_SPACE": {
			Key:     "CREATE_PERSONAL_SPACE",
			Desc:    "注册时自动创建个人空间(/home/<username>)",
			Type:    SettingTypeBool,
			Default: "true",
		},
		// ---- 主题与品牌 ----
		"THEME_MODE": {
			Key:     "THEME_MODE",
			Desc:    "默认主题模式(light/dark)",
			Type:    SettingTypeStr,
			Default: "light",
		},
		"PRIMARY_COLOR": {
			Key:     "PRIMARY_COLOR",
			Desc:    "主题主色(十六进制,如 #6750A4,留空用默认)",
			Type:    SettingTypeStr,
			Default: "",
		},
		"SECONDARY_COLOR": {
			Key:     "SECONDARY_COLOR",
			Desc:    "主题强调色(十六进制,留空用默认)",
			Type:    SettingTypeStr,
			Default: "",
		},
		"LOGO_URL": {
			Key:     "LOGO_URL",
			Desc:    "站点 Logo 图片 URL(留空显示文字标识)",
			Type:    SettingTypeStr,
			Default: "",
		},
		"SIDEBAR_MODE": {
			Key:     "SIDEBAR_MODE",
			Desc:    "侧栏默认模式(expanded/collapsed)",
			Type:    SettingTypeStr,
			Default: "expanded",
		},
		// ---- 扫描器 (scloud-scanner) ----
		"SCANNER_INTERVAL": {
			Key:     "SCANNER_INTERVAL",
			Desc:    "扫描器运行间隔(Go duration 格式,如 1h/6h/24h)",
			Type:    SettingTypeStr,
			Default: "6h",
		},
		"SCANNER_RECYCLE_EXPIRE_DAYS": {
			Key:     "SCANNER_RECYCLE_EXPIRE_DAYS",
			Desc:    "回收站过期天数",
			Type:    SettingTypeInt,
			Min:     ptrInt64(1),
			Max:     ptrInt64(365),
			Default: "30",
		},
		"SCANNER_VERSION_MAX_PER_NODE": {
			Key:     "SCANNER_VERSION_MAX_PER_NODE",
			Desc:    "每节点最大版本数",
			Type:    SettingTypeInt,
			Min:     ptrInt64(0),
			Max:     ptrInt64(100),
			Default: "5",
		},
		"SCANNER_VERSION_TTL_HOURS": {
			Key:     "SCANNER_VERSION_TTL_HOURS",
			Desc:    "版本保留小时数(0=不限)",
			Type:    SettingTypeInt,
			Min:     ptrInt64(0),
			Max:     ptrInt64(8760),
			Default: "0",
		},
		"SCANNER_BATCH_SIZE": {
			Key:     "SCANNER_BATCH_SIZE",
			Desc:    "每批扫描条数",
			Type:    SettingTypeInt,
			Min:     ptrInt64(10),
			Max:     ptrInt64(5000),
			Default: "500",
		},
		"SCANNER_QUARANTINE_RETENTION_DAYS": {
			Key:     "SCANNER_QUARANTINE_RETENTION_DAYS",
			Desc:    "病毒隔离副本保留天数(到期后清除样本与记录;审计留痕另存于安全日志)",
			Type:    SettingTypeInt,
			Min:     ptrInt64(1),
			Max:     ptrInt64(3650),
			Default: "30",
		},
		"SCANNER_DRY_RUN": {
			Key:     "SCANNER_DRY_RUN",
			Desc:    "扫描器只扫描不删除(调试用)",
			Type:    SettingTypeBool,
			Default: "false",
		},
		// ---- 日志类数据保留(cleanup 定时任务) ----
		"SECURITY_LOG_RETENTION_DAYS": {
			Key:     "SECURITY_LOG_RETENTION_DAYS",
			Desc:    "安全日志(sc_security_logs)保留天数",
			Type:    SettingTypeInt,
			Min:     ptrInt64(1),
			Max:     ptrInt64(3650),
			Default: "90",
		},
		"SHARE_VISIT_RETENTION_DAYS": {
			Key:     "SHARE_VISIT_RETENTION_DAYS",
			Desc:    "分享访问记录(sc_share_visits)保留天数",
			Type:    SettingTypeInt,
			Min:     ptrInt64(1),
			Max:     ptrInt64(3650),
			Default: "90",
		},
		// ---- 统计器 (scloud-stats) ----
		"STATS_INTERVAL": {
			Key:     "STATS_INTERVAL",
			Desc:    "统计器主轮询间隔(Go duration 格式,如 30m/1h)",
			Type:    SettingTypeStr,
			Default: "1h",
		},
		"STATS_USER_INTERVAL": {
			Key:     "STATS_USER_INTERVAL",
			Desc:    "用户统计间隔(Go duration 格式)",
			Type:    SettingTypeStr,
			Default: "1h",
		},
		"STATS_STORAGE_INTERVAL": {
			Key:     "STATS_STORAGE_INTERVAL",
			Desc:    "存储统计间隔(Go duration 格式)",
			Type:    SettingTypeStr,
			Default: "6h",
		},
		"STATS_FILE_TYPE_INTERVAL": {
			Key:     "STATS_FILE_TYPE_INTERVAL",
			Desc:    "文件类型统计间隔(Go duration 格式)",
			Type:    SettingTypeStr,
			Default: "6h",
		},
		"STATS_SYSTEM_INTERVAL": {
			Key:     "STATS_SYSTEM_INTERVAL",
			Desc:    "系统统计间隔(Go duration 格式)",
			Type:    SettingTypeStr,
			Default: "5m",
		},
		// ---- 索引服务 (scloud-indexer) ----
		"INDEXER_SYNC_INTERVAL": {
			Key:     "INDEXER_SYNC_INTERVAL",
			Desc:    "索引增量同步间隔(Go duration 格式,如 5m/30m)",
			Type:    SettingTypeStr,
			Default: "5m",
		},
		"INDEXER_BATCH_SIZE": {
			Key:     "INDEXER_BATCH_SIZE",
			Desc:    "索引同步每批拉取条数",
			Type:    SettingTypeInt,
			Min:     ptrInt64(10),
			Max:     ptrInt64(10000),
			Default: "500",
		},
		// ---- 登录页风格 ----
		"LOGIN_STYLE": {
			Key:     "LOGIN_STYLE",
			Desc:    "登录页风格(lockscreen/classic)",
			Type:    SettingTypeStr,
			Default: "lockscreen",
		},
		// ---- 锁屏 PIN ----
		"LOCKSCREEN_PIN": {
			Key:     "LOCKSCREEN_PIN",
			Desc:    "锁屏 PIN(4-8 位数字,留空表示未设置,存储为 bcrypt 哈希)",
			Type:    SettingTypeStr,
			Default: "",
			// 值是 bcrypt 哈希:PIN 空间只有 4-8 位数字,哈希一旦外泄即可离线爆破。
			Sensitive: true,
		},
		// ---- 自动锁屏 ----
		"AUTO_LOCK_MINUTES": {
			Key:     "AUTO_LOCK_MINUTES",
			Desc:    "自动锁屏时间(分钟,0=不自动锁屏,默认 60 即 1 小时)",
			Type:    SettingTypeInt,
			Min:     ptrInt64(0),
			Max:     ptrInt64(360),
			Default: "60",
		},
		// ---- 天气数据源 ----
		// 桌面天气组件与锁屏天气共用这一个数据源。凭据只落在服务端:
		// 前端一律通过 GET /weather 取数,拿不到 API Key(publicKeys 只放
		// WEATHER_PROVIDER / WEATHER_CITY 这类非敏感项)。
		"WEATHER_PROVIDER": {
			Key:           "WEATHER_PROVIDER",
			Desc:          "天气数据源(none=不启用/qweather=和风天气/openweather=OpenWeather/custom=自定义地址)",
			Type:          SettingTypeStr,
			ElemValidator: "none,qweather,openweather,custom",
			Default:       "none",
		},
		"WEATHER_API_KEY": {
			Key:     "WEATHER_API_KEY",
			Desc:    "天气数据源 API Key(qweather/openweather 必填;custom 用于附加鉴权参数)",
			Type:    SettingTypeStr,
			Default: "",
			// 长期有效的第三方凭据:不下发前端、不入日志。
			Sensitive: true,
		},
		"WEATHER_API_URL": {
			Key:     "WEATHER_API_URL",
			Desc:    "自定义数据源地址(WEATHER_PROVIDER=custom 时使用,{city} 替换为城市名,{key} 替换为 API Key)",
			Type:    SettingTypeStr,
			Default: "",
		},
		"WEATHER_CITY": {
			Key:     "WEATHER_CITY",
			Desc:    "天气默认城市(留空则由客户端传入城市名)",
			Type:    SettingTypeStr,
			Default: "",
		},
	}

	s.assignGroups()
}

// assignGroups 按 key 前缀标注每一项的归属进程。
//
// 用前缀推导而不是逐条在字面量里手写 Group:
//   - 32 条手写一遍就有 32 次标错的机会;
//   - 更要紧的是新增项容易漏标 —— 漏标的后果不是一个字段没颜色,而是它
//     可能同时出现在两个页面或两边都不出现(前端按归属过滤)。
//
// 前缀即归属是既有约定,schema 里的分组注释本来就按这个前缀划分
// (见上方 "---- 扫描器 (scloud-scanner) ----" 等)。
// 默认落到 core,因此主进程新增设置项无需任何标注。
func (s *settingService) assignGroups() {
	for key, meta := range s.schema {
		switch {
		case strings.HasPrefix(key, "SCANNER_"):
			meta.Group = SettingGroupScanner
		case strings.HasPrefix(key, "STATS_"):
			meta.Group = SettingGroupStats
		case strings.HasPrefix(key, "INDEXER_"):
			meta.Group = SettingGroupIndexer
		case strings.HasPrefix(key, "PREVIEW_"),
			strings.HasPrefix(key, "SHEET_"),
			strings.HasPrefix(key, "XLSX_"),
			strings.HasPrefix(key, "COLLAB_"),
			strings.HasPrefix(key, "MAX_"):
			meta.Group = SettingGroupFile
		default:
			meta.Group = SettingGroupCore
		}
		s.schema[key] = meta
	}
}

// seedDefaults 将环境变量/配置文件中的值作为 default 写入 KV 表(仅首次)。
//
// 规则: 若 KV 不存,建时从环境变量读成 default;若 KV 存在,以 KV 为准(热更覆盖)。
func (s *settingService) seedDefaults() {
	ctx := context.Background()

	// 一次性拉取全部已有 KV,避免逐 key Get 造成的 N 次查询。
	existing := make(map[string]bool)
	if rows, err := s.repo.GetAll(ctx); err != nil {
		logger.Warn("setting: load existing settings failed", zap.Error(err))
	} else {
		for _, row := range rows {
			existing[row.Key] = true
		}
	}

	envDefaults := s.envDefaults()

	for key, meta := range s.schema {
		// KV 已存在,跳过
		if existing[key] {
			continue
		}

		// KV 不存在,使用 default(优先环境变量,其次 schema default)
		defVal := meta.Default
		if envVal, ok := envDefaults[key]; ok && envVal != "" {
			defVal = envVal
		}

		// 写入 KV
		valJSON, _ := json.Marshal(defVal)
		if err := s.repo.Set(ctx, &models.Setting{
			Key:   key,
			Value: datatypes.JSON(valJSON),
		}); err != nil {
			logger.Warn("setting: seed default failed",
				zap.String("key", key), zap.Error(err))
		}
	}
}

// envDefaults 从全局配置中提取与环境变量对应的默认值。
//
// 将 config 中的核心参数映射到 KV schema key,作为建库时的 default。
func (s *settingService) envDefaults() map[string]string {
	m := make(map[string]string)
	// USER_REGISTRATION: 从 config.Auth.EnableRegister 读 default
	if s.cfg != nil {
		m["USER_REGISTRATION"] = boolStr(s.cfg.Auth.EnableRegister)
		m["VERSIONING_ENABLED"] = boolStr(s.cfg.Versioning.Enabled)
		m["PREVIEW_MAX_TEXT"] = strconv.FormatInt(s.cfg.Preview.MaxTextSize, 10)
		m["WEBDAV_LOCK_TTL"] = strconv.FormatInt(int64(s.cfg.WebDAV.LockTTL.Seconds()), 10)

		// 扫描器
		m["SCANNER_INTERVAL"] = s.cfg.Scanner.Interval
		m["SCANNER_RECYCLE_EXPIRE_DAYS"] = strconv.Itoa(s.cfg.Scanner.RecycleExpireDays)
		m["SCANNER_VERSION_MAX_PER_NODE"] = strconv.Itoa(s.cfg.Scanner.VersionMaxPerNode)
		m["SCANNER_VERSION_TTL_HOURS"] = strconv.Itoa(s.cfg.Scanner.VersionTTLHours)
		m["SCANNER_BATCH_SIZE"] = strconv.Itoa(s.cfg.Scanner.BatchSize)
		m["SCANNER_QUARANTINE_RETENTION_DAYS"] = strconv.Itoa(s.cfg.Scanner.QuarantineRetentionDays)
		m["SCANNER_DRY_RUN"] = boolStr(s.cfg.Scanner.DryRun)

		// 统计器
		m["STATS_INTERVAL"] = s.cfg.Stats.Interval
		m["STATS_USER_INTERVAL"] = s.cfg.Stats.UserInterval
		m["STATS_STORAGE_INTERVAL"] = s.cfg.Stats.StorageInterval
		m["STATS_FILE_TYPE_INTERVAL"] = s.cfg.Stats.FileTypeInterval
		m["STATS_SYSTEM_INTERVAL"] = s.cfg.Stats.SystemInterval

		// 索引服务
		m["INDEXER_SYNC_INTERVAL"] = s.cfg.Indexer.SyncInterval
		m["INDEXER_BATCH_SIZE"] = strconv.Itoa(s.cfg.Indexer.BatchSize)
	}
	return m
}

// ============================================================================
// 读取方法(带缓存)
// ============================================================================

// GetString 读取字符串类型设置,不存在时返回 def。
func (s *settingService) GetString(key, def string) string {
	val, ok := s.getCached(key)
	if !ok {
		return def
	}
	return val
}

// GetBool 读取布尔类型设置,不存在或解析失败时返回 def。
func (s *settingService) GetBool(key string, def bool) bool {
	val, ok := s.getCached(key)
	if !ok {
		return def
	}
	b, err := strconv.ParseBool(val)
	if err != nil {
		return def
	}
	return b
}

// GetInt 读取整数类型设置,不存在或解析失败时返回 def。
func (s *settingService) GetInt(key string, def int64) int64 {
	val, ok := s.getCached(key)
	if !ok {
		return def
	}
	n, err := strconv.ParseInt(val, 10, 64)
	if err != nil {
		return def
	}
	return n
}

// GetList 读取列表类型设置(逗号分离),不存在时返回 def。
func (s *settingService) GetList(key string, def []string) []string {
	val, ok := s.getCached(key)
	if !ok {
		return def
	}
	parts := strings.Split(val, ",")
	result := make([]string, 0, len(parts))
	for _, p := range parts {
		p = strings.TrimSpace(p)
		if p != "" {
			result = append(result, p)
		}
	}
	if len(result) == 0 {
		return def
	}
	return result
}

// BatchGet 批量读取设置,返回 map[key]value。
// 不存在的 key 使用 schema default;schema 中也没有的 key 跳过。
func (s *settingService) BatchGet(keys []string) (map[string]string, error) {
	// 确保缓存有效
	if err := s.ensureCache(); err != nil {
		return nil, err
	}

	s.mu.RLock()
	defer s.mu.RUnlock()

	result := make(map[string]string, len(keys))
	for _, key := range keys {
		if val, ok := s.cache[key]; ok {
			result[key] = val
			continue
		}
		// 使用 schema default
		if meta, ok := s.schema[key]; ok {
			result[key] = meta.Default
		}
	}
	return result, nil
}

// ============================================================================
// 更新方法(带类型校验)
// ============================================================================

// Set 更新单个设置项(带类型校验)。
func (s *settingService) Set(key, value string) error {
	meta, ok := s.schema[key]
	if !ok {
		return response.NewApiError(response.ErrCodeParamInvalid, "未知的设置项: "+key)
	}
	// 敏感项:收到占位符表示"不修改",保持原值(否则"拉取→原样保存"会毁掉真实值)
	if meta.Sensitive && value == SettingMaskPlaceholder {
		return nil
	}
	if err := s.validateValue(meta, value); err != nil {
		return err
	}

	ctx := context.Background()
	valJSON, _ := json.Marshal(value)
	if err := s.repo.Set(ctx, &models.Setting{
		Key:   key,
		Value: datatypes.JSON(valJSON),
	}); err != nil {
		return fmt.Errorf("setting: set %s failed: %w", key, err)
	}

	// 更新内存缓存与 ETag
	s.mu.Lock()
	s.cache[key] = value
	s.mu.Unlock()
	s.updateETag()

	logger.Info("setting: updated",
		zap.String("key", key), zap.String("value", s.logValue(key, value)))
	return nil
}

// logValue 返回可安全入日志的值:敏感项一律返回占位符。
func (s *settingService) logValue(key, value string) string {
	if s.IsSensitive(key) {
		return SettingMaskPlaceholder
	}
	return value
}

// IsSensitive 判断设置项是否为敏感项。未知 key 视为非敏感(不影响既有行为)。
func (s *settingService) IsSensitive(key string) bool {
	meta, ok := s.schema[key]
	return ok && meta.Sensitive
}

// BatchSet 批量更新设置项(全部校验通过后才写入)。
func (s *settingService) BatchSet(kv map[string]string) error {
	// 先校验全部
	for key, value := range kv {
		meta, ok := s.schema[key]
		if !ok {
			return response.NewApiError(response.ErrCodeParamInvalid, "未知的设置项: "+key)
		}
		// 敏感项的占位符=不修改,跳过校验与写入
		if meta.Sensitive && value == SettingMaskPlaceholder {
			continue
		}
		if err := s.validateValue(meta, value); err != nil {
			return err
		}
	}

	// 全部校验通过,逐个写入
	ctx := context.Background()
	for key, value := range kv {
		if s.IsSensitive(key) && value == SettingMaskPlaceholder {
			continue
		}
		valJSON, _ := json.Marshal(value)
		if err := s.repo.Set(ctx, &models.Setting{
			Key:   key,
			Value: datatypes.JSON(valJSON),
		}); err != nil {
			return fmt.Errorf("setting: batch set %s failed: %w", key, err)
		}
	}

	// 刷新缓存与 ETag
	_ = s.RefreshCache()
	logger.Info("setting: batch updated", zap.Int("count", len(kv)))
	return nil
}

// ============================================================================
// Schema / ETag / 缓存管理
// ============================================================================

// GetSchemaMap 返回全部设置项的元信息。
func (s *settingService) GetSchemaMap() map[string]SettingMeta {
	result := make(map[string]SettingMeta, len(s.schema))
	for k, v := range s.schema {
		result[k] = v
	}
	return result
}

// GetETag 返回当前设置的 ETag 标志(变更时更新)。
func (s *settingService) GetETag() string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.etag
}

// RefreshCache 从 DB 重新加载全部设置到内存缓存,并更新 ETag。
func (s *settingService) RefreshCache() error {
	ctx := context.Background()
	settings, err := s.repo.GetAll(ctx)
	if err != nil {
		return fmt.Errorf("setting: refresh cache failed: %w", err)
	}

	newCache := make(map[string]string, len(settings))
	for _, st := range settings {
		var val string
		if err := json.Unmarshal(st.Value, &val); err != nil {
			// 兼容非字符串 JSON(如纯数字/布尔)
			val = string(st.Value)
		}
		newCache[st.Key] = val
	}

	s.mu.Lock()
	s.cache = newCache
	s.cacheExp = time.Now().Add(s.cacheTTL)
	s.mu.Unlock()

	s.updateETag()
	return nil
}

// ============================================================================
// 内部方法
// ============================================================================

// getCached 从内存缓存读取值(缓存过期时自动刷新)。
func (s *settingService) getCached(key string) (string, bool) {
	if err := s.ensureCache(); err != nil {
		// 缓存刷新失败,尝试直接读 DB
		return s.readFromDB(key)
	}

	s.mu.RLock()
	val, ok := s.cache[key]
	s.mu.RUnlock()
	return val, ok
}

// ensureCache 确保内存缓存有效(过期时刷新)。
func (s *settingService) ensureCache() error {
	s.mu.RLock()
	expired := time.Now().After(s.cacheExp)
	s.mu.RUnlock()
	if !expired {
		return nil
	}
	return s.RefreshCache()
}

// readFromDB 直接从 DB 读取单个 key(缓存失效时的回退路径)。
func (s *settingService) readFromDB(key string) (string, bool) {
	ctx := context.Background()
	st, err := s.repo.Get(ctx, key)
	if err != nil {
		return "", false
	}
	var val string
	if err := json.Unmarshal(st.Value, &val); err != nil {
		val = string(st.Value)
	}
	return val, true
}

// updateETag 基于全量 KV 内容计算 ETag(SHA-256 摘要前 16 字符)。
func (s *settingService) updateETag() {
	s.mu.RLock()
	defer s.mu.RUnlock()

	h := sha256.New()
	for k, v := range s.cache {
		h.Write([]byte(k))
		h.Write([]byte("="))
		h.Write([]byte(v))
		h.Write([]byte(";"))
	}
	s.etag = hex.EncodeToString(h.Sum(nil))[:16]
}

// validateValue 根据 schema 类型校验值。
func (s *settingService) validateValue(meta SettingMeta, value string) error {
	switch meta.Type {
	case SettingTypeBool:
		if _, err := strconv.ParseBool(value); err != nil {
			return response.NewApiError(response.ErrCodeParamInvalid,
				meta.Key+" 需要 bool 值(true/false)")
		}
	case SettingTypeInt:
		n, err := strconv.ParseInt(value, 10, 64)
		if err != nil {
			return response.NewApiError(response.ErrCodeParamInvalid,
				meta.Key+" 需要整数")
		}
		if meta.Min != nil && n < *meta.Min {
			return response.NewApiError(response.ErrCodeParamInvalid,
				meta.Key+" 最小值为 "+strconv.FormatInt(*meta.Min, 10))
		}
		if meta.Max != nil && n > *meta.Max {
			return response.NewApiError(response.ErrCodeParamInvalid,
				meta.Key+" 最大值为 "+strconv.FormatInt(*meta.Max, 10))
		}
	case SettingTypeStr:
		if err := validateEnum(meta, value); err != nil {
			return err
		}
	case SettingTypeList:
		// 列表类型不额外校验(逗号分离)
	default:
		return response.NewApiError(response.ErrCodeParamInvalid,
			meta.Key+" 未知类型: "+string(meta.Type))
	}
	return nil
}

// validateEnum 校验字符串取值是否落在 schema 的枚举白名单内。
//
// SettingMeta.ElemValidator 以逗号分隔给出允许取值(留空 = 不限制):
// 用于"天气数据源"这类取值集合固定的配置,防止管理后台填入无效值后
// 天气组件静默取不到数据。空值一律放行(允许留空 = 未配置)。
func validateEnum(meta SettingMeta, value string) error {
	allowed := strings.TrimSpace(meta.ElemValidator)
	if allowed == "" || value == "" {
		return nil
	}
	for _, opt := range strings.Split(allowed, ",") {
		if strings.TrimSpace(opt) == value {
			return nil
		}
	}
	return response.NewApiError(response.ErrCodeParamInvalid,
		meta.Key+" 取值必须是: "+allowed)
}

// ============================================================================
// 辅助函数
// ============================================================================

// ptrInt64 返回 int64 指针(用于 schema 的 Min/Max)。
func ptrInt64(v int64) *int64 {
	return &v
}

// boolStr 将布尔值转为字符串 "true"/"false"。
func boolStr(b bool) string {
	if b {
		return "true"
	}
	return "false"
}
