# 配置参考

## 加载优先级

```
环境变量(SCLOUD_)  >  config.yaml  >  代码默认值(internal/config/defaults.go)
```

- 配置文件定位：`--config <path>`；否则依次搜索 `./config.yaml`、`./config/config.yaml`、`/etc/scloud/config.yaml`（找不到不报错，使用默认值 + 环境变量）。
- 环境变量规则：前缀 `SCLOUD_`，键中的 `.` 替换为 `_`（如 `db.max_open` → `SCLOUD_DB_MAX_OPEN`）；另有少量**显式绑定**的特例（见下）。
- 核心基础设施类配置（DB/Redis/Storage/Log/TLS/Addr）**变更需重启**；业务类配置存数据库 `sc_settings`，可热更（见文末）。

## config.yaml 分组

### http / webdav / tls

| 键 | 默认 | 说明 |
|---|---|---|
| `http.addr` | `:8080` | 监听地址 |
| `http.public_url` | `http://localhost:8080` | 对外 URL：分享链接拼接、CORS 推导、`Secure` cookie 判定（以 `https` 开头才加 Secure） |
| `http.trust_proxy` | `false` | 是否信任 `X-Forwarded-*`；为 true 时按 `SCLOUD_TRUSTED_PROXIES`（默认仅 `127.0.0.1`）判定客户端 IP |
| `http.max_request_body` | `10485760`（10MB） | 普通接口请求体上限（分片上传单片也受此约束） |
| `http.allowed_origins` | `[]` | CORS 白名单；为空时自动取 `public_url`（生产跨域部署建议用环境变量 `SCLOUD_ALLOWED_ORIGINS`，优先级更高） |
| `http.rate_rps` / `http.rate_burst` | `200` / `400` | **每 IP** 限流（令牌桶速率/突发）。IP 是共享维度：NAT/反代出口下数百用户共用一个 IP，该层只做粗粒度兜底（≤0 回落默认值） |
| `http.user_rate_rps` / `http.user_rate_burst` | `100` / `200` | **每用户**限流（认证后生效）。多用户共享出口 IP 时的公平性保障：单用户突发只影响自己。取 IP 层的一半——实测校准过：压到 50/100 时"批量上传 300 个文件"会被大量 429 打断（分片上传每文件 3 个请求、打包下载/同步客户端同样会在数秒内打出上百请求），属误伤核心场景。批量极重的部署可把 `user_rate_rps` 置 0 停用该层 |
| `webdav.prefix` | `/dav` | WebDAV 挂载前缀 |
| `webdav.enable_lock` | `true` | 是否启用 WebDAV 锁 |
| `webdav.lock_ttl` | `30m` | 锁上限 TTL |
| `tls.cert_file` / `tls.key_file` | 空 | 留空走 HTTP；配置后主进程以 HTTPS 启动 |

### db / redis

| 键 | 默认 | 说明 |
|---|---|---|
| `db.driver` | `sqlite` | `postgres` 或 `sqlite` |
| `db.dsn` | `sqlite://./db/scloud.db` | PG 示例：`postgres://user:pass@host:5432/scloud?sslmode=disable` |
| `db.max_open` / `db.max_idle` | `25` / `5` | 连接池 |
| `redis.addr` | `127.0.0.1:6379` | Redis 为**硬依赖**（会话/限流/锁/任务），不可用时主进程拒绝启动 |
| `redis.password` | 空 | 生产必须设置（见部署文档）；也可用 `SCLOUD_REDIS_PASSWORD` |
| `redis.db` | `0` | 库号 |
| `redis.dir` | `./db/redis`（代码默认值） | **当前无代码消费者**：Windows 一键启动的 Redis 目录由 `start.bat` 传给 `redis-server --dir` 决定（现为 `./local-dev/runtime/redis/data`，仓库 `config.yaml` 里写的也是这个值），改这个键不产生效果。整个中间件运行栈（PG / Redis / Meilisearch 的二进制与数据）都在 `local-dev/runtime/` 下 |

### auth

| 键 | 默认 | 说明 |
|---|---|---|
| `auth.jwt_secret` | — | **只从环境变量 `SCLOUD_AUTH_JWT_SECRET` 读取（≥32 字节）**，配置文件中的值会被忽略 |
| `auth.access_ttl` | `15m` | access token 有效期 |
| `auth.refresh_ttl` | `168h` | refresh token 有效期 |
| `auth.enable_register` | `false` | 是否允许公开注册 |
| `auth.default_user_quota` | 10 GiB | 自助注册用户默认配额（字节，0=不限） |
| `auth.unlock_on_correct_password` | `false` | 登录失败锁定期间是否允许"正确密码自解锁"。默认关闭：锁定窗口内一律 429（含账号主人），需管理员用 `POST /admin/users/:id/unlock` 人工解锁。开启后锁定期间仍会校验密码（每账号每 IP 每 10s 一次节流），密码正确即清计数放行 |
| `auth.login_ip_hourly_cap` | `0`（关闭） | 单 IP 每小时登录尝试上限（成功+失败都计入，**成功也不重置**）。登录成功对 per-IP 失败计数只衰减不清零，本计数器给"单 IP 总猜测量"设天花板。取值按「出口并发用户数 × 每人每小时登录次数 × 安全系数」估算；NAT/校园网出口下过小会误伤正常用户，故默认关闭（环境变量 `SCLOUD_AUTH_LOGIN_IP_HOURLY_CAP`） |
| `bootstrap.admin_username` | `admin` | 初始管理员用户名；密码**推荐**用 `SCLOUD_BOOTSTRAP_PASSWORD`（注：实际也可从配置文件读，见"已知注意点"） |

### storage

```yaml
storage:
  - id: personal        # 挂载点由 ID 推导：personal→/home、shared→/shared、recycle→/trash，其余 /<id>
    name: "用户空间"
    driver: local       # local | s3 | webdav
    config:
      path: "../local-dev/storage/personal"   # 相对 backend/ 工作目录
```

- `local`：`path`（兼容 `root`）。
- `s3`：`endpoint`/`bucket`/`region`/`accessKey`/`secretKey`/`usePathStyle`；`accessKey`/`secretKey` 为敏感字段（AES-GCM 加密存库，密钥来自 `SCLOUD_STORAGE_MASTER_KEY`）。
- `webdav`：`url`/`username`/`password`（仅 http/https；`password` 为敏感字段）。
- **第一个后端为默认后端**；至少配置一个，且每项都要有 `id` 与 `driver` —— 缺失会在 `Validate()` 阶段直接拒绝启动（此前是启动正常、直到首个上传才以无关的 500 暴露）。

### upload / preview / versioning

| 键 | 默认 | 说明 |
|---|---|---|
| `upload.max_file_size` | `0`（不限） | 单文件上限；也可以 `SCLOUD_UPLOAD_MAX_SIZE` |
| `upload.chunk_size` | `5m` | 分片大小（必须 > 0） |
| `upload.session_ttl` | `24h` | 上传会话与分片位图的存活时长（必须 > 0）。**不应小于 24h**：孤儿会话扫描器的 cutoff 硬编码为 24h 且它用 SCAN 遍历现存的 key，会话 key 先过期会导致被放弃的上传既不清理分片、也不返还 Init 预扣的配额 |
| `preview.max_text_size` | `5m` | 文本预览/编辑上限 |
| `preview.thumb_size` | `256` | 默认缩略图短边像素 |
| `preview.enable_vid_trans` | `false` | 视频转码任务开关 |
| `preview.clamav_addr` | 空 | 配置后上传完成投递病毒扫描（`host:port`） |
| `versioning.enabled` | `true` | 文本版本控制（默认开启：README 与 docs/features/files.md 均将其作为已交付能力描述；关闭后覆盖保存不再产生历史版本） |
| `versioning.whitelist_ext` | `md,txt,py,js,ts,go,json,yaml,xml,sql,sh,conf,swd,sxl,spt` | 触发版本保存的扩展名（含自研 office 文档，二进制容器最需要版本兜底） |
| `versioning.max_per_node` | `5` | 每节点保留版本数 |

> 版本**过期清理**不在主进程，`versioning.ttl_hours` 这个键已移除（原先也无消费者）；
> 实际由独立扫描器按 `scanner.version_ttl_hours` 执行（热更键 `SCANNER_VERSION_TTL_HOURS`）。

### oauth / org_sync / log / notification

| 分组 | 要点 |
|---|---|
| `oauth.providers[]` | `id`(github/google/oidc…)、`client_id`、`client_secret`、`redirect_uri`、`auth_url`/`token_url`/`user_info_url`、`scopes`、`map_field`、`enabled` |
| `org_sync` | `enabled`/`driver`(ldap\|scim\|api)/`interval`/`ldap.*`/`scim.*`/`api.*`/`default_dept_path`/`auto_create_user`/`default_role`/`default_quota` |
| `log.level` / `log.format` | 枚举 `debug\|info\|warn\|error` / `json\|console` |
| `notification` | `email_enabled`/`smtp_host`/`smtp_port`(587)/`smtp_from`/`smtp_user`/`smtp_password`/`smtp_tls`(STARTTLS)/`smtp_ssl`(465)/`sender_name` |

### scanner / stats / indexer（独立进程）

| 键 | 默认 | 说明 |
|---|---|---|
| `scanner.enabled` | `false` | 启用 scloud-scanner |
| `scanner.interval` | `6h` | 全部扫描器共用一个周期（启动即先跑一轮） |
| `scanner.http_addr` | `127.0.0.1:8091` | 状态/触发 API（默认仅回环，跨机部署需显式指定） |
| `scanner.recycle_expire_days` / `version_max_per_node` / `version_ttl_hours` / `batch_size` / `dry_run` | `30` / `5` / `0` / `500` / `false` | 扫描参数（扫描器串行批处理，无并发度配置；原先的 `scanner.concurrency` 无消费者已移除） |
| `scanner.quarantine_retention_days` | `30` | 病毒隔离副本（`.quarantine/<nodeID>` 与其 `.json` 记录）保留天数，到期由 BlobGC 清除。实现钳到 ≥24h，填 0 不会立刻删除；审计留痕在 `sc_security_logs`（`action=virus_quarantine`），不受此项影响 |
| `stats.enabled` | `true` | 启用 scloud-stats |
| `stats.http_addr` | `127.0.0.1:8092` | 同上（默认仅回环） |
| `stats.user_interval` / `storage_interval` / `system_interval` | `1h` | 各收集器独立周期 |
| `stats.file_type_interval` | `6h` | 文件类型分布 |
> `stats.snapshot_retention_days` **已移除**：所有 `scloud:stats:*` 键都带 TTL（2h/7h/8h/24h），
> 也没有落库的快照表，「快照保留 N 天」在实现里没有承载体，留着只会让人以为清理已生效（见 known-issues K28）。
| `indexer.enabled` | `false` | 启用 scloud-indexer（需 Meilisearch） |
| `indexer.driver` | `meilisearch` | 目前仅支持 meilisearch；其他值显式报错 |
| `indexer.dsn` | `http://localhost:7700` | Meilisearch 地址 |
| `indexer.index_name` | `scloud_nodes` | 索引名 |
| `indexer.listen_addr` | `127.0.0.1:8090` | 自身 HTTP API（供主进程代理，默认仅回环） |
| `indexer.sync_interval` | `30s` | 增量同步周期 |
| `indexer.full_reindex_on_start` | `false` | 启动时全量重建 |

## 环境变量

### 只从环境变量读取的密钥

| 变量 | 要求 | 说明 |
|---|---|---|
| `SCLOUD_AUTH_JWT_SECRET` | **必填，≥32 字节** | JWT 签名密钥；配置文件中同名项被忽略（`config.Load` 强制覆盖） |
| `SCLOUD_STORAGE_MASTER_KEY` | **必填**（代码仅校验非空，建议 ≥32 字节） | 存储凭证 AES-GCM 主密钥；**变更会导致已加密凭证无法解密** |
| `SCLOUD_OFFICE_SECRET` | 可选；**配置时须 ≥32 字节** | office 协作票据 HMAC 密钥（与 office 服务共享）；未配置表示协作功能关闭 |
| `SCLOUD_NODE_ID` | 默认 `1`，范围 `[0,1023]` | 多实例部署时每个实例必须唯一（Snowflake 节点号） |
| `SCLOUD_TRUSTED_PROXIES` | 逗号分隔 IP/CIDR | `trust_proxy=true` 时生效；不设则仅信 `127.0.0.1` |
| `SCLOUD_ALLOWED_ORIGINS` | 逗号分隔的 Origin 列表 | CORS 白名单，**优先级高于 `http.allowed_origins`**。代码默认 `http.allowed_origins` 为**空列表**，为空时 CORS 只回填 `public_url` 这一条；仓库示例 `config.yaml` 里那串本地端口不是默认值。反代/跨域部署必须显式设置，否则浏览器端跨域请求被拒 |
| `SCLOUD_DAEMON_TOKEN` | 可选（建议设置） | 主进程代理与守护进程之间的共享 token（两侧必须一致）；未配置时 daemon 仅放行本机来源 |
| `SCLOUD_DAEMON_HOST` | 可选 | 守护进程监听主机覆盖（默认回环，跨机部署时指定） |
| `SCLOUD_CSP_FRAME_ANCESTORS` | 可选（默认 `'self'`） | 覆盖后端 CSP 响应头中的 `frame-ancestors` 指令（如 `'self' https://portal.example.com`）；详见部署清单 |
| `SCLOUD_OFFICE_BASE_URL` | 可选 | 对应 `office.base_url`（office 协作服务地址；未配置时协作端点返回 503，由 `start.bat` 注入） |

### 显式绑定的特例（自动映射不适用）

`SCLOUD_TLS_CERT`/`SCLOUD_TLS_KEY`、`SCLOUD_UPLOAD_MAX_SIZE`、`SCLOUD_PREVIEW_MAX_TEXT`、`SCLOUD_ORG_SYNC_DEFAULT_DEPT`/`SCLOUD_ORG_SYNC_AUTO_CREATE`、`SCLOUD_LDAP_*`、`SCLOUD_SCIM_ENDPOINT`/`SCLOUD_SCIM_TOKEN`、`SCLOUD_SCANNER_{RECYCLE_DAYS,VERSION_MAX,VERSION_TTL,BATCH}`、`SCLOUD_SCANNER_QUARANTINE_DAYS`、`SCLOUD_STATS_{FILETYPE_INTERVAL,BATCH}`、`SCLOUD_INDEXER_{NAME,LISTEN,BATCH,FULL_ON_START}`、`SCLOUD_BOOTSTRAP_{USERNAME,PASSWORD,EMAIL}`。

> 其余变量按自动规则（`a.b_c` → `SCLOUD_A_B_C`）。SMTP 密码是特例：`notification.smtp_password` 同时绑定了 `SCLOUD_NOTIFICATION_SMTP_PASSWORD` 与 `SCLOUD_SMTP_PASSWORD`，**两个名字都生效**（早期只认前者，已修复）。

## 启动校验（Validate）

主进程与三个独立进程启动时都会校验，任一不满足即退出：

- `SCLOUD_AUTH_JWT_SECRET` 非空且 ≥32 字节
- `SCLOUD_STORAGE_MASTER_KEY` 非空
- `SCLOUD_OFFICE_SECRET` 非空时 ≥32 字节（未配置表示 office 协作关闭）
- `db.driver ∈ {postgres, sqlite}`
- `storage` 段**至少配置一个后端**，且每项都要有 `id` 与 `driver`（缺失会以 `config: storage 未配置任何存储后端` 直接退出 —— 即"没有配置文件也能裸跑"是不成立的）
- `upload.chunk_size > 0`、`upload.session_ttl > 0`
- `log.level ∈ {debug, info, warn, error}`
- 各 interval 字段可被 `time.ParseDuration` 解析（`org_sync/scanner/stats.*/indexer.sync_interval`）
- `http.public_url` 非空时必须是带 host 的绝对 URL

## 热更设置（sc_settings）

业务配置可在管理后台修改、无需重启；`GET /api/v1/settings/public` 暴露白名单子集，管理端接口支持 ETag 轮询。常见键：

| 键 | 作用 |
|---|---|
| `USER_REGISTRATION` | 注册开关。管理后台修改后写入 `sc_settings`，**优先级高于 `config.yaml` 的 `auth.enable_register`**（后端门禁与前端默认值都读 KV；见 K8） |
| `CREATE_PERSONAL_SPACE` | 建号时是否创建 `/home/<username>`（默认通过 schema 控制） |
| `VERSIONING_ENABLED` / `PREVIEW_MAX_TEXT` | 对应功能的运行期参数（主进程热更生效） |
| `WEBDAV_LOCK_TTL` | WebDAV 锁超时秒。**需重启生效**：运行时以 `config.yaml` 的 `webdav.lock_ttl` 为准，该键仅作管理端记录 |
| `RECYCLE_EXPIRE_DAYS` | 回收站保留天数（默认 30）：入回收站时按它计算记录的 `expire_at`。与扫描器的 `SCANNER_RECYCLE_EXPIRE_DAYS` 职责不同 |
| `SCANNER_INTERVAL` / `SCANNER_*` | 扫描器周期与保留策略（独立进程经 `SettingsReader` 直读；键名一律带 `SCANNER_` 前缀） |
| `MAX_UPLOAD_SIZE` | 单文件上传上限（字节，默认 1 GiB，0 = 不限），优先于 config 的 `upload.max_file_size` |
| `STATS_*_INTERVAL` | 统计收集周期 |
| `INDEXER_SYNC_INTERVAL` / `INDEXER_BATCH_SIZE` | 索引同步参数 |
| `SECURITY_LOG_RETENTION_DAYS` / `SHARE_VISIT_RETENTION_DAYS` | 安全日志/分享访问记录保留天数（默认 90） |
| `LOCKSCREEN_PIN` | 锁屏 PIN 的 bcrypt 哈希（系统级，见 [auth](../features/auth.md#锁屏-pin)） |

完整 schema 以 `internal/service/setting_service.go` 的 `initSchema()` 为准（`GET /api/v1/admin/system/settings` 返回全部键值）。

## 示例：生产最小配置

```yaml
http:
  public_url: "https://cloud.example.com"
  trust_proxy: true
db:
  driver: "postgres"
  dsn: "postgres://scloud:***@127.0.0.1:5432/scloud?sslmode=disable"
redis:
  addr: "127.0.0.1:6379"
  password: "***"
auth:
  enable_register: false
storage:
  - id: personal
    driver: local
    config: { path: "/data/scloud/personal" }
  - id: shared
    driver: local
    config: { path: "/data/scloud/shared" }
  - id: recycle
    driver: local
    config: { path: "/data/scloud/recycle" }
```

配套环境变量：`SCLOUD_AUTH_JWT_SECRET`、`SCLOUD_STORAGE_MASTER_KEY`（必须），`SCLOUD_TRUSTED_PROXIES`（反代时）。

## 已知注意点

- **SMTP 密码变量名**：`SCLOUD_NOTIFICATION_SMTP_PASSWORD` 与 `SCLOUD_SMTP_PASSWORD` 均已显式绑定，两个名字都能生效（此前只认前者，已修复）。
- `bootstrap.admin_password` 注释称"只从环境变量读"，实际配置文件中的值也会生效——请勿把管理员密码写入 config.yaml。
- LDAP `bind_password`、SCIM `bearer_token` 未被强制为环境变量（与 JWT/MasterKey 策略不同）。
- 守护进程监听地址默认为 `127.0.0.1:80xx`（仅回环）；跨机部署需显式配置监听地址并设置 `SCLOUD_DAEMON_TOKEN`。
