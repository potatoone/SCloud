package config

import (
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"testing"
	"time"
)

// CFG-001: 默认 HTTP 地址
func TestDefault_HTTPAddr(t *testing.T) {
	cfg := Default()
	if cfg.HTTP.Addr != ":8080" {
		t.Errorf("HTTP.Addr: got %q, want %q", cfg.HTTP.Addr, ":8080")
	}
}

// CFG-002: 默认数据库配置
func TestDefault_DB(t *testing.T) {
	cfg := Default()
	if cfg.DB.Driver != "sqlite" {
		t.Errorf("DB.Driver: got %q, want %q", cfg.DB.Driver, "sqlite")
	}
	if cfg.DB.DSN != "sqlite://./db/scloud.db" {
		t.Errorf("DB.DSN: got %q, want %q", cfg.DB.DSN, "sqlite://./db/scloud.db")
	}
}

// CFG-003: 默认 Redis 配置
func TestDefault_Redis(t *testing.T) {
	cfg := Default()
	if cfg.Redis.Addr != "127.0.0.1:6379" {
		t.Errorf("Redis.Addr: got %q, want %q", cfg.Redis.Addr, "127.0.0.1:6379")
	}
}

// CFG-004: 默认认证配置
func TestDefault_Auth(t *testing.T) {
	cfg := Default()
	if cfg.Auth.AccessTTL != 15*time.Minute {
		t.Errorf("AccessTTL: got %v, want %v", cfg.Auth.AccessTTL, 15*time.Minute)
	}
	if cfg.Auth.RefreshTTL != 168*time.Hour {
		t.Errorf("RefreshTTL: got %v, want %v", cfg.Auth.RefreshTTL, 168*time.Hour)
	}
}

// CFG-005: 默认上传配置
func TestDefault_Upload(t *testing.T) {
	cfg := Default()
	expectedChunk := int64(5 * 1024 * 1024)
	if cfg.Upload.ChunkSize != expectedChunk {
		t.Errorf("ChunkSize: got %d, want %d", cfg.Upload.ChunkSize, expectedChunk)
	}
	// 会话 TTL 默认必须与孤儿会话扫描器的 cutoff(24h)一致:短于它会导致
	// 会话 key 先过期、扫描器扫不到,放弃的上传不清理分片也不返还预扣配额。
	if cfg.Upload.SessionTTL != 24*time.Hour {
		t.Errorf("SessionTTL: got %v, want %v", cfg.Upload.SessionTTL, 24*time.Hour)
	}
}

// CFG-006: 挂载路径推导 personal
func TestMountPathForID_Personal(t *testing.T) {
	if got := MountPathForID("personal"); got != "/home" {
		t.Errorf("MountPathForID(\"personal\"): got %q, want %q", got, "/home")
	}
}

// CFG-007: 挂载路径推导 shared
func TestMountPathForID_Shared(t *testing.T) {
	if got := MountPathForID("shared"); got != "/shared" {
		t.Errorf("MountPathForID(\"shared\"): got %q, want %q", got, "/shared")
	}
}

// CFG-008: 挂载路径推导 recycle
func TestMountPathForID_Recycle(t *testing.T) {
	if got := MountPathForID("recycle"); got != "/trash" {
		t.Errorf("MountPathForID(\"recycle\"): got %q, want %q", got, "/trash")
	}
}

// CFG-009: 自定义 ID
func TestMountPathForID_Custom(t *testing.T) {
	if got := MountPathForID("backup"); got != "/backup" {
		t.Errorf("MountPathForID(\"backup\"): got %q, want %q", got, "/backup")
	}
}

// isolateEnv 清空当前进程的 SCLOUD_* 环境变量。
//
// Viper 默认把空字符串环境变量视为「未设置」,因此清空后配置文件的值才能生效。
// CI 会给所有用例注入 SCLOUD_REDIS_ADDR / SCLOUD_AUTH_JWT_SECRET 等变量,
// 不隔离的话「从 YAML 加载」这类断言会读到 CI 环境而不是临时文件。
func isolateEnv(t *testing.T) {
	t.Helper()
	for _, kv := range os.Environ() {
		key, _, ok := strings.Cut(kv, "=")
		if ok && strings.HasPrefix(key, "SCLOUD_") {
			t.Setenv(key, "")
		}
	}
}

// CFG-010: 从 YAML 文件加载
func TestLoadFromYAML(t *testing.T) {
	isolateEnv(t)

	dir := t.TempDir()
	yamlPath := filepath.Join(dir, "config.yaml")
	yamlContent := `http:
  addr: ":9090"
  public_url: "http://test.example.com"
db:
  driver: "sqlite"
  dsn: "sqlite://./test.db"
redis:
  addr: "192.168.1.1:6379"
`
	if err := os.WriteFile(yamlPath, []byte(yamlContent), 0644); err != nil {
		t.Fatalf("WriteFile failed: %v", err)
	}

	cfg, err := Load(yamlPath)
	if err != nil {
		t.Fatalf("Load failed: %v", err)
	}
	if cfg.HTTP.Addr != ":9090" {
		t.Errorf("HTTP.Addr: got %q, want %q", cfg.HTTP.Addr, ":9090")
	}
	if cfg.HTTP.PublicURL != "http://test.example.com" {
		t.Errorf("HTTP.PublicURL: got %q, want %q", cfg.HTTP.PublicURL, "http://test.example.com")
	}
	if cfg.Redis.Addr != "192.168.1.1:6379" {
		t.Errorf("Redis.Addr: got %q, want %q", cfg.Redis.Addr, "192.168.1.1:6379")
	}
}

// CFG-011: 环境变量覆盖
func TestLoadFromEnv(t *testing.T) {
	// 设置环境变量
	os.Setenv("SCLOUD_HTTP_ADDR", ":9090")
	defer os.Unsetenv("SCLOUD_HTTP_ADDR")

	// 加载配置（无配置文件，使用默认值 + 环境变量）
	cfg, err := Load("")
	if err != nil {
		t.Fatalf("Load failed: %v", err)
	}
	if cfg.HTTP.Addr != ":9090" {
		t.Errorf("HTTP.Addr: got %q, want %q", cfg.HTTP.Addr, ":9090")
	}
}

// CFG-012: JWT 密钥只从环境变量注入,配置文件中的同名项被忽略
func TestLoad_JWTSecretEnvOnly(t *testing.T) {
	const envSecret = "env-only-secret-0123456789abcdef" // >= 32 字节
	t.Setenv("SCLOUD_AUTH_JWT_SECRET", envSecret)

	dir := t.TempDir()
	yamlPath := filepath.Join(dir, "config.yaml")
	yamlContent := `auth:
  jwt_secret: "file-secret-must-be-ignored-0123456789"
`
	if err := os.WriteFile(yamlPath, []byte(yamlContent), 0644); err != nil {
		t.Fatalf("WriteFile failed: %v", err)
	}

	cfg, err := Load(yamlPath)
	if err != nil {
		t.Fatalf("Load failed: %v", err)
	}
	if cfg.Auth.JWTSecret != envSecret {
		t.Fatalf("JWTSecret: got %q, want 环境变量值", cfg.Auth.JWTSecret)
	}
}

// CFG-013: 仅配置文件提供密钥(未设环境变量)时被忽略,Validate 拒绝启动
func TestLoad_JWTSecretFileOnlyRejected(t *testing.T) {
	t.Setenv("SCLOUD_AUTH_JWT_SECRET", "")

	dir := t.TempDir()
	yamlPath := filepath.Join(dir, "config.yaml")
	yamlContent := `auth:
  jwt_secret: "file-only-secret-0123456789abcdef"
`
	if err := os.WriteFile(yamlPath, []byte(yamlContent), 0644); err != nil {
		t.Fatalf("WriteFile failed: %v", err)
	}

	cfg, err := Load(yamlPath)
	if err != nil {
		t.Fatalf("Load failed: %v", err)
	}
	if cfg.Auth.JWTSecret != "" {
		t.Fatalf("仅配置文件提供密钥时应被忽略(为空), got %q", cfg.Auth.JWTSecret)
	}
	if err := cfg.Validate(); err == nil {
		t.Fatal("仅配置文件提供密钥时 Validate 应报错(强制环境变量注入)")
	}
}

// CFG-014: 环境变量长度不足 32 字节被 Validate 拒绝
func TestValidate_RejectsShortJWTSecret(t *testing.T) {
	t.Setenv("SCLOUD_AUTH_JWT_SECRET", "short")
	cfg := Default()
	cfg.Auth.JWTSecret = "short" // Validate 校验 Load 注入后的值
	if err := cfg.Validate(); err == nil {
		t.Fatal("JWTSecret 小于 32 字节时 Validate 应报错")
	}
}

// validBase 返回一个"其余必填项都已满足"的配置骨架,便于针对单项规则写断言。
//
// Validate 是从上到下短路的:少配了 JWTSecret / master key 会先于被测规则报错,
// 让用例误判成"规则生效了"。这里把前置条件一次性铺满。
func validBase(t *testing.T) *Config {
	t.Helper()
	t.Setenv("SCLOUD_STORAGE_MASTER_KEY", "test-master-key-not-used-for-crypto")
	cfg := Default()
	cfg.Auth.JWTSecret = strings.Repeat("a", 32)
	cfg.Storage = []BackendConfig{{ID: "personal", Name: "用户空间", Driver: "local"}}
	return cfg
}

// CFG-019: 扫描器默认值,重点是可配置项必须有合理默认(不能是 0)。
//
// quarantine_retention_days 若为 0,隔离副本会在实现里被钳到 24h —— 能跑,
// 但等于配置失效(管理员以为设了 30 天其实是 1 天)。这里把默认值钉住。
func TestDefault_Scanner(t *testing.T) {
	cfg := Default()
	if cfg.Scanner.RecycleExpireDays != 30 {
		t.Errorf("recycle_expire_days: got %d, want 30", cfg.Scanner.RecycleExpireDays)
	}
	if cfg.Scanner.QuarantineRetentionDays != 30 {
		t.Errorf("quarantine_retention_days: got %d, want 30", cfg.Scanner.QuarantineRetentionDays)
	}
	if cfg.Scanner.BatchSize != 500 {
		t.Errorf("batch_size: got %d, want 500", cfg.Scanner.BatchSize)
	}
}

// CFG-020: 从 config.yaml 加载 scanner.quarantine_retention_days。
//
// 覆盖"配置键名 ↔ 结构体字段"这条链路:默认值对(TestDefault_Scanner)只证明
// 结构体默认填对了,证明不了 yaml 里的键能映射进来。此前 K17 的教训正是
// 多个配置项"看起来能配、其实 mapstructure 名对不上或根本没字段"。
func TestLoad_QuarantineRetentionDays(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "config.yaml")
	content := "db:\n  driver: sqlite\n  dsn: '" + filepath.ToSlash(filepath.Join(dir, "t.db")) + "'\n" +
		"redis:\n  addr: 127.0.0.1:6379\n" +
		"log:\n  level: info\n  format: json\n" +
		"storage:\n  - id: local1\n    driver: local\n" +
		"scanner:\n  quarantine_retention_days: 7\n"
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatalf("写配置: %v", err)
	}

	t.Setenv("SCLOUD_STORAGE_MASTER_KEY", "test-master-key")
	t.Setenv("SCLOUD_AUTH_JWT_SECRET", strings.Repeat("k", 40))

	cfg, err := Load(path)
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if got := cfg.Scanner.QuarantineRetentionDays; got != 7 {
		t.Errorf("quarantine_retention_days: got %d, want 7(yaml 键未映射到结构体)", got)
	}
}

// CFG-016: storage 为空必须在启动期被拒(K17)
//
// 此前空列表不会让进程起不来:注册循环一次都不执行,storage.Manager 里没有
// 任何后端,直到首个上传 Get(storageID) 返回 not found 才暴露,且与真实原因
// 毫无关联。
func TestValidate_RejectsEmptyStorage(t *testing.T) {
	cfg := validBase(t)
	cfg.Storage = nil
	if err := cfg.Validate(); err == nil {
		t.Fatal("storage 为空时 Validate 应报错")
	}

	cfg = validBase(t)
	cfg.Storage = []BackendConfig{}
	if err := cfg.Validate(); err == nil {
		t.Fatal("storage 为空切片时 Validate 同样应报错")
	}
}

// CFG-017: storage 每一项都必须有 id 与 driver
func TestValidate_RejectsStorageEntryWithoutIDOrDriver(t *testing.T) {
	cfg := validBase(t)
	cfg.Storage = []BackendConfig{{ID: "  ", Driver: "local"}}
	if err := cfg.Validate(); err == nil {
		t.Fatal("storage[].id 为空应报错(id 决定挂载路径与默认后端)")
	}

	cfg = validBase(t)
	cfg.Storage = []BackendConfig{{ID: "personal", Driver: ""}}
	if err := cfg.Validate(); err == nil {
		t.Fatal("storage[].driver 为空应报错")
	}

	// 正向:合法配置不应因为新加的规则而失败,否则等于把部署全挡在门外。
	cfg = validBase(t)
	if err := cfg.Validate(); err != nil {
		t.Fatalf("合法 storage 配置不应报错: %v", err)
	}
}

// CFG-018: upload.session_ttl 必须为正
func TestValidate_RejectsNonPositiveSessionTTL(t *testing.T) {
	cfg := validBase(t)
	cfg.Upload.SessionTTL = 0
	if err := cfg.Validate(); err == nil {
		t.Fatal("session_ttl = 0 会让 Redis 会话立即过期,Validate 应报错")
	}

	cfg = validBase(t)
	cfg.Upload.SessionTTL = -time.Minute
	if err := cfg.Validate(); err == nil {
		t.Fatal("session_ttl 为负应报错")
	}
}

// CFG-015: 仓库随附的 config.yaml 与代码默认值不得漂移(R8 P2-1)。
//
// 历史缺陷:R7 把 versioning 默认改为"启用 + 含 swd/sxl/spt 白名单",
// 但 config.yaml 仍显式写 enabled:false 且白名单缺自研 office 格式 ——
// 显式配置优先级高于默认值,全新部署开箱即用就没有版本控制,
// 自研文档(最需要版本兜底)永不产生版本。
// 本测试加载仓库真实 config.yaml,对"曾被修过默认值"的配置组逐一比对。
func TestRepoConfigYAML_NoDriftFromDefaults(t *testing.T) {
	yamlPath := filepath.Join("..", "..", "config.yaml")
	if _, err := os.Stat(yamlPath); err != nil {
		t.Skipf("仓库 config.yaml 不存在(%v),跳过漂移检查", err)
	}
	cfg, err := Load(yamlPath)
	if err != nil {
		t.Fatalf("Load(仓库 config.yaml) failed: %v", err)
	}
	def := Default()

	if cfg.Versioning.Enabled != def.Versioning.Enabled {
		t.Errorf("versioning.enabled: config.yaml=%v, defaults=%v(显式配置会整体覆盖默认值,请同步)",
			cfg.Versioning.Enabled, def.Versioning.Enabled)
	}
	if cfg.Versioning.MaxPerNode != def.Versioning.MaxPerNode {
		t.Errorf("versioning.max_per_node: config.yaml=%d, defaults=%d",
			cfg.Versioning.MaxPerNode, def.Versioning.MaxPerNode)
	}
	gotExt := append([]string(nil), cfg.Versioning.WhitelistExt...)
	wantExt := append([]string(nil), def.Versioning.WhitelistExt...)
	sort.Strings(gotExt)
	sort.Strings(wantExt)
	if strings.Join(gotExt, ",") != strings.Join(wantExt, ",") {
		t.Errorf("versioning.whitelist_ext 漂移:\n config.yaml=%v\n defaults   =%v",
			cfg.Versioning.WhitelistExt, def.Versioning.WhitelistExt)
	}
	// 自研 office 格式必须留在白名单里:二进制容器最需要版本兜底。
	for _, ext := range []string{"swd", "sxl", "spt"} {
		if !slices.Contains(cfg.Versioning.WhitelistExt, ext) {
			t.Errorf("versioning.whitelist_ext 缺少 %q(自研 office 格式应可产生版本)", ext)
		}
	}

	// stats 组:默认"启用"是 R7 后的口径(管理后台统计看板依赖 scloud-stats
	// 写入 Redis)。config.yaml 里若仍写 enabled:false,全新部署的看板会是空的。
	if cfg.Stats.Enabled != def.Stats.Enabled {
		t.Errorf("stats.enabled: config.yaml=%v, defaults=%v(统计看板依赖该进程,请同步)",
			cfg.Stats.Enabled, def.Stats.Enabled)
	}
	// 趋势收集器间隔必须与默认值一致:该收集器是趋势图唯一的写入方(R8 P2-7),
	// 间隔字符串写错只会被静默降级成 1h(Register 兜底),不易察觉。
	if cfg.Stats.TrendInterval != def.Stats.TrendInterval {
		t.Errorf("stats.trend_interval: config.yaml=%q, defaults=%q",
			cfg.Stats.TrendInterval, def.Stats.TrendInterval)
	}
}
