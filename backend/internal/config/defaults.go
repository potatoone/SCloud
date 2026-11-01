// Package config 的默认值定义。
// 本文件集中管理所有配置项的代码内默认值,优先级最低。
package config

import (
	"time"

	"github.com/spf13/viper"
)

// defaultUserQuota 是自助注册用户的默认存储配额(10 GiB)。
//
// 为什么不是默认"不限"(0):注册端点在开启后是一个低门槛入口,新账户配额不限时,
// 任何能访问服务端口的人都可无限占用磁盘直到整体写满,进而拖垮所有用户的写入。
// 需要真正不限量时由管理员把该值显式改为 0,或针对单个用户调整配额
// (PATCH /admin/users/:id),属于有意识的放行而非默认行为。
const defaultUserQuota = int64(10 * 1024 * 1024 * 1024)

// Default 返回填充了全部默认值的 Config 指针。
// 优先级最低,可被配置文件、环境变量、命令行参数覆盖。
func Default() *Config {
	return &Config{
		HTTP: HTTPConfig{
			Addr:           ":8080",
			PublicURL:      "http://localhost:8080",
			TrustProxy:     false,
			MaxRequestBody: 10 * 1024 * 1024, // 10MB
			AllowedOrigins: []string{},       // 为空时由 server 从 PublicURL 推导
			// 每 IP:粗粒度兜底(共享维度)。从 100/200 提到 200/400:
			// NAT/反代出口下这一个桶要承载全部用户,阈值太低会让"几个人的
			// 正常操作"就把同出口所有人限掉。
			RateRPS:   200,
			RateBurst: 400,
			// 每用户:真正的公平性边界,取 IP 层的一半。
			// 比例与绝对值都经过实测校准:压到 50/100 时"批量上传 300 个
			// 文件"会被大量 429 打断(分片上传每个文件 3 个请求、目录打包
			// 与同步客户端同样会在数秒内打出上百个请求),属误伤核心场景。
			UserRateRPS:   100,
			UserRateBurst: 200,
		},
		WebDAV: WebDAVConfig{
			Prefix:     "/dav",
			EnableLock: true,
			LockTTL:    30 * time.Minute,
		},
		TLS: TLSConfig{
			CertFile: "",
			KeyFile:  "",
		},
		DB: DBConfig{
			Driver:  "sqlite",
			DSN:     "sqlite://./db/scloud.db",
			MaxOpen: 25,
			MaxIdle: 5,
		},
		Redis: RedisConfig{
			Addr:     "127.0.0.1:6379",
			Password: "",
			DB:       0,
			Dir:      "./db/redis",
		},
		Auth: AuthConfig{
			JWTSecret:        "",
			AccessTTL:        15 * time.Minute,
			RefreshTTL:       168 * time.Hour, // 7 天
			EnableRegister:   false,
			DefaultUserQuota: defaultUserQuota, // 10 GiB;0 = 不限
		},
		Storage: []BackendConfig{},
		Upload: UploadConfig{
			MaxFileSize: 0,               // 不限
			ChunkSize:   5 * 1024 * 1024, // 5MB = 5242880
			SessionTTL:  24 * time.Hour,  // 与孤儿会话扫描器的 cutoff 对齐
		},
		Preview: PreviewConfig{
			MaxTextSize:    5 * 1024 * 1024, // 5MB = 5242880
			ThumbSize:      256,
			EnableVidTrans: false,
			ClamAVAddr:     "",
		},
		Versioning: VersioningConfig{
			Enabled: true,
			WhitelistExt: []string{
				"md", "txt", "py", "js", "ts", "go",
				"json", "yaml", "xml", "sql", "sh", "conf",
				// 自研 office 文档（swd 文档 / sxl 表格 / spt 演示）
				"swd", "sxl", "spt",
			},
			MaxPerNode: 5,
		},
		OAuth: OAuthConfig{
			Providers: nil,
		},
		OrgSync: OrgSyncConfig{
			Enabled:         false,
			Driver:          "ldap",
			Interval:        "1h",
			DefaultDeptPath: "/dept/imported",
			AutoCreateUser:  false,
			DefaultRole:     "user",
			DefaultQuota:    0,
			LDAP: LDAPConfig{
				UserFilter:  "(objectClass=person)",
				GroupFilter: "(objectClass=group)",
				GroupAttr:   "cn",
				MemberAttr:  "memberOf",
			},
		},
		Log: LogConfig{
			Level:  "info",
			Format: "json",
		},
		Scanner: ScannerConfig{
			Enabled:           false,
			Interval:          "6h",
			HTTPAddr:          "127.0.0.1:8091",
			RecycleExpireDays: 30,
			VersionMaxPerNode: 5,
			VersionTTLHours:   0,
			BatchSize:         500,
			DryRun:            false,
			// 隔离副本保留 30 天:够管理员事后取证,又不至于让带毒样本永久占空间。
			QuarantineRetentionDays: 30,
		},
		Stats: StatsConfig{
			Enabled:          true,
			Interval:         "1h",
			HTTPAddr:         "127.0.0.1:8092",
			UserInterval:     "1h",
			StorageInterval:  "1h",
			FileTypeInterval: "6h",
			SystemInterval:   "1h",
			TrendInterval:    "1h",
			BatchSize:        100,
			DryRun:           false,
		},
		Indexer: IndexerConfig{
			Enabled:            false,
			Driver:             "meilisearch",
			DSN:                "http://localhost:7700",
			APIKey:             "",
			IndexName:          "scloud_nodes",
			ListenAddr:         "127.0.0.1:8090",
			SyncInterval:       "30s",
			BatchSize:          500,
			FullReindexOnStart: false,
		},
	}
}

// setViperDefaults 将全部默认值写入 Viper 实例。
// time.Duration 类型以字符串形式设置,由 Viper 的 DecodeHook 自动解析。
func setViperDefaults(v *viper.Viper) {
	// ---- HTTP ----
	v.SetDefault("http.addr", ":8080")
	v.SetDefault("http.public_url", "http://localhost:8080")
	v.SetDefault("http.trust_proxy", false)
	v.SetDefault("http.max_request_body", int64(10*1024*1024))
	// allowed_origins 为空时由 server 从 public_url 推导。
	v.SetDefault("http.allowed_origins", []string{})
	v.SetDefault("http.rate_rps", 200)
	v.SetDefault("http.rate_burst", 400)
	v.SetDefault("http.user_rate_rps", 100)
	v.SetDefault("http.user_rate_burst", 200)

	// ---- WebDAV ----
	v.SetDefault("webdav.prefix", "/dav")
	v.SetDefault("webdav.enable_lock", true)
	v.SetDefault("webdav.lock_ttl", "30m")

	// ---- TLS ----
	v.SetDefault("tls.cert_file", "")
	v.SetDefault("tls.key_file", "")

	// ---- DB ----
	v.SetDefault("db.driver", "sqlite")
	v.SetDefault("db.dsn", "sqlite://./db/scloud.db")
	v.SetDefault("db.max_open", 25)
	v.SetDefault("db.max_idle", 5)

	// ---- Redis ----
	v.SetDefault("redis.addr", "127.0.0.1:6379")
	v.SetDefault("redis.password", "")
	v.SetDefault("redis.db", 0)
	v.SetDefault("redis.dir", "./db/redis")

	// ---- Auth ----
	v.SetDefault("auth.jwt_secret", "")
	v.SetDefault("auth.access_ttl", "15m")
	v.SetDefault("auth.refresh_ttl", "168h")
	v.SetDefault("auth.enable_register", false)
	v.SetDefault("auth.default_user_quota", defaultUserQuota)
	// 默认 false:锁定窗口内一律拒绝(含正确密码),管理员用
	// POST /admin/users/:id/unlock 人工解锁。置 true 后正确密码可自解锁,
	// 代价是锁定期间仍接受密码校验(有节流),见 AuthConfig 注释。
	v.SetDefault("auth.unlock_on_correct_password", false)
	// 单 IP 每小时登录尝试上限:0 = 关闭(见 AuthConfig.LoginIPHourlyCap)。
	v.SetDefault("auth.login_ip_hourly_cap", 0)

	// ---- Storage ----（backends 从配置文件加载，master_key 从环境变量读）

	// ---- Upload ----
	v.SetDefault("upload.max_file_size", int64(0))
	v.SetDefault("upload.chunk_size", int64(5*1024*1024))
	// 会话存活时长:默认 24h,与孤儿会话扫描器的 cutoff 对齐。
	// 不得小于 24h(原因见 UploadConfig.SessionTTL 注释)。
	v.SetDefault("upload.session_ttl", "24h")

	// ---- Preview ----
	v.SetDefault("preview.max_text_size", int64(5*1024*1024))
	v.SetDefault("preview.thumb_size", 256)
	v.SetDefault("preview.enable_vid_trans", false)
	v.SetDefault("preview.clamav_addr", "")

	// ---- Versioning ----
	// 默认开启:README 与 docs/features/files.md 都把"文本编辑 + 版本控制"作为
	// 已交付能力对外描述,而此前默认是 false —— 运营者按文档部署后,用户覆盖
	// 保存文本时旧内容永久丢失且不会收到任何提示,与产品宣称直接冲突。
	// 白名单已限定为文本/代码/自研 office 格式(md/txt/py/js/ts/go/json/yaml/
	// xml/sql/sh/conf/swd/sxl/spt),且每节点默认只保留最近 5 个版本,风险可控。
	// 运营者仍可用 versioning.enabled=false 或后台 VERSIONING_ENABLED 关闭。
	v.SetDefault("versioning.enabled", true)
	v.SetDefault("versioning.whitelist_ext", []string{
		"md", "txt", "py", "js", "ts", "go",
		"json", "yaml", "xml", "sql", "sh", "conf",
		"swd", "sxl", "spt",
	})
	v.SetDefault("versioning.max_per_node", 5)

	// ---- OrgSync ----
	v.SetDefault("org_sync.enabled", false)
	v.SetDefault("org_sync.driver", "ldap")
	v.SetDefault("org_sync.interval", "1h")
	v.SetDefault("org_sync.default_dept_path", "/dept/imported")
	v.SetDefault("org_sync.auto_create_user", false)
	v.SetDefault("org_sync.default_role", "user")
	v.SetDefault("org_sync.default_quota", int64(0))

	// ---- OrgSync / LDAP ----
	v.SetDefault("org_sync.ldap.url", "")
	v.SetDefault("org_sync.ldap.bind_dn", "")
	v.SetDefault("org_sync.ldap.bind_password", "")
	v.SetDefault("org_sync.ldap.base_dn", "")
	v.SetDefault("org_sync.ldap.user_filter", "(objectClass=person)")
	v.SetDefault("org_sync.ldap.group_filter", "(objectClass=group)")
	v.SetDefault("org_sync.ldap.user_attr_map", map[string]string{})
	v.SetDefault("org_sync.ldap.group_attr", "cn")
	v.SetDefault("org_sync.ldap.member_attr", "memberOf")
	v.SetDefault("org_sync.ldap.tls", false)

	// ---- OrgSync / SCIM ----
	v.SetDefault("org_sync.scim.endpoint", "")
	v.SetDefault("org_sync.scim.bearer_token", "")

	// ---- OrgSync / API ----
	v.SetDefault("org_sync.api.users_url", "")
	v.SetDefault("org_sync.api.groups_url", "")
	v.SetDefault("org_sync.api.bearer_token", "")

	// ---- Log ----
	v.SetDefault("log.level", "info")
	v.SetDefault("log.format", "json")

	// ---- Scanner ----
	v.SetDefault("scanner.enabled", false)
	v.SetDefault("scanner.interval", "6h")
	v.SetDefault("scanner.http_addr", "127.0.0.1:8091")
	v.SetDefault("scanner.recycle_expire_days", 30)
	v.SetDefault("scanner.version_max_per_node", 5)
	v.SetDefault("scanner.version_ttl_hours", 0)
	v.SetDefault("scanner.batch_size", 500)
	v.SetDefault("scanner.dry_run", false)
	v.SetDefault("scanner.quarantine_retention_days", 30)

	// ---- Stats ----
	// 默认开启:此前只有 start.bat 会用 SCLOUD_STATS_ENABLED=true 覆盖打开,
	// 而按 docs/getting-started/deployment.md 用 systemd/Docker 部署时该进程
	// 会直接打印 "stats disabled, exiting" 退出 —— 管理后台统计面板在任何
	// 非 start.bat 部署下都是空的,且没有任何报错提示。
	// 与 scanner/indexer 的默认值口径保持一致(二者也依赖 start.bat 打开,
	// 但 stats 的缺失不会让 /health 告警,问题更隐蔽)。
	v.SetDefault("stats.enabled", true)
	v.SetDefault("stats.interval", "1h")
	v.SetDefault("stats.http_addr", "127.0.0.1:8092")
	v.SetDefault("stats.user_interval", "1h")
	v.SetDefault("stats.storage_interval", "1h")
	v.SetDefault("stats.file_type_interval", "6h")
	v.SetDefault("stats.system_interval", "1h")
	v.SetDefault("stats.trend_interval", "1h")
	v.SetDefault("stats.batch_size", 100)
	v.SetDefault("stats.dry_run", false)

	// ---- Indexer ----
	v.SetDefault("indexer.enabled", false)
	v.SetDefault("indexer.driver", "meilisearch")
	v.SetDefault("indexer.dsn", "http://localhost:7700")
	v.SetDefault("indexer.api_key", "")
	v.SetDefault("indexer.index_name", "scloud_nodes")
	v.SetDefault("indexer.listen_addr", "127.0.0.1:8090")
	v.SetDefault("indexer.sync_interval", "30s")
	v.SetDefault("indexer.batch_size", 500)
	v.SetDefault("indexer.full_reindex_on_start", false)

	// ---- Notification ----
	v.SetDefault("notification.email_enabled", false)
	v.SetDefault("notification.smtp_host", "")
	v.SetDefault("notification.smtp_port", 587)
	v.SetDefault("notification.smtp_from", "")
	v.SetDefault("notification.smtp_user", "")
	v.SetDefault("notification.smtp_password", "")
	v.SetDefault("notification.smtp_tls", false)
	v.SetDefault("notification.smtp_ssl", false)
	v.SetDefault("notification.sender_name", "SCloud 通知")

	// ---- Bootstrap ----
	v.SetDefault("bootstrap.admin_username", "admin")
	v.SetDefault("bootstrap.admin_password", "")
	v.SetDefault("bootstrap.admin_email", "")

	// ---- Office ----（base_url 为空 = 未部署协作服务;secret 只从环境变量读）
	v.SetDefault("office.base_url", "")
}

// bindEnvVars 显式绑定环境变量名与配置键不一致的项。
// 大多数环境变量通过 AutomaticEnv 自动匹配(SCLOUD_ 前缀 + 键中 . 替换为 _)。
// 此处仅绑定与自动映射规则不符的变量,见 docs/configuration.md。
func bindEnvVars(v *viper.Viper) {
	// TLS: SCLOUD_TLS_CERT / SCLOUD_TLS_KEY → tls.cert_file / tls.key_file
	v.BindEnv("tls.cert_file", "SCLOUD_TLS_CERT")
	v.BindEnv("tls.key_file", "SCLOUD_TLS_KEY")

	// Upload: SCLOUD_UPLOAD_MAX_SIZE → upload.max_file_size
	v.BindEnv("upload.max_file_size", "SCLOUD_UPLOAD_MAX_SIZE")

	// SMTP: SCLOUD_SMTP_PASSWORD → notification.smtp_password
	//
	// 自动映射出来的名字是 SCLOUD_NOTIFICATION_SMTP_PASSWORD(键带 notification
	// 前缀),而文档、config.yaml 注释与 NotificationConfig 的字段注释写的都是
	// SCLOUD_SMTP_PASSWORD —— 按文档配了这个变量的人,密码实际上是空的,
	// 表现为"邮件发不出去但没有任何报错指向密码"(K14)。这里把文档里的名字
	// 也绑上,两个名字都能生效,不再有陷阱。
	v.BindEnv("notification.smtp_password", "SCLOUD_SMTP_PASSWORD")

	// Preview: SCLOUD_PREVIEW_MAX_TEXT → preview.max_text_size
	v.BindEnv("preview.max_text_size", "SCLOUD_PREVIEW_MAX_TEXT")

	// OrgSync: 简化前缀的环境变量
	v.BindEnv("org_sync.default_dept_path", "SCLOUD_ORG_SYNC_DEFAULT_DEPT")
	v.BindEnv("org_sync.auto_create_user", "SCLOUD_ORG_SYNC_AUTO_CREATE")

	// LDAP: SCLOUD_LDAP_* → org_sync.ldap.*
	v.BindEnv("org_sync.ldap.url", "SCLOUD_LDAP_URL")
	v.BindEnv("org_sync.ldap.bind_dn", "SCLOUD_LDAP_BIND_DN")
	v.BindEnv("org_sync.ldap.bind_password", "SCLOUD_LDAP_BIND_PASSWORD")
	v.BindEnv("org_sync.ldap.base_dn", "SCLOUD_LDAP_BASE_DN")

	// SCIM: SCLOUD_SCIM_* → org_sync.scim.*
	v.BindEnv("org_sync.scim.endpoint", "SCLOUD_SCIM_ENDPOINT")
	v.BindEnv("org_sync.scim.bearer_token", "SCLOUD_SCIM_TOKEN")

	// Scanner: 简化名
	v.BindEnv("scanner.recycle_expire_days", "SCLOUD_SCANNER_RECYCLE_DAYS")
	v.BindEnv("scanner.version_max_per_node", "SCLOUD_SCANNER_VERSION_MAX")
	v.BindEnv("scanner.version_ttl_hours", "SCLOUD_SCANNER_VERSION_TTL")
	v.BindEnv("scanner.batch_size", "SCLOUD_SCANNER_BATCH")
	v.BindEnv("scanner.quarantine_retention_days", "SCLOUD_SCANNER_QUARANTINE_DAYS")

	// Stats: 简化名
	v.BindEnv("stats.file_type_interval", "SCLOUD_STATS_FILETYPE_INTERVAL")
	v.BindEnv("stats.batch_size", "SCLOUD_STATS_BATCH")

	// Indexer: 简化名
	v.BindEnv("indexer.index_name", "SCLOUD_INDEXER_NAME")
	v.BindEnv("indexer.listen_addr", "SCLOUD_INDEXER_LISTEN")
	v.BindEnv("indexer.batch_size", "SCLOUD_INDEXER_BATCH")
	v.BindEnv("indexer.full_reindex_on_start", "SCLOUD_INDEXER_FULL_ON_START")

	// Bootstrap: SCLOUD_BOOTSTRAP_* → bootstrap.*
	v.BindEnv("bootstrap.admin_username", "SCLOUD_BOOTSTRAP_USERNAME")
	v.BindEnv("bootstrap.admin_password", "SCLOUD_BOOTSTRAP_PASSWORD")
	v.BindEnv("bootstrap.admin_email", "SCLOUD_BOOTSTRAP_EMAIL")
}
