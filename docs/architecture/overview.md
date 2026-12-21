# 架构总览

## 组件与进程模型

```
客户端            浏览器(TS/Material Web)   安卓原生(Kotlin)   WebDAV 客户端
                       │  HTTPS /api/v1           │  HTTPS           │  Basic/Bearer /dav
                       ▼                          ▼                  ▼
┌──────────────────────────────────────────────────────────────────────────────┐
│ scloud（主进程，必需）                                                        │
│  REST API(Gin) + WebDAV + 静态/预览 + 媒体票据 + asynq worker/scheduler       │
│  internal/service（领域）→ internal/repository（SQL）→ 内部存储抽象层          │
└───────┬──────────────┬───────────────┬───────────────────────────────────────┘
        │              │               │
        ▼              ▼               ▼
  PostgreSQL/SQLite   Redis       Storage 后端(local / S3 / WebDAV 中转)
  （元数据/用户）     （会话/限流/   （blobs/<sha>，内容寻址）
                       权限缓存/任务）
        ▲
        │ HTTP（可选，默认关闭；主进程代理 + 共享 token）
┌───────┴───────────────────────────────────────────────────────────────────────┐
│ scloud-scanner（扫描清理）  scloud-stats（统计）  scloud-indexer（索引，需 Meilisearch）│
└───────────────────────────────────────────────────────────────────────────────┘
```

| 进程 | 职责 | 默认监听 | 启用开关（默认） |
|---|---|---|---|
| `scloud` | REST + WebDAV + 任务 worker/scheduler + 迁移 + 引导 | `:8080`（`http.addr`） | 必需 |
| `scloud-scanner` | 回收站/版本/孤儿分片/一致性/Blob GC/去重 6 个扫描器 | `127.0.0.1:8091`（`scanner.http_addr`） | `scanner.enabled=false` |
| `scloud-stats` | 用户/存储/系统/文件类型/趋势 **5** 个收集器（写 Redis 供后台展示） | `127.0.0.1:8092`（`stats.http_addr`） | `stats.enabled=true` |
| `scloud-indexer` | Meilisearch 增量同步 + 全量重建 + 搜索 HTTP API | `127.0.0.1:8090`（`indexer.listen_addr`） | `indexer.enabled=false` |
| `office`（Node） | 自研 office 文档（swd/sxl/spt）的 Yjs 协作中继：持有房间状态并广播增量，不解析文档格式 | `:8200`（`PORT`） | 可选：主后端 `office.base_url` 为空即视为未部署（默认空） |

三个 daemon 的细节见 [operations/daemons.md](../operations/daemons.md)。

`office` 不是 Go 进程：它位于 `office/`，用 tsx 运行（`npm start`），与主后端共享 `SCLOUD_OFFICE_SECRET`（HMAC 票据 + 内部端点 `X-Office-Secret`）。主后端负责签发协作会话票据（`POST /files/collab-session`）并提供房间快照（`GET|PUT /internal/office/snapshot`），前端由 yjs 套件凭票直连（`frontend/src/lib/office/`）。

## 请求生命周期

全局中间件链（顺序固定，见 `internal/http/server.go` 中装配全局链的 `NewServer`，即连续的 `engine.Use(...)`）：

```
SecurityHeaders → Recover → Logger → CORS(Origin 白名单) → RateLimit(每 IP 200 req/s, 突发 400) → MaxBody
```

限流有两层：IP 层是粗粒度兜底（NAT/反代出口共用 IP，`http.rate_rps`/`http.rate_burst` = 200/400），**每用户层**才是真正的公平性边界（`http.user_rate_rps`/`http.user_rate_burst` = 100/200），挂在 `authed` 与 `admin` 路由组、必须在 `RequireAuth` 之后（`internal/http/router/routes.go` 的 `deps.UserRateLimit`）。

随后按路由组叠加鉴权（`internal/http/router/routes.go`）：

| 路由组 | 鉴权 | 说明 |
|---|---|---|
| 公开 | 无 | 登录/注册/刷新、分享公开访问 `/s/:token/*`、Bing 壁纸、`/health`、`/settings/public` |
| `authed` | `RequireAuth`（JWT） | 文件/上传/下载/操作/分享管理/收藏/回收站/搜索/预览/个人信息等 |
| `admin` | `RequireAuth + RequireAdmin + RequireRealUser` | 用户/组/团队空间/存储/分享/回收站/统计/系统设置/安全日志/守护进程/组织同步/认证源/通知；应用密码会话一律 403 |
| `/preview` | `MediaAuth` | 优先 `Authorization`，否则校验 `?ticket=`（媒体票据，见 [download-preview](../features/download-preview.md)） |
| `/dav` | 由 WebDAV 自行认证 | Basic（应用密码）或 Bearer |

处理链：`handler → service → repository → DB`；涉及内容时经 `storage.Manager` 落到具体存储后端。错误统一由 `response.RespondError` 收口（内部错误只写日志，对外通用文案）。

## 模块边界与依赖方向

```
cmd/ (装配 + 适配器)
 ├─ http/{router,middleware,handler,request,response}
 ├─ service/            ← 领域逻辑（认证/文件/权限/分享/上传/下载/预览/任务编排）
 ├─ repository/         ← 主要数据访问层（少数 service/scanner/cmd 仍直连 *gorm.DB）
 ├─ storage/            ← 存储抽象（manager + local/s3/webdav 驱动，WebDAV 中转包名 webdav_proxy）
 ├─ tasks/              ← asynq 封装（client/server/scheduler + tasks/tasks 任务实现）
 ├─ scanner|stats|indexer  ← 独立进程管理器与各自 HTTP API
 ├─ webdav/             ← WebDAV 协议适配（复用 service/repository/storage）
 └─ pkg/ + cache/ + models/ + config/ + database/ + monitor/
```

主要依赖方向：`handler → service → repository → models`；`service → storage.接口`；`webdav → service/repository/storage`。**如实说明**：存在若干受控的反向依赖，读代码时不要惊讶——

- `service` 直接使用 `http/response` 的 `ApiError`（错误码是跨层契约）
- `service` / `scanner` 与 `cmd/scloud/main.go` 的内联适配器在部分读路径/事务中直接使用 `*gorm.DB`（并非全部经 `repository`）
- `service` 依赖 `tasks/tasks` 的任务负载类型（`org_sync_service.go`）

这些由 `cmd/scloud/main.go` 的**适配器桥接层**约束在编译期可见（`main.go` 内 `*Adapter` 一族）：service/storage/webdav 定义消费者侧接口，cmd 内联实现（`permCheckerAdapter`、`fileNodeServiceAdapter`、`thumbnailDispatcherAdapter`、`cleanup*RepoAdapter` 等），避免为 DI 改动范围外文件。

## 关键设计原则

1. **元数据与内容分离**：节点树/权限在数据库，内容在存储后端（`blobs/<sha[:2]>/<sha>`），PROPFIND/列表不遍历真实存储。
2. **内容寻址去重**：同一内容只存一份 blob，多节点共享 `storage_path`；删除由引用计数（存活节点 + 软删节点 + 版本 + 回收站）保护（[data-model](data-model.md#数据一致性机制)）。
3. **WebDAV 与 REST 共享领域服务**：权限统一走 `PermissionService`，配额/回收站/缩略图/病毒扫描对齐；差异为 WebDAV 不校验 `MAX_UPLOAD_SIZE`、不投递转码、覆盖写不保留版本（见 [features/webdav.md](../features/webdav.md)）。
4. **无状态主进程 + 外部会话**：会话在 Redis（refresh）+ DB（审计），多实例可共享 PG + Redis；主进程不持久化本地状态（除存储目录）。
5. **存储驱动可插拔**：`Storage` 接口（Get/RangeGet/Put/PutPart/CompleteMultipart/AbortMultipart/Delete/Stat/List/Copy/Move），按挂载点最长前缀路由。
6. **可选组件按项默认**：独立进程（scanner/indexer 默认关，stats 默认开；仓库内 `backend/config.yaml` 已将 scanner/indexer 显式设为 true，按该配置启动即开启）/病毒扫描/视频转码默认关闭，索引服务默认关；**版本控制默认开启**（白名单限定文本/代码/自研 office 格式），未启用时不影响主链路。

## 主要数据流

| 场景 | 路径 |
|---|---|
| 分片上传 | 前端分片 → `POST /upload/init|chunk|complete` → 临时对象 `.uploads/…` → 校验 sha256 → 移动到 `blobs/<sha>` → 建节点 + 配额入账 + 投递缩略图/病毒扫描任务 |
| 下载 | `GET /files/download` → 权限检查 → 存储流式输出（Range）或目录 zip 流式打包（逐节点权限） |
| 播放/预览 | `GET /files/media-ticket` 换票据 → `<audio>/<video>/<img>` 直接请求 `/preview?ticket=&path=`（Range 由浏览器发起） |
| 分享访问 | `GET /s/:token`（信息）→ `POST /s/:token/verify`（密码，换 httpOnly session cookie）→ `GET /s/:token/list|download`（子树校验 + 原子占用下载名额） |
| 异步任务 | service → `tasks.Client`（asynq/Redis）→ 主进程内 worker：缩略图/转码/病毒扫描/清理/组织同步（邮件通知内嵌于病毒扫描任务） |
| 周期维护 | asynq scheduler 的清理任务（无 Redis 互斥锁）与 scloud-scanner（回收站/版本/孤儿/一致性/GC/去重；扫描器内部才用 Redis 锁防并发）；手动触发清理经 `MaintenanceService` 加锁 |
