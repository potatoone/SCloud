# 部署检查清单

> 对应 `docs/operations/security.md` 的「部署加固 10 条」。
> 代码侧只能做「配置了才生效」的安全默认值；下列 5 项必须由部署者按实际拓扑填写。
> 未填时系统不会报错，但对应加固项处于**未启用**状态。

---

## 一、必须由部署者提供的 5 项

| # | 配置项 | 填写什么 | 不填的后果 |
|---|---|---|---|
| 1 | `http.public_url` | 对外访问的**完整 URL**，HTTPS 部署必须写 `https://<domain>` | HSTS 不下发；分享链接、WebDAV 地址可能指向错误 host |
| 2 | `SCLOUD_TRUSTED_PROXIES` | 可信反向代理的 IP/CIDR，逗号分隔（如 `10.0.0.0/8,172.16.0.0/12`） | 保持 `trust_proxy=false` 时无影响；一旦打开 `trust_proxy` 而此项为空，服务不会采信 `X-Forwarded-Proto`（这是刻意的防伪造设计） |
| 3 | `SCLOUD_REDIS_PASSWORD` | Redis 访问口令（与 `redis.conf` 的 `requirepass` 一致） | Redis 无鉴权，同网段可读写全部会话/缓存 |
| 4 | `SCLOUD_CSP_FRAME_ANCESTORS` | 可选，默认 `'self'`；需要被指定站点嵌套时填 `'self' https://portal.example.com` | 默认只允许同源嵌套（安全默认） |
| 5 | 备份位置 | PostgreSQL 逻辑备份 + 存储目录 + `SCLOUD_STORAGE_MASTER_KEY` 的存放位置与保留周期 | 丢失 MasterKey 等于存储后端凭证与部分加密数据不可恢复 |

> `http.trust_proxy` 只在第 2 项已填写时才建议打开。**先配网段，再开 trust_proxy**，顺序反了会让任何直连客户端都能伪造 `X-Forwarded-Proto`。

---

## 二、上线前必须通过（可勾选）

- [ ] **HTTPS 终结位置明确**：后端 `tls.cert_file/key_file`，或反代（nginx/Caddy/云 LB）。反代终止时，后端 `public_url` 仍写 `https://`。
- [ ] **HSTS 生效**：`curl -sI https://<domain>/health | grep -i strict-transport-security` 返回 `max-age=31536000`。
- [ ] **CSP 含 frame-ancestors**：`curl -sI https://<domain>/health | grep -i content-security-policy` 输出含 `frame-ancestors`。
- [ ] **Redis 有口令**：`redis-cli -h <host> -p 6379 -a <pass> ping` 返回 `PONG`；不带口令应被拒绝。
- [ ] **数据库不暴露公网**：`5432` 只监听内网/回环；`pg_hba.conf` 不放行 `0.0.0.0/0`。
- [ ] **密钥来自环境变量而非配置文件**：`SCLOUD_AUTH_JWT_SECRET`、`SCLOUD_STORAGE_MASTER_KEY`、`SCLOUD_OFFICE_SECRET`、`SCLOUD_REDIS_PASSWORD` 均由 secret 注入，`config.yaml` 中对应项留空。
- [ ] **可信代理网段已填**（若使用反代）：`SCLOUD_TRUSTED_PROXIES` 非空，且 `http.trust_proxy=true`。
- [ ] **限域/权限回归**：`node scripts/verify/verify-core.mjs` 全 PASS（或等价的生产烟测）。
- [ ] **备份已演练一次恢复**：从备份恢复到一个临时库/目录，确认能启动并读到文件。
- [ ] **监控可用**：`/health` 200；关键 daemon（`cmd/scloud/main.go` 硬编码 `CriticalDaemons = scanner / indexer / stats`）已启用却离线时返回 503 + `status=degraded`。

---

## 三、验证命令

```bash
# 1. 安全响应头（需要 HTTPS 访问）
curl -sI https://<domain>/health | grep -Ei 'strict-transport|content-security|x-content-type|x-frame|referrer'

# 2. Redis 鉴权
redis-cli -h <redis-host> -p 6379 -a "$SCLOUD_REDIS_PASSWORD" ping
redis-cli -h <redis-host> -p 6379 ping   # 期望 NOAUTH，而不是 PONG

# 3. 数据库连通与不暴露
psql "$SCLOUD_DB_DSN" -c 'select 1'
ss -lntp | grep 5432        # 期望只监听 127.0.0.1 / 内网地址

# 4. 核心权限回归（需已起栈与管理员账号）
SCLOUD_API_BASE=https://<domain> \
SCLOUD_E2E_ADMIN_USER=<admin> SCLOUD_E2E_ADMIN_PASS=<pass> \
node scripts/verify/verify-core.mjs

# 5. Redis 故障降级（可选，需 office 与 Redis）
node scripts/verify/verify-redis-outage.mjs   # 会短暂停/起本机 Redis，仅限测试环境
```

---

## 四、已知不在这份清单里的项

- **多实例 office**：jti 重放与房间分裂未验证；多实例部署前需额外评估。
- **S3 / WebDAV 代理存储 / ClamAV / Meilisearch / 3 个 daemon**：本机验证未覆盖在线链路。
- **移动端 cleartext**：release 清单是否含 `usesCleartextTraffic=true` 需单独核对。
- **备份 RPO/RTO**：取决于数据库大小与存储规模，需按实际容量定。
