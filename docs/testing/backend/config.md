# config — 配置加载

> 源文件：`internal/config/config.go`、`defaults.go`、`loader.go`  
> 优先级：**P1**

---

## config_test.go

| 用例编号 | 测试函数 | 描述 | 输入 | 预期输出 |
|---|---|---|---|---|
| CFG-001 | `TestDefault_HTTPAddr` | 默认 HTTP 地址 | Default() | Addr=":8080" |
| CFG-002 | `TestDefault_DB` | 默认数据库配置 | Default() | Driver="sqlite", DSN="sqlite://./db/scloud.db" |
| CFG-003 | `TestDefault_Redis` | 默认 Redis 配置 | Default() | Addr="127.0.0.1:6379" |
| CFG-004 | `TestDefault_Auth` | 默认认证配置 | Default() | AccessTTL=15m, RefreshTTL=168h |
| CFG-005 | `TestDefault_Upload` | 默认上传配置 | Default() | ChunkSize=5MB, SessionTTL=24h |
| CFG-006 | `TestMountPathForID_Personal` | 挂载路径推导 | id="personal" | "/home" |
| CFG-007 | `TestMountPathForID_Shared` | 挂载路径推导 | id="shared" | "/shared" |
| CFG-008 | `TestMountPathForID_Recycle` | 挂载路径推导 | id="recycle" | "/trash" |
| CFG-009 | `TestMountPathForID_Custom` | 自定义 ID | id="backup" | "/backup" |
| CFG-010 | `TestLoadFromYAML` | 从 YAML 文件加载 | 临时 YAML 文件 | 配置项正确映射 |
| CFG-011 | `TestLoadFromEnv` | 环境变量覆盖 | SCLOUD_HTTP_ADDR=":9090" | HTTP.Addr=":9090" |
| CFG-012 | `TestLoad_JWTSecretEnvOnly` | JWT 密钥只从环境变量注入 | 环境变量 + YAML 同名项 | 环境变量胜出，配置文件值被忽略 |
| CFG-013 | `TestLoad_JWTSecretFileOnlyRejected` | 仅配置文件提供密钥被拒 | YAML 含 jwt_secret | 注入值为空，Validate 报错 |
| CFG-014 | `TestValidate_RejectsShortJWTSecret` | JWT 密钥过短被拒 | JWTSecret="short" | 报错（要求 ≥ 32 字节） |
| CFG-015 | `TestRepoConfigYAML_NoDriftFromDefaults` | 仓库 config.yaml 与默认值不漂移 | 加载 config.yaml | versioning/stats 关键项与 Default() 一致 |
| CFG-016 | `TestValidate_RejectsEmptyStorage` | 空 storage 在启动期被拒（K17） | Storage=nil / 空切片 | 报错，不再等到首个上传才炸 |
| CFG-017 | `TestValidate_RejectsStorageEntryWithoutIDOrDriver` | storage 项缺 id/driver 被拒 | 缺字段的 BackendConfig | 报错；合法项不误报 |
| CFG-018 | `TestValidate_RejectsNonPositiveSessionTTL` | session_ttl 非正被拒 | SessionTTL=0 / 负值 | 报错 |
| CFG-019 | `TestDefault_Scanner` | 扫描器默认值 | Default() | scanner 相关默认值正确 |
| CFG-020 | `TestLoad_QuarantineRetentionDays` | 隔离期保留天数配置键映射 | `scanner.quarantine_retention_days` | 结构体字段正确加载 |

> 写 Validate 相关断言时请先调用 `validBase(t)`：Validate 是短路的，前置必填项
> （≥32 字节 JWTSecret、SCLOUD_STORAGE_MASTER_KEY、合法的 DB.Driver）不满足时会先
> 返回别的错误，容易把"规则生效了"误判成功。
