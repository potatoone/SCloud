// Package config 的加载器,基于 Viper 实现。
//
// 加载优先级(高→低):
//  1. 命令行参数(由 cmd 层通过 BindPFlag 绑定,可选)。
//  2. 环境变量(前缀 SCLOUD_)。
//  3. 配置文件(./config.yaml 或 --config 指定)。
//  4. 代码内默认值(defaults.go)。
package config

import (
	"fmt"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/spf13/viper"
)

// Load 加载配置。
//
// configFile 为配置文件路径:非空时使用指定文件;为空时依次搜索
// ./config.yaml、./config/config.yaml、/etc/scloud/config.yaml。
//
// 配置文件不存在不视为错误,将使用默认值 + 环境变量。
func Load(configFile string) (*Config, error) {
	v := viper.New()

	// 环境变量:前缀 SCLOUD_,键分隔符 . → _
	v.SetEnvPrefix("SCLOUD")
	v.SetEnvKeyReplacer(strings.NewReplacer(".", "_"))
	v.AutomaticEnv()

	// 设置默认值
	setViperDefaults(v)

	// 显式绑定与自动映射规则不符的环境变量
	bindEnvVars(v)

	// 配置文件
	if configFile != "" {
		v.SetConfigFile(configFile)
	} else {
		v.SetConfigName("config")
		v.SetConfigType("yaml")
		v.AddConfigPath(".")
		v.AddConfigPath("./config")
		v.AddConfigPath("/etc/scloud")
	}

	if err := v.ReadInConfig(); err != nil {
		// 配置文件未找到不报错,使用默认值 + 环境变量
		if _, ok := err.(viper.ConfigFileNotFoundError); !ok {
			return nil, fmt.Errorf("config: 读取配置文件失败: %w", err)
		}
	}

	// 反序列化到 Config 结构体
	var cfg Config
	if err := v.Unmarshal(&cfg); err != nil {
		return nil, fmt.Errorf("config: 反序列化失败: %w", err)
	}

	// JWT 签名密钥只从环境变量注入:配置文件中的 auth.jwt_secret 一律忽略,
	// 避免明文密钥随配置文件/打包/分享被静默启用(与 SCLOUD_STORAGE_MASTER_KEY 同一策略)。
	cfg.Auth.JWTSecret = os.Getenv("SCLOUD_AUTH_JWT_SECRET")

	// office 协作服务的共享密钥同策略:只从环境变量注入,与 office 服务共享,
	// 用于协作票据(HMAC 签名 + WS 房间准入)的本地校验,以及内部快照端点
	// (/internal/office/snapshot)的鉴权。
	cfg.Office.Secret = os.Getenv("SCLOUD_OFFICE_SECRET")

	return &cfg, nil
}

// Validate 校验配置完整性,返回第一个不满足必填项的错误。
//
// 校验规则:
//   - Auth.JWTSecret 不得为空且长度 >= 32 字节(只从环境变量 SCLOUD_AUTH_JWT_SECRET 注入,配置文件值被忽略)。
//   - SCLOUD_OFFICE_SECRET 非空时必须 >= 32 字节(未配置表示 office 协作整体关闭,属合法状态)。
//   - SCLOUD_STORAGE_MASTER_KEY 不得为空(只从环境变量读)。
//   - DB.Driver 必须为 postgres 或 sqlite。
//   - storage 至少配置 1 个后端,且每项都必须有 id 与 driver。
//   - upload.chunk_size 必须 > 0;upload.session_ttl 必须 > 0(且不应小于 24h)。
//   - log.level 必须是 debug|info|warn|error 之一。
//   - 各 interval 字段必须是可解析的 Go duration 字符串(如 30m/1h)。
//   - http.public_url 非空时必须是带 host 的绝对 URL。
func (c *Config) Validate() error {
	// JWTSecret 由 Load 从环境变量注入(配置文件值被忽略),不得为空。
	if c.Auth.JWTSecret == "" {
		return fmt.Errorf("config: 未设置 JWT 签名密钥,请通过环境变量 SCLOUD_AUTH_JWT_SECRET 提供(>= 32 字节;配置文件中的 auth.jwt_secret 已不再生效)")
	}
	// HMAC-SHA256 密钥至少 32 字节,避免暴力破解。
	if len(c.Auth.JWTSecret) < 32 {
		return fmt.Errorf("config: SCLOUD_AUTH_JWT_SECRET 长度不足 32 字节(当前 %d),请设置更长的随机密钥", len(c.Auth.JWTSecret))
	}
	// office 协作密钥:未配置表示该功能整体关闭(CollabSession 返回 503),属合法状态;
	// 一旦配置则必须是足够强的随机值 —— 它同时是内部端点 /internal/office/* 的
	// 唯一凭据与协作票据的 HMAC 密钥,弱密钥可被离线爆破后读写任意用户文件。
	if s := strings.TrimSpace(c.Office.Secret); s != "" && len(s) < 32 {
		return fmt.Errorf("config: SCLOUD_OFFICE_SECRET 长度不足 32 字节(当前 %d),请设置更长的随机密钥", len(s))
	}
	if os.Getenv("SCLOUD_STORAGE_MASTER_KEY") == "" {
		return fmt.Errorf("config: SCLOUD_STORAGE_MASTER_KEY 不能为空,请通过环境变量设置")
	}
	switch c.DB.Driver {
	case "postgres", "sqlite":
		// 合法驱动
	default:
		return fmt.Errorf("config: DB.Driver %q 不支持,仅支持 postgres 或 sqlite", c.DB.Driver)
	}

	// storage 至少要有一个后端。
	// 为空时进程能正常起来:注册循环一次都不执行,storage.Manager 里没有任何
	// 后端,而启动时不会为此报错 —— 直到首个上传 Get(storageID) 返回 not found,
	// 以一个与"没配后端"毫无关联的 500 暴露,排障要绕很远。这里直接拦住。
	if len(c.Storage) == 0 {
		return fmt.Errorf("config: storage 未配置任何存储后端,至少需要 1 个(driver: local | s3 | webdav)")
	}
	for i, b := range c.Storage {
		// ID 决定挂载路径(MountPathForID)且第一段 backend 被当作默认后端,
		// 为空会让默认后端退化成"MountPathForID("") == /" 这种无意义取值。
		if strings.TrimSpace(b.ID) == "" {
			return fmt.Errorf("config: storage[%d].id 不能为空(决定挂载路径与默认后端)", i)
		}
		if strings.TrimSpace(b.Driver) == "" {
			return fmt.Errorf("config: storage[%d].driver 不能为空(local | s3 | webdav)", i)
		}
	}

	// upload.chunk_size 必须为正,否则分片上传计算会出现除零/负数偏移。
	if c.Upload.ChunkSize <= 0 {
		return fmt.Errorf("config: upload.chunk_size 必须大于 0(当前 %d)", c.Upload.ChunkSize)
	}

	// upload.session_ttl 必须为正:0 会让 Redis 的 Set/Expire 把会话写成
	// 立即过期,上传 Init 之后 Chunk 立刻报"会话不存在"。
	if c.Upload.SessionTTL <= 0 {
		return fmt.Errorf("config: upload.session_ttl 必须大于 0(当前 %v);注意它不应小于 24h —— 孤儿会话扫描器的 cutoff 硬编码为 24h,会话 key 先过期会导致 Init 预扣的配额永不返还", c.Upload.SessionTTL)
	}

	// log.level 枚举校验。
	switch strings.ToLower(strings.TrimSpace(c.Log.Level)) {
	case "debug", "info", "warn", "error":
		// 合法级别
	default:
		return fmt.Errorf("config: log.level %q 非法,仅支持 debug|info|warn|error", c.Log.Level)
	}

	// interval 字符串必须可解析为 Go duration。
	intervals := []struct {
		key, val string
	}{
		{"org_sync.interval", c.OrgSync.Interval},
		{"scanner.interval", c.Scanner.Interval},
		{"stats.interval", c.Stats.Interval},
		{"stats.user_interval", c.Stats.UserInterval},
		{"stats.storage_interval", c.Stats.StorageInterval},
		{"stats.file_type_interval", c.Stats.FileTypeInterval},
		{"stats.system_interval", c.Stats.SystemInterval},
		{"stats.trend_interval", c.Stats.TrendInterval},
		{"indexer.sync_interval", c.Indexer.SyncInterval},
	}
	for _, it := range intervals {
		if strings.TrimSpace(it.val) == "" {
			continue
		}
		if _, err := time.ParseDuration(it.val); err != nil {
			return fmt.Errorf("config: %s %q 不是合法的时间间隔(如 30m/1h): %w", it.key, it.val, err)
		}
	}

	// public_url 非空时必须是带 host 的绝对 URL。
	if p := strings.TrimSpace(c.HTTP.PublicURL); p != "" {
		u, err := url.Parse(p)
		if err != nil || !u.IsAbs() || u.Host == "" {
			return fmt.Errorf("config: http.public_url %q 不是合法 URL(需形如 http(s)://host[:port])", c.HTTP.PublicURL)
		}
	}

	return nil
}
