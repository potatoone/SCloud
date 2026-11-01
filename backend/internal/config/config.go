// Package config 负责加载与管理 SCloud 后端全部配置。
//
// 配置采用 Viper 加载,优先级(高→低):
//  1. 命令行参数(由 cmd 层绑定 pflag,可选)。
//  2. 环境变量(前缀 SCLOUD_)。
//  3. 配置文件(./config.yaml 或 --config 指定)。
//  4. 代码内默认值(defaults.go)。
//
// 核心基础设施类配置(DB/Redis/Storage/Log/TLS/Addr)变更后必须重启;
// 业务类配置存 sc_settings KV 表,由 SettingService 热更,不在本包管理。
package config

import "time"

// Config 顶层配置结构,聚合全部子配置。
type Config struct {
	HTTP   HTTPConfig   `mapstructure:"http"`
	WebDAV WebDAVConfig `mapstructure:"webdav"`
	TLS    TLSConfig    `mapstructure:"tls"`
	DB     DBConfig     `mapstructure:"db"`
	Redis  RedisConfig  `mapstructure:"redis"`
	Auth   AuthConfig   `mapstructure:"auth"`
	// Storage 存储后端列表。每个后端有独立路径。
	// mount_path 由 ID 推导:personal→/home, shared→/shared, recycle→/trash。
	// MasterKey 只从环境变量 SCLOUD_STORAGE_MASTER_KEY 读。
	Storage    []BackendConfig    `mapstructure:"storage"`
	Upload     UploadConfig       `mapstructure:"upload"`
	Preview    PreviewConfig      `mapstructure:"preview"`
	Versioning VersioningConfig   `mapstructure:"versioning"`
	OAuth      OAuthConfig        `mapstructure:"oauth"`
	OrgSync    OrgSyncConfig      `mapstructure:"org_sync"`
	Log        LogConfig          `mapstructure:"log"`
	Scanner    ScannerConfig      `mapstructure:"scanner"`
	Stats      StatsConfig        `mapstructure:"stats"`
	Indexer    IndexerConfig      `mapstructure:"indexer"`
	Notify     NotificationConfig `mapstructure:"notification"`
	Bootstrap  BootstrapConfig    `mapstructure:"bootstrap"`
	Office     OfficeConfig       `mapstructure:"office"`
}

// OfficeConfig 自研 office 协作服务配置。
// BaseURL 为空表示未部署协作服务,协作会话签发端点返回未配置错误。
// Secret 只从环境变量 SCLOUD_OFFICE_SECRET 读(与 office 服务共享,
// 用于协作票据 HMAC 签名与内部端点鉴权),配置文件值一律忽略。
type OfficeConfig struct {
	BaseURL string `mapstructure:"base_url"` // office 服务对外地址,如 http://localhost:8200
	Secret  string `mapstructure:"-"`        // 内部共享密钥(只从环境变量注入)
}

// HTTPConfig HTTP 服务配置。核心基础设施类,变更后必须重启。
type HTTPConfig struct {
	Addr           string   `mapstructure:"addr"`             // 监听地址,默认 :8080
	PublicURL      string   `mapstructure:"public_url"`       // 对外公开 URL,如 https://cloud.example.com
	TrustProxy     bool     `mapstructure:"trust_proxy"`      // 是否信任反向代理头(X-Forwarded-For 等)
	MaxRequestBody int64    `mapstructure:"max_request_body"` // 普通接口请求体上限(bytes)
	AllowedOrigins []string `mapstructure:"allowed_origins"`  // CORS 允许的 Origin 白名单,为空时自动从 PublicURL 推导

	// RateRPS / RateBurst:每 IP 限流(令牌桶速率与突发),<=0 时回落 100/200。
	// 注意 IP 是共享维度:NAT/反代出口下几百个用户共用一个 IP,该层只做粗粒度兜底。
	RateRPS   int `mapstructure:"rate_rps"`
	RateBurst int `mapstructure:"rate_burst"`
	// UserRateRPS / UserRateBurst:每用户限流(认证后生效,挂在 authed/admin 组)。
	// 这一层才是"多用户共享出口 IP"场景下的公平性保障 —— 单用户突发只影响自己。
	// 两者任一 <=0 即不启用该层(保持只有 IP 层的旧行为)。
	UserRateRPS   int `mapstructure:"user_rate_rps"`
	UserRateBurst int `mapstructure:"user_rate_burst"`
}

// WebDAVConfig WebDAV 服务配置。核心基础设施类。
type WebDAVConfig struct {
	Prefix     string        `mapstructure:"prefix"`      // 路由前缀,默认 /dav
	EnableLock bool          `mapstructure:"enable_lock"` // 是否启用 WebDAV 锁
	LockTTL    time.Duration `mapstructure:"lock_ttl"`    // 锁存活时间
}

// TLSConfig TLS 配置。核心基础设施类。
type TLSConfig struct {
	CertFile string `mapstructure:"cert_file"` // TLS 证书文件路径(可选)
	KeyFile  string `mapstructure:"key_file"`  // TLS 私钥文件路径(可选)
}

// DBConfig 数据库配置。核心基础设施类,变更后必须重启。
type DBConfig struct {
	Driver  string `mapstructure:"driver"`   // postgres | sqlite
	DSN     string `mapstructure:"dsn"`      // 数据源名称
	MaxOpen int    `mapstructure:"max_open"` // 最大打开连接数
	MaxIdle int    `mapstructure:"max_idle"` // 最大空闲连接数
}

// RedisConfig Redis 缓存配置。核心基础设施类,变更后必须重启。
type RedisConfig struct {
	Addr     string `mapstructure:"addr"`     // Redis 地址,如 127.0.0.1:6379
	Password string `mapstructure:"password"` // Redis 密码(可选)
	DB       int    `mapstructure:"db"`       // Redis 数据库编号
	Dir      string `mapstructure:"dir"`      // Redis 数据持久化目录,如 ./db/redis(RDB/AOF 文件)
}

// AuthConfig 认证配置。核心基础设施类,变更后必须重启。
// JWTSecret 与 MasterKey 只从环境变量读:Load 时用 SCLOUD_AUTH_JWT_SECRET
// 注入并覆盖任何配置文件值,不落库不落配置文件;启动校验要求 >= 32 字节。
type AuthConfig struct {
	JWTSecret        string        `mapstructure:"jwt_secret"`         // JWT 签名密钥(必填,只从环境变量读,>= 32 字节)
	AccessTTL        time.Duration `mapstructure:"access_ttl"`         // Access Token 有效期,默认 15m
	RefreshTTL       time.Duration `mapstructure:"refresh_ttl"`        // Refresh Token 有效期,默认 168h
	EnableRegister   bool          `mapstructure:"enable_register"`    // 是否允许新用户注册,默认 false
	DefaultUserQuota int64         `mapstructure:"default_user_quota"` // 自助注册用户的默认存储配额(字节),0 = 不限
	LockPINHash      string        `mapstructure:"-"`                  // 锁屏 PIN bcrypt 哈希(运行时从 KV 加载,不落配置文件)

	// UnlockOnCorrectPassword 账号被"失败锁定"后,是否允许**正确密码**自行解锁。
	//
	// 默认 false(保持既有语义):任何请求在锁定窗口内一律 429,包括账号主人
	// 拿着正确密码 —— 于是"知道用户名 + 5 次错误密码"即可对任意账号实施
	// 15 分钟拒绝服务(R8 P2-8)。
	// 置 true 后:锁定窗口内仍会校验密码(带节流),密码正确即清除计数并放行。
	// 攻击面变化:锁定期间的猜测次数从 0 变为"每账号每 IP 每 10 秒 1 次",
	// 且每次都要付 bcrypt 成本 —— 需在可用性与爆破面之间按威胁模型取舍。
	UnlockOnCorrectPassword bool `mapstructure:"unlock_on_correct_password"`

	// LoginIPHourlyCap 同一来源 IP 每小时的登录尝试上限(成功 + 失败都计入)。
	//
	// 0 = 不启用(默认)。这是 K7(登录成功清零 per-IP 失败计数 → 可被用来无限期
	// 密码喷洒)的兜底层:失败计数已改为"成功只衰减不清零",而本计数器**成功登录
	// 也不重置**,只增不减,因此给"单 IP 总猜测量"设天花板。
	//
	// 取值需按「出口并发用户数 × 每人每小时登录次数 × 安全系数」估算;NAT/校园网/
	// 办公网出口下过小会误伤正常用户,故默认关闭,由部署方按需开启。
	LoginIPHourlyCap int `mapstructure:"login_ip_hourly_cap"`
}

// BackendConfig 存储后端配置。
type BackendConfig struct {
	ID     string         `mapstructure:"id"`     // 后端唯一标识
	Name   string         `mapstructure:"name"`   // 显示名
	Driver string         `mapstructure:"driver"` // 驱动类型: local | s3 | webdav
	Config map[string]any `mapstructure:"config"` // 驱动特定配置(local: path)
}

// MountPathForID 根据后端 ID 推导挂载路径。
func MountPathForID(id string) string {
	switch id {
	case "personal":
		return "/home"
	case "shared":
		return "/shared"
	case "recycle":
		return "/trash"
	default:
		return "/" + id
	}
}

// UploadConfig 上传配置。核心基础设施类。
type UploadConfig struct {
	MaxFileSize int64 `mapstructure:"max_file_size"` // 最大文件大小,0 = 不限
	ChunkSize   int64 `mapstructure:"chunk_size"`    // 分片大小,默认 5MB

	// SessionTTL 上传会话与其分片位图在 Redis 中的存活时长,默认 24h。
	//
	// ⚠️ 不得小于 24h:孤儿会话扫描器(OrphanScanner)的 cutoff 是硬编码的
	// 24h,且它用 SCAN 遍历**现存的** key —— 会话 key 若先过期,扫描器就再也
	// 扫不到它,既不会清理已写入的分片对象,也不会返还 Init 阶段原子预扣的
	// 配额,于是每份被放弃的上传都永久占着属主的配额
	// (见 internal/scanner/orphan_scanner.go 的 cutoff)。
	// 想缩短这个值,必须先把两侧的窗口改成同一来源。
	SessionTTL time.Duration `mapstructure:"session_ttl"`
}

// PreviewConfig 预览配置。核心基础设施类。
type PreviewConfig struct {
	MaxTextSize    int64  `mapstructure:"max_text_size"`    // 文本编辑上限,默认 5MB
	ThumbSize      int    `mapstructure:"thumb_size"`       // 缩略图短边像素,默认 256
	EnableVidTrans bool   `mapstructure:"enable_vid_trans"` // 是否启用视频转码
	ClamAVAddr     string `mapstructure:"clamav_addr"`      // ClamAV 服务地址,如 127.0.0.1:3310,空则不启用病毒扫描
}

// VersioningConfig 版本控制配置。默认不启用。
//
// 注意:这里管的是"写新版本时的策略"(是否存、存哪些扩展名、留几个),
// 版本的**过期清理**不在主进程,而由独立扫描器按 scanner.version_ttl_hours
// 执行(见 internal/scanner/version_scanner.go)。二者不是同一件事,
// 此前本结构里有一个 ttl_hours 字段,没有任何消费者,已移除。
type VersioningConfig struct {
	Enabled      bool     `mapstructure:"enabled"`       // 是否启用版本控制,默认 false
	WhitelistExt []string `mapstructure:"whitelist_ext"` // 启用版本保存的扩展名白名单
	MaxPerNode   int      `mapstructure:"max_per_node"`  // 每节点最多保留版本数,默认 5
}

// OAuthConfig OAuth 配置。默认不启用。
type OAuthConfig struct {
	Providers []OAuthProvider `mapstructure:"providers"` // OAuth 提供者列表
}

// OAuthProvider 单个 OAuth 提供者配置。
type OAuthProvider struct {
	ID           string   `mapstructure:"id"`            // 提供者 ID: github / google / oidc 等
	Name         string   `mapstructure:"name"`          // 显示名
	ClientID     string   `mapstructure:"client_id"`     // OAuth Client ID
	ClientSecret string   `mapstructure:"client_secret"` // OAuth Client Secret(只从环境变量/配置文件读)
	RedirectURI  string   `mapstructure:"redirect_uri"`  // 回调地址
	AuthURL      string   `mapstructure:"auth_url"`      // 授权端点
	TokenURL     string   `mapstructure:"token_url"`     // Token 端点
	UserInfoURL  string   `mapstructure:"user_info_url"` // UserInfo 端点或 OIDC userinfo
	Scopes       []string `mapstructure:"scopes"`        // 授权范围
	MapField     string   `mapstructure:"map_field"`     // 映射字段: sub/email/username/phone
	Enabled      bool     `mapstructure:"enabled"`       // 是否启用
}

// OrgSyncConfig 组织同步配置。默认不启用。
type OrgSyncConfig struct {
	Enabled         bool       `mapstructure:"enabled"`           // 是否启用组织同步
	Driver          string     `mapstructure:"driver"`            // 同步驱动: ldap | scim | api
	Interval        string     `mapstructure:"interval"`          // 同步周期,如 30m / 1h / 6h
	LDAP            LDAPConfig `mapstructure:"ldap"`              // LDAP 配置
	SCIM            SCIMConfig `mapstructure:"scim"`              // SCIM 配置
	API             APIConfig  `mapstructure:"api"`               // API 配置
	DefaultDeptPath string     `mapstructure:"default_dept_path"` // 默认部门路径,如 /dept/imported
	AutoCreateUser  bool       `mapstructure:"auto_create_user"`  // 是否自动创建用户
	DefaultRole     string     `mapstructure:"default_role"`      // 默认角色,如 user
	DefaultQuota    int64      `mapstructure:"default_quota"`     // 默认配额,0 = 不限
}

// LDAPConfig LDAP 配置。
type LDAPConfig struct {
	URL          string            `mapstructure:"url"`           // ldap://host:389 或 ldaps://host:636
	BindDN       string            `mapstructure:"bind_dn"`       // 绑定 DN
	BindPassword string            `mapstructure:"bind_password"` // 绑定密码(只从环境变量读)
	BaseDN       string            `mapstructure:"base_dn"`       // 搜索基准 DN
	UserFilter   string            `mapstructure:"user_filter"`   // 用户过滤器,如 (objectClass=person)
	GroupFilter  string            `mapstructure:"group_filter"`  // 组过滤器,如 (objectClass=group)
	UserAttrMap  map[string]string `mapstructure:"user_attr_map"` // 属性映射: uid->username, mail->email
	GroupAttr    string            `mapstructure:"group_attr"`    // 组名属性,如 cn
	MemberAttr   string            `mapstructure:"member_attr"`   // 成员属性,如 memberUid
	TLS          bool              `mapstructure:"tls"`           // 是否启用 TLS
}

// SCIMConfig SCIM 配置。
type SCIMConfig struct {
	Endpoint    string `mapstructure:"endpoint"`     // SCIM 端点,如 https://idp/scim/v2
	BearerToken string `mapstructure:"bearer_token"` // Bearer Token(只从环境变量读)
}

// APIConfig API 同步配置。
type APIConfig struct {
	UsersURL    string `mapstructure:"users_url"`    // 用户列表 API URL
	GroupsURL   string `mapstructure:"groups_url"`   // 组列表 API URL
	BearerToken string `mapstructure:"bearer_token"` // Bearer Token
}

// LogConfig 日志配置。核心基础设施类。
type LogConfig struct {
	Level  string `mapstructure:"level"`  // 日志级别: debug | info | warn | error
	Format string `mapstructure:"format"` // 输出格式: json | console
}

// NotificationConfig 邮件通知配置。默认不启用。
// SMTP 密码只从环境变量读:SCLOUD_NOTIFICATION_SMTP_PASSWORD(自动映射)或
// SCLOUD_SMTP_PASSWORD(显式别名,见 bindEnvVars)均可生效。
type NotificationConfig struct {
	EmailEnabled bool   `mapstructure:"email_enabled"` // 是否启用邮件通知
	SMTPHost     string `mapstructure:"smtp_host"`     // SMTP 主机,如 smtp.gmail.com
	SMTPPort     int    `mapstructure:"smtp_port"`     // SMTP 端口,如 587 / 465
	SMTPFrom     string `mapstructure:"smtp_from"`     // 发件人邮箱
	SMTPUser     string `mapstructure:"smtp_user"`     // 发件人用户名(通常等于 smtp_from)
	SMTPPassword string `mapstructure:"smtp_password"` // SMTP 密码(只从环境变量读)
	SMTPTLS      bool   `mapstructure:"smtp_tls"`      // 是否使用 STARTTLS
	SMTPSSL      bool   `mapstructure:"smtp_ssl"`      // 是否使用 SSL(端口 465 时通常为 true)
	SenderName   string `mapstructure:"sender_name"`   // 邮件签名名称,如 "SCloud 通知"
}

// BootstrapConfig 初始管理员账户配置。
// 启动时自动创建管理员(若不存在)。密码优先从环境变量读
// (SCLOUD_BOOTSTRAP_PASSWORD);注意配置文件中的同名项同样生效
// (与注释长期声称的"只从环境变量读"不一致,见 K14)。
type BootstrapConfig struct {
	AdminUsername string `mapstructure:"admin_username"` // 管理员用户名,默认 admin
	AdminPassword string `mapstructure:"admin_password"` // 管理员密码(只从环境变量读)
	AdminEmail    string `mapstructure:"admin_email"`    // 管理员邮箱(可选)
}

// ScannerConfig 扫描器配置。默认不启用,需独立部署 scloud-scanner 进程。
type ScannerConfig struct {
	Enabled           bool   `mapstructure:"enabled"`              // 是否启用扫描器
	Interval          string `mapstructure:"interval"`             // 扫描周期,如 1h / 6h / 24h
	HTTPAddr          string `mapstructure:"http_addr"`            // HTTP API 监听地址,默认 127.0.0.1:8091
	RecycleExpireDays int    `mapstructure:"recycle_expire_days"`  // 回收站过期天数
	VersionMaxPerNode int    `mapstructure:"version_max_per_node"` // 每节点最大版本数
	VersionTTLHours   int    `mapstructure:"version_ttl_hours"`    // 版本 TTL,0 = 不限
	BatchSize         int    `mapstructure:"batch_size"`           // 每批扫描条数
	DryRun            bool   `mapstructure:"dry_run"`              // 只扫描不删除(调试用)

	// QuarantineRetentionDays 病毒隔离副本(.quarantine/<nodeID> 与其 .json 记录)
	// 的保留天数,默认 30。到期后由 BlobGCScanner 清除。
	//
	// 语义与"孤儿缓存"不同:隔离副本是**安全事件的证据**,不是可再生缓存,
	// 所以按保留期删除而不是按引用计数删除。真正长期的审计留痕在
	// sc_security_logs(action=virus_quarantine),那里不受本项影响。
	// 想长期留存样本就把这里调大;实现里会钳到至少 24h,避免误配成 0 时
	// 把刚隔离的样本立刻删掉。
	QuarantineRetentionDays int `mapstructure:"quarantine_retention_days"`
}

// StatsConfig 统计器配置。默认不启用,需独立部署 scloud-stats 进程。
type StatsConfig struct {
	Enabled          bool   `mapstructure:"enabled"`            // 是否启用统计器
	Interval         string `mapstructure:"interval"`           // 主轮询周期
	HTTPAddr         string `mapstructure:"http_addr"`          // HTTP API 监听地址,默认 127.0.0.1:8092
	UserInterval     string `mapstructure:"user_interval"`      // 用户统计间隔
	StorageInterval  string `mapstructure:"storage_interval"`   // 存储统计间隔
	FileTypeInterval string `mapstructure:"file_type_interval"` // 类型统计间隔
	SystemInterval   string `mapstructure:"system_interval"`    // 系统统计间隔
	TrendInterval    string `mapstructure:"trend_interval"`     // 趋势图统计间隔
	// 注意:此处原先还有 snapshot_retention_days。它没有任何实现对应物 ——
	// 统计结果全部是带 TTL 的 Redis 缓存键(system/users/storage 2h、
	// filetypes 7h、trend 2~8h、status 24h),也无落库的快照表,
	// 因此不存在"按天保留/清理"的对象,该键已移除(详见 known-issues K28)。
	BatchSize int  `mapstructure:"batch_size"` // 每批扫描用户数
	DryRun    bool `mapstructure:"dry_run"`    // 只统计不写库
}

// IndexerConfig 索引服务配置。默认不启用,需独立部署 scloud-indexer 进程。
type IndexerConfig struct {
	Enabled            bool   `mapstructure:"enabled"`               // 是否启用索引服务
	Driver             string `mapstructure:"driver"`                // 索引驱动: meilisearch | elasticsearch
	DSN                string `mapstructure:"dsn"`                   // 索引库地址
	APIKey             string `mapstructure:"api_key"`               // 索引库 API Key(可选)
	IndexName          string `mapstructure:"index_name"`            // 索引名
	ListenAddr         string `mapstructure:"listen_addr"`           // 搜索 API 监听地址,默认 127.0.0.1:8090
	SyncInterval       string `mapstructure:"sync_interval"`         // 增量同步间隔
	BatchSize          int    `mapstructure:"batch_size"`            // 每批拉取条数
	FullReindexOnStart bool   `mapstructure:"full_reindex_on_start"` // 启动时全量重建
}
