# 守护进程（scanner / stats / indexer）

三个**可选**独立进程。**代码默认值**：`scanner.enabled=false`、`indexer.enabled=false`、`stats.enabled=**true**`（三者不一致是刻意的：统计只读、开销小，默认开）。注意仓库自带的 `config.yaml` 把三项都写成了 `true`，实际以该文件为准。启动顺序要求：**先启动主进程完成数据库迁移**（各进程启动时执行 `VerifyMigrations`，未迁移即退出）。

| 进程 | 职责 | 默认监听 | 周期 |
|---|---|---|---|
| `scloud-scanner` | 数据维护：回收站到期、版本清理、孤儿分片、一致性、Blob GC、去重 | `127.0.0.1:8091`（`scanner.http_addr`，默认回环） | 全局 `scanner.interval`（默认 6h），启动即先跑一轮 |
| `scloud-stats` | 统计收集，结果写 Redis 供管理后台展示 | `127.0.0.1:8092`（`stats.http_addr`，默认回环） | 各收集器独立间隔（user/storage/system 1h、filetype 6h） |
| `scloud-indexer` | Meilisearch 索引同步与检索（需外部 Meilisearch） | `127.0.0.1:8090`（`indexer.listen_addr`，默认回环） | `indexer.sync_interval`（默认 30s） |

> 索引同步语义：增量分**两条流**拉取 —— 存活流按 `updated_at > cursor`（新增/更新 upsert），删除流按 `deleted_at > cursor`（含软删行，批量从索引移除，避免"已删除文件仍能被搜到"）。两条流各自用**键集游标**（`(时间列, id)`）分页：软删除不写 `updated_at`，合并成一条 OR 再按 `updated_at` 排序会让新删除的行按其旧时间排到已读位置而**永久漏读**；键集分页同时保证同步期间的并发修改不会让任何行被跳过（OFFSET 分页会被"挤位"漏行）。每轮增量前还会消费主进程广播的**脏子树队列**（`pkg/indexsignal`：ACL 变更 / 目录重命名不体现在 updated_at 上，按路径重拉子树重建文档，顺带补全 `groupIds/userIds/OwnerName`；团队空间的成员授权变更同样走该队列）。启动时自动向 Meilisearch 声明 filterable attributes（`ownerId/groupIds/userIds/type/ext/size/updatedAt`）—— 不声明的话所有过滤在运行期被 Meili 拒绝。游标在整轮成功后推进为**本轮开始时间**（RFC3339Nano），失败则保留旧游标重放；增量与全量重建（`POST /trigger`）在进程内互斥，避免重建的 ClearAll 与增量 upsert 交错把旧页数据写回已清空的索引。

## 扫描器（scanner，6 个）

| 名称 | 职责 |
|---|---|
| `recycle` | 回收站到期清理：先清版本记录与 `.versions/` 对象（节点删除会级联删版本记录）→ 单事务内「删回收记录 + **物理删除**节点 + 退配额」并判定待删 blob → 提交后按引用计数删 blob；任一步失败保留条目、下一轮重试 |
| `version` | 版本清理：TTL 过期 + 每节点保留数裁剪；**只删版本记录**，对象残留交 Blob GC（当前仅 local 后端回收 `.versions/` 无引用对象） |
| `orphan` | 超 24h 未完成的分片上传会话：AbortMultipart + 清 Redis + 退配额（`Del` 计数防双退） |
| `consistency` | 节点指向的 blob 缺失：**连续 2 轮确认**后才清理（版本/收藏/分享/节点 + 退配额），防存储抖动误删 |
| `blob_gc` | 扫 `blobs/`、`.versions/`、`.transcoded/`、`.thumbnails/`、`.quarantine/`（超保留期副本，`SCANNER_QUARANTINE_RETENTION_DAYS` 默认 30 天）回收无引用对象；blob/版本/转码按引用计数与节点存活判定，缩略图按内容 hash（`pkg/thumbkey`）判定孤儿；跳过 `blobs/tmp/` 与 24h 内新写入；**仅遍历 local 驱动后端** |
| `dedup` | 把非 `blobs/` 前缀的历史文件重算 sha 并搬入 `blobs/<sha[:2]>/<sha>`：目标 blob 已存在时**先改 DB 指向、再按引用计数删旧对象**（引用未清零则保留），移动分支失败回退原路径；支持 dryRun |

并发防重：每个扫描器运行前 `SETNX scloud:scanner:<name>`（TTL = interval + 1min）。热更键（均带 `SCANNER_` 前缀，经 `SettingsReader` 直读 KV）：`SCANNER_INTERVAL`、`SCANNER_RECYCLE_EXPIRE_DAYS`、`SCANNER_VERSION_MAX_PER_NODE`、`SCANNER_VERSION_TTL_HOURS`、`SCANNER_BATCH_SIZE`、`SCANNER_DRY_RUN`、`SCANNER_QUARANTINE_RETENTION_DAYS`。

> 注意区分：主进程侧的 `RECYCLE_EXPIRE_DAYS` 是「入回收站时计算 `expire_at` 的保留天数」，**实际到期清理只按 `expire_at` 判定**；扫描器读的 `SCANNER_RECYCLE_EXPIRE_DAYS` 仅用于日志展示，不决定清理范围。改保留期请改前者。
>
> 另：`office/` 协作服务（Node，:8200）是独立可选进程，不属于本页三个受监控 daemon（`start.bat` 会拉起启动），详见 [features/office-suite.md](../features/office-suite.md)。

## 收集器（stats，5 个）与写入键

| 收集器 | 写入键 | TTL |
|---|---|---|
| `user` | `scloud:stats:users`（排行 Top N）+ `scloud:stats:user:<userID>`（逐用户，MSet 分批） | 2h |
| `storage` | `scloud:stats:storage`（逐后端用量） | 2h |
| `system` | `scloud:stats:system` | 2h |
| `filetype` | `scloud:stats:filetypes`（7 桶） | 7h |
| `trend` | `scloud:stats:trend:<type>:<days>`（短窗口 2h、30 天窗口 8h） | 2h/8h |

> 另有 `scloud:stats:status`（收集器运行状态）由管理器在每轮结束后写入，TTL 24h。此前「键名错配导致卡片空白」的问题已修复：上表每个键都有写入方。

## HTTP API（各进程自带，统一经 daemonauth 鉴权）

| 端点 | scanner / stats | indexer |
|---|---|---|
| `GET /health` | ✅ | ✅ |
| `GET /status` | ✅（各扫描器/收集器的 lastRun/耗时/成败/运行中） | — |
| `POST /trigger`、`POST /trigger/{name}` | ✅（白名单校验） | ✅ `/trigger`（异步全量重建，1h 超时，重复触发 409） |
| `GET /config`、`POST /config` | ✅（读取/热更间隔等） | — |
| `POST /search` | — | ✅（Meilisearch 检索；`pageSize` 默认 20 / 上限 200；未配置 daemon token 时拒绝 `ownerId<=0` 的全库检索） |

### 鉴权

- `SCLOUD_DAEMON_TOKEN` 非空：所有请求必须携带 `X-Daemon-Token`（恒定时间比较），否则 401。
- 未配置 token：仅允许 loopback 访问，跨机 403。
- 监听地址默认 `127.0.0.1:80xx`（仅回环）；跨机部署需显式配置监听地址（`scanner.http_addr` / `stats.http_addr` / `indexer.listen_addr` 或 `SCLOUD_DAEMON_HOST`）。

## 主进程集成

1. **代理**（`internal/http/handler/daemon_handler.go`）：`/admin/{scanner,stats-daemon,indexer}/status|trigger|config` 与 `/admin/indexer/{reindex,search}` 转发到对应 daemon，并转发 `X-Daemon-Token`。
   - 上游非 2xx → 502 + 归因（401 认证失败 / 403 仅同机 / 404 版本不一致）；状态查询保持 `code=0` + `online:false`（页面可渲染"离线+原因"），触发类返回非 0 业务码（前端提示失败）。
   - 未配置地址 → 状态查询返回 `enabled:false`；触发返回 503。
2. **健康探测**（`internal/monitor`）：主进程启动即探测一次、之后每 60s 探测各 daemon 的 `/health`，**状态变化才写日志**（`daemon 在线` / `daemon 不可用`(含归因) / `daemon 未配置`）。
3. **`GET /health`**：附加 `daemons` 字段。**关键 daemon（`scanner` / `indexer` / `stats`）已启用却离线时，整体返回 HTTP 503 + `status="degraded"` + `unhealthy[]`**（`cmd/scloud/main.go` 的 `CriticalDaemons`）；未启用的 daemon 不计入，因此健康页看到的 `ok` 才真的代表"该启用的都在线"：

```json
{
  "status": "ok",
  "daemons": {
    "scanner": { "enabled": true, "online": true, "lastSeenAt": "2026-09-14T22:30:00+08:00" },
    "stats":   { "enabled": true, "online": false, "error": "无法连接(daemon 未启动或地址不可达)" },
    "indexer": { "enabled": false }
  }
}
```

## 主进程内的周期任务（asynq，不依赖守护进程）

| 任务 | 计划 | 内容 |
|---|---|---|
| `cleanup:run` | cron `0 */6 * * *`（low 队列） | 过期分享、>24h 孤儿上传会话、过期会话、安全日志（90 天）、分享访问记录（90 天） |
| `org:sync` | 按 `org_sync.interval` 推导 | LDAP/SCIM/API 用户与组同步 |

队列权重 `critical:default:low = 6:3:1`，并发 10，重试退避 `2^n` 秒封顶 10 分钟；worker 在主进程内。

## 部署与排障

- 部署形态见 [deployment.md](../getting-started/deployment.md)（systemd 单元示例）。
- 常见故障：daemon 离线（看 `/health` 归因与 HTTP 503：未启动 / token 不一致 / 版本不一致导致 404）、"必须先启动主进程"（迁移未完成）——完整排查路径见 [monitoring.md](monitoring.md)。
