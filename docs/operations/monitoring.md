# 监控与排障

## 健康检查

### 主进程 `GET /health`（公开，无需认证）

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

- `status`：未启用的 daemon 不影响它；但**关键 daemon（`scanner` / `indexer` / `stats`）已启用却离线时，端点返回 HTTP 503 + `status="degraded"` + `unhealthy[]`**（`cmd/scloud/main.go` 的 `CriticalDaemons`）。所以探活不能只判 `status=="ok"`，还要接受"没启用任何 daemon"的情形。
- `daemons` 由主进程内置探测器维护：启动立即探测一次、之后每 60s 探测各 daemon 的 `/health`（3s 超时、携带 `X-Daemon-Token`），**状态变化才写日志**。
- 每个 daemon 自身也有 `GET /health`（`/health`，需 daemonauth）。

> 轮询建议：容器/K8s 探活用主进程 `/health`；需要对 daemon 告警时轮询 `daemons.*.online` 或采集日志关键字 `daemon 不可用`。

### 管理后台视图

`管理后台 → 运维 → 后台进程`：在线状态（含失败归因：无法连接 / 认证失败 401 / 仅同机 403 / 版本不一致 404）、各子任务上次运行/耗时/成败、手动触发。

## 日志

- 实现：zap；级别 `log.level` 或 `SCLOUD_LOG_LEVEL`（debug 时 gin 也切 DebugMode）。**注意**：`log.format` 只有三个 daemon 消费；主进程按 `log.level` 选模式（debug→console，其余→json），改 `log.format` 对主进程无效。
- 请求日志：method / path / status / 耗时 / IP，**不含 query 串**（`/preview?ticket=` 等不入日志）；5xx 记 Error，健康检查记 Debug。
- 关键日志点：
  - 启动/配置：`scloud-scanner starting`、配置热更读取、迁移执行
  - 守护进程状态：`daemon 在线` / `daemon 不可用`（含归因）/ `daemon 未配置`
  - 认证安全：登录失败（用户名/IP/原因）、失败锁定、refresh 重放吊销（token 只记指纹）、会话吊销
  - 任务：缩略图/转码/病毒扫描/清理失败（Error），病毒命中（隔离 + 通知）
  - 引导：空库未配置管理员时的指引告警
- 脱敏约定：token/会话 ID 只记 sha256 前 12 位指纹；SMTP/存储凭证/OAuth secret 一律只回 `hasXxx` 布尔（见 [conventions.md](../development/conventions.md)）。

## 最小监控方案（未接 Prometheus 时）

1. 拨测：每分钟 `GET /health`，检查 `status=="ok"`；启用 daemon 时校验 `daemons.*.online`。
2. 日志告警：对 `daemon 不可用`、`task.*failed`、`virus_scan:`（`threat detected` / `file quarantined`）做关键字告警（复用现有邮件通道或日志平台）。病毒隔离的审计记录落在 `sc_security_logs`，`action` 为 `virus_quarantine`，**不在应用日志里**——要按它告警需查表而非抓日志。
3. 磁盘：监控各存储后端目录（`data/`）与 Redis 内存。
4. 有 Prometheus/Grafana 时：值得补的是主进程 `/metrics`（daemon 可达性、任务队列深度、请求耗时分位）——当前未实现，属待办。

## 排障手册

| 症状 | 排查顺序 | 结论/处理 |
|---|---|---|
| 主进程启动即退出 | 日志最后一行 Fatal：`SCLOUD_AUTH_JWT_SECRET…` / `MASTER_KEY` / `redis` / `dsn` | 密钥未注入或过短（只认环境变量）；Redis 不可达；DSN 错误 |
| 守护进程启动即退出 | `database not ready` | 先启动主进程完成迁移 |
| 登录一直 401 | ①账号是否禁用 ②是否触发失败锁定（`scloud:ratelimit:login:*`）③多实例时钟 | 15 分钟后自动解锁；`ClearAuthFailures` 由成功登录触发 |
| 刷新返回 401 且 Web 正常、App 失败 | App 是否携带 `X-Refresh-Token`；响应体 refreshToken 是否被存 | 三通道提取顺序 cookie→头→体；见 [auth.md](../features/auth.md) |
| 上传报 `2002` | 用户 `quota_bytes/used_bytes`；秒传入账大小 | 配额不足；注意"进回收站不释放配额" |
| 上传报 hash 校验失败 | 客户端 sha256 计算方式（分片流式） | 服务端以合并结果重算为准 |
| 下载 403 但列表可见 | 该子树存在更深层 ACL 收窄（打包/复制逐节点校验） | 检查 `sc_acl_*` 中该路径祖先 |
| 分享打不开 | `3003` 过期 / `3004` 次数用尽 / "尝试次数过多" | 过期与次数在 `sc_shares`；密码 5 次/15 分钟锁定（token+IP） |
| WebDAV 401 | 应用密码是否被撤销/输错；是否连续失败锁定 | 用应用密码而非登录密码；撤销后重建 |
| `/admin/*` 显示"认证失败(HTTP 401)" | 主进程与 daemon 的 `SCLOUD_DAEMON_TOKEN` 不一致 | 两侧改为相同值 |
| 统计卡片恒"暂无数据" | stats 进程未启动，或该收集器本轮尚未成功（看 `scloud:stats:status`） | 先确认 `stats.enabled` 与进程日志 |
| 邮件收不到 | `notification.email_enabled`；SMTP 密码变量 `SCLOUD_NOTIFICATION_SMTP_PASSWORD` 或 `SCLOUD_SMTP_PASSWORD`（两者都绑定）；465 端口需 `smtp_ssl` | 测试邮件与病毒扫描通知均已统一走 `pkg/mailer`，`smtp_ssl` 两条路径都生效（K14 已修复） |
| 搜索无结果/越权怀疑 | 是否启用 indexer（`indexer.enabled` + `listen_addr` 已配置时主搜索代理到 indexer `/search`，连续失败熔断 60s 后回退 DB `ILIKE` 搜索） | 见 [search.md](../features/search.md#装配现状与已知缺口重要) |
| 磁盘持续增长 | S3/WebDAV 后端的派生对象（local 后端的 `.thumbnails/`、`.quarantine/`、`.transcoded/`、`.versions/` 已由 `blob_gc` 回收） | 手工清理前先核对引用（Blob GC 仅扫 local 后端） |

## 数据完整性巡检

- `consistency` 扫描器（连续 2 轮确认）发现"节点指向的 blob 缺失"时会清理并退配额——出现该日志说明存储层曾有对象丢失，应排查备份与磁盘。
- `blob_gc` 回收无引用对象；若误删怀疑成立，先检查是否绕过了标准删除路径（直接动 `data/` 目录）。
- 备份策略与恢复顺序见 [deployment.md](../getting-started/deployment.md#8-备份与恢复)。
