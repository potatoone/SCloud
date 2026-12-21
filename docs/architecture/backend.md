# 后端结构

源码根：`backend/`。模块名 `scloud`，入口 `cmd/`，领域代码 `internal/`。

## 目录职责

| 路径 | 职责 |
|---|---|
| `cmd/scloud` | 主进程：装配全部依赖、注册路由、启动 asynq 与 HTTP；子命令 `migrate`、`create-admin` |
| `cmd/scloud-scanner|stats|indexer` | 三个可选独立进程（见 [operations/daemons.md](../operations/daemons.md)） |
| `internal/config` | Viper 加载（env > 文件 > 默认）、默认值、启动校验 `Validate` |
| `internal/database` | DB 连接 + `go:embed` 迁移执行器（双方言翻译、`VerifyMigrations`） |
| `internal/cache` | Redis 封装、key 常量（`keys.go`）、上传会话结构 |
| `internal/models` | GORM 模型（`sc_*` 表） |
| `internal/repository` | 数据访问层：接口 + GORM 实现；软删除/事务辅助（`doc.go` 有规范） |
| `internal/service` | 领域逻辑：认证/用户/文件/权限/分享/上传/下载/预览/回收站/搜索/设置/管理/组织同步/**团队空间**（`team_space_dir.go`） |
| `internal/storage` | 存储抽象 `Storage` 接口 + `Manager`（多后端路由/挂载点最长前缀）；驱动注册名 `local`、`s3`、`webdav`（WebDAV 中转实现在 `drivers/webdav_proxy` 包）自注册 |
| `internal/tasks` | asynq 封装（client/server/scheduler）；`tasks/tasks` 为任务实现（缩略图/转码/病毒扫描/清理/组织同步；邮件通知内嵌于病毒扫描任务，无独立通知任务） |
| `internal/scanner` | 扫描器管理器 + 6 个扫描器 + HTTP API |
| `internal/stats` | 收集器管理器 + **5** 个收集器（user/storage/system/filetype/**trend**）+ HTTP API |
| `internal/indexer` | 索引管理器 + Meilisearch 引擎 + 搜索/触发 HTTP API |
| `internal/webdav` | WebDAV 适配（fs 映射、认证、锁、handler、`ratelimit.go`、`middleware.go`） |
| `internal/http` | `server`（中间件链）/`router`（路由注册）/`middleware`/`handler`/`request`/`response` |
| `internal/monitor` | 守护进程健康探测（60s 周期，状态变化写日志，快照进 `/health`） |
| `internal/version` | 构建版本信息（ldflags 注入，用于启动日志；**没有**顶层 `scloud version` 子命令） |
| `internal/pkg/*` | 通用件（15 个包）：`crypto`(AES/hash)、`id`(snowflake)、`logger`(zap)、`mime`、`path`(规范化/拼接)、`pagination`、`archive`、`daemonauth`、**`apipath`(API 前缀唯一来源)**、`hotsetting`(热更设置读取契约)、`indexsignal`、`mailer`、`officedoc`、`thumbkey`、`username` |
| `api/openapi.yaml` | OpenAPI 3 规范（REST API 契约） |

## 主进程启动序列

`cmd/scloud/main.go`（按依赖顺序，任一关键步骤失败即 Fatal 退出）：

1. 解析子命令（`migrate` / `create-admin`），否则继续启动服务
2. 加载配置并校验：`config.Load` → `cfg.Validate()`（JWT/MasterKey/驱动/间隔格式等，见 [configuration.md](../getting-started/configuration.md)）
3. 初始化 logger（按 `log.level`/`log.format`）、Snowflake（`SCLOUD_NODE_ID`，默认 1）
4. 连接数据库并**自动执行迁移**；连接 Redis（**硬依赖，失败不降级**）
5. 初始化存储管理器并注册 `config.yaml` 中的后端（第一个为默认）
6. 构造仓储层 → 权限服务 → 适配器 → 业务服务 → asynq client → handlers
7. 引导初始管理员（`bootstrapAdminUser`：配置了 `SCLOUD_BOOTSTRAP_PASSWORD` 且用户不存在时创建；空库未配置时打印告警指引）
8. asynq server（worker）+ scheduler（周期任务）→ HTTP server + 路由注册（含 WebDAV 挂载）→ 启动监听 → 等待 SIGINT/SIGTERM 优雅关闭

### 子命令

| 命令 | 行为 |
|---|---|
| `scloud migrate up\|down <n>\|version` | 手动执行/回滚迁移、查看版本；`--config` 指定配置文件（可与位置参数任意顺序，如 `migrate down 1 --config x.yaml` 与 `migrate down --config x.yaml 1` 等价） |
| `scloud create-admin [--username] [--password] [--email]` | 创建管理员；密码来源 `--password` > `SCLOUD_BOOTSTRAP_PASSWORD` > 交互输入；**不调用 Validate、不连 Redis**，只需 DB 配置 |

## 分层约束

- `handler`：参数绑定/校验（`request` 包）、调用 service、把错误交给 `response.RespondError`；**禁止**把 `err.Error()` 直接进响应体（唯一收口见 [development/conventions.md](../development/conventions.md)）。
- `service`：业务规则与编排；通过仓储接口访问数据、通过 `storage.Manager` 访问内容；返回 `*response.ApiError` 表达业务失败。
- `repository`：主要数据访问层（接口定义与实现同包；软删/事务通过 context 传播，见 `repository/doc.go`）。**并非严格唯一 SQL 出口**：`cmd/scloud/main.go` 的内联适配器、部分 service（如 operation/recycle/search）与 scanner 仍直接使用 `*gorm.DB`。
- `storage`：只做对象读写，不理解业务；驱动通过 blank import 自注册（`internal/storage/local` 等）。

## 中间件与路由

全局链顺序（`internal/http/server.go` 的 `NewServer`，连续的 `engine.Use(...)`）：`SecurityHeaders → Recover → Logger → CORS → RateLimit(每 IP 200 r/s，突发 400) → MaxBody`。

限流是两层：全局 IP 层（`http.rate_rps`/`rate_burst`，默认 200/400）之上，`authed`/`admin` 组再叠一层**每用户**令牌桶（`http.user_rate_rps`/`user_rate_burst`，默认 100/200），位置必须在 `RequireAuth` 之后。

路由组（`internal/http/router/routes.go`）：`public` / `authed`(`RequireAuth`) / `admin`(`RequireAuth+RequireAdmin+RequireRealUser`，应用密码会话被拒)；`/preview` 单独挂 `MediaAuth`；`/dav` 由 WebDAV 自行认证。具体端点清单见 [api/README.md](../api/README.md) 与 `backend/api/openapi.yaml`。

## 适配器桥接层

主进程在 `cmd/scloud/main.go` 中以"消费方定义接口、cmd 内联实现"的方式完成依赖注入（`*Adapter` 一族），代表性适配器：

| 适配器 | 作用 |
|---|---|
| `settingRepoImpl` | 把 SettingRepository 的内联 GORM 实现桥接给 service（`StorageBackendRepository` 已整体移入 `internal/repository/storage_backend_repo.go`，无需桥接） |
| `permCheckerAdapter` / `nodePermCheckerAdapter` | 让 upload/download/operation 以 `userID` 调用 `PermissionService.Check(userCtx, path, perm)` |
| `fileNodeServiceAdapter` | 预览/缩略图/文本编辑的内容 IO、版本保存、CAS 更新与配额差值回滚 |
| `thumbnailDispatcherAdapter` / `webdavTaskDispatcherAdapter` | service → asynq 任务投递；WebDAV 上传投递缩略图/病毒扫描（ClamAV 未配置不入队），但不投递转码、不校验 `MAX_UPLOAD_SIZE`、覆盖写不保留版本 |
| `cleanup*RepoAdapter` | 清理任务的批量查询（用 `IN (SELECT … LIMIT)` 兼容 PG/SQLite，避免 `DELETE LIMIT` 方言差异） |
| `virusScanQuarantineAdapter` | 病毒命中 → 软删节点 + 安全日志 + 退配额（同一事务） |

## 配置分层

- **基础设施类**（DB/Redis/Storage/Log/TLS/Addr）：只在 `config.yaml`/环境变量，**变更需重启**。
- **业务类**：存 `sc_settings` KV，由 `SettingService` 热更（内存缓存 60s、ETag 供前端轮询）；独立进程用轻量 `repository.SettingsReader` 直读 KV。
- 热更键清单见 [configuration.md](../getting-started/configuration.md#热更设置sc_settings)。

## 任务与周期作业

- asynq 队列权重 `critical:default:low = 6:3:1`，并发默认 10，重试退避 `2^n` 秒封顶 10 分钟；worker 在主进程内（`cmd/scloud/main.go` 步骤 8）。
- 任务类型：`thumbnail:generate`、`transcode:media`、`virus:scan`、`cleanup:run`、`org:sync`。
- scheduler 注册：`cleanup:run` 每 6 小时（低优先级）；`org:sync` 按 `org_sync.interval` 推导 cron（非法值会启动失败）。
- 详细清单见 [operations/daemons.md](../operations/daemons.md#主进程内的周期任务)。
