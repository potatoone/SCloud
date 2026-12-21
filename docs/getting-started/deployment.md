# 生产部署

本文覆盖：构建 → 必需密钥与管理员 → 单机 systemd → Docker → 反向代理 → 守护进程 → 升级 → 备份恢复 → 上线检查清单。

## 1. 构建产物

```bash
# 后端（4 个二进制；版本信息经 ldflags 注入）
cd backend
go build -o bin/scloud              ./cmd/scloud
go build -o bin/scloud-scanner      ./cmd/scloud-scanner
go build -o bin/scloud-stats        ./cmd/scloud-stats
go build -o bin/scloud-indexer      ./cmd/scloud-indexer

# 前端（静态产物 dist/）
cd frontend && pnpm install && pnpm build
```

部署目录建议：

```
/opt/scloud/
├── bin/            # 4 个二进制
├── config.yaml
├── .env            # 密钥（chmod 600，不要提交）
├── web/            # 前端 dist/
└── data/           # 存储后端目录（personal/shared/recycle）
```

## 2. 必需密钥与初始管理员

```bash
# 密钥（缺失或过短会启动失败）
SCLOUD_AUTH_JWT_SECRET=<≥32 字节随机>       # 轮换会使全部已签发 token 失效
SCLOUD_STORAGE_MASTER_KEY=<≥32 字节随机>    # 变更会导致已加密的存储凭证无法解密

# 初始管理员二选一
scloud create-admin --username admin        # 命令行（推荐，密码交互输入）
SCLOUD_BOOTSTRAP_PASSWORD=<强密码>           # 首次启动自动创建（用户名取 SCLOUD_BOOTSTRAP_USERNAME，默认 admin）
```

> 注册默认关闭；注册用户不产生管理员。空库且未配置引导密码时，启动日志会打印创建指引。

## 3. systemd（单机）

```ini
# /etc/systemd/system/scloud.service
[Unit]
Description=SCloud
After=network.target postgresql.service redis.service

[Service]
Type=simple
User=scloud
WorkingDirectory=/opt/scloud
EnvironmentFile=/opt/scloud/.env
ExecStart=/opt/scloud/bin/scloud --config /opt/scloud/config.yaml
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

三个独立进程各一份 unit（按需启用，`config.yaml` 中对应 `*.enabled: true`）：

```ini
# scloud-scanner / scloud-stats / scloud-indexer 结构相同
[Service]
WorkingDirectory=/opt/scloud
EnvironmentFile=/opt/scloud/.env
ExecStart=/opt/scloud/bin/scloud-scanner --config /opt/scloud/config.yaml
Restart=on-failure
```

注意：独立进程启动时校验数据库已迁移（`VerifyMigrations`），因此**先启动主进程**；`SCLOUD_DAEMON_TOKEN` 若设置，主进程与全部守护进程必须一致。

## 4. Docker

> **仓库当前不提供 Dockerfile / docker-compose**（全仓无相关文件），因此没有官方镜像可直接 `docker run`。要用容器部署需自行编写镜像：多阶段构建（Go 编译 4 个二进制 → 前端 `pnpm build` → 运行时镜像包含 `bin/`、`web/`、`config.yaml`、`.env`），并注意 office 协作服务是独立 Node 进程，需单独一个镜像/容器。

自建镜像后的运行方式参考：

```bash
docker run -d --name scloud \
  -p 127.0.0.1:8080:8080 \
  -v /data/scloud:/data/scloud \
  -v /opt/scloud/config.yaml:/opt/scloud/config.yaml:ro \
  -v /opt/scloud/.env:/opt/scloud/.env:ro \
  <你的镜像名>
```

- 接口建议只映射到 `127.0.0.1`，由宿主机反代终结 TLS。
- 存储目录必须挂载持久卷（`data/` 内为 blob 与派生对象）；SQLite 方案还需挂载 `db/`。
- 容器内 `trust_proxy` 需要开启并由 `SCLOUD_TRUSTED_PROXIES` 指定反代网段，否则客户端 IP/限流会失真。

## 5. 反向代理

### Nginx（示例）

```nginx
server {
    listen 443 ssl http2;
    server_name cloud.example.com;
    ssl_certificate     /etc/ssl/cloud.example.com.crt;
    ssl_certificate_key /etc/ssl/cloud.example.com.key;

    client_max_body_size 512m;          # 分片上传单片上限受 http.max_request_body 约束，二者需匹配

    location / {
        root /opt/scloud/web;
        try_files $uri /index.html;      # SPA 兜底
    }
    location /api/ {
        proxy_pass http://127.0.0.1:8080;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_request_buffering off;     # 大文件流式
    }
    location /dav/ {
        proxy_pass http://127.0.0.1:8080;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 3600s;        # 大文件 WebDAV 传输
    }
}
```

对应的后端配置：

```yaml
http:
  public_url: "https://cloud.example.com"   # 必填且为绝对 URL：分享链接 / Secure cookie / CORS 推导
  trust_proxy: true
```

环境变量 `SCLOUD_TRUSTED_PROXIES` 填反代来源（如 `172.17.0.0/16` 或具体 IP）。**不设置时只信 `127.0.0.1`**——跨机反代下会导致所有请求被视为同一 IP（限流合并、失败锁定互相影响）。

**CORS 白名单**：反代/跨域部署（前端与 API 不同源，或 Capacitor 打包的安卓端）必须显式设置 `SCLOUD_ALLOWED_ORIGINS`（逗号分隔的 Origin 列表，如 `https://cloud.example.com,https://localhost`）。该环境变量**优先于** `http.allowed_origins`；代码默认 `http.allowed_origins` 为**空列表**（为空时 CORS 只回填 `public_url` 这一条；仓库示例 `config.yaml` 里的本地 Vite 端口不是默认值），两者都不含实际来源时浏览器端请求会被 CORS 拒绝，不要依赖它上生产。

**office 协作服务**（自研文档实时协作，`office/` 目录，Node + tsx）需单独部署并与主进程共享 `SCLOUD_OFFICE_SECRET`（≥32B）：主进程 `office.base_url` 指向它（如 `http://127.0.0.1:8200`），未配置时协作会话端点返回 503、其余功能不受影响。反代需为 `/collab` 的 WebSocket 升级放行（`proxy_set_header Upgrade $http_upgrade; proxy_set_header Connection "upgrade";`）。注意：**管理后台的"存储后端"CRUD 写的是 `sc_storage_backends` 表，而运行时后端清单来自 `config.yaml` 的 `storage` 段**——新增运行时后端需改配置并重启主进程（**待确认**：管理端新增/修改的 `sc_storage_backends` 记录当前是否会被主流程读取；按现有代码扫描，主流程只读 `config.yaml`）。

## 6. 守护进程（可选）

| 进程 | 启用条件 | 作用 |
|---|---|---|
| `scloud-scanner` | `scanner.enabled: true` | 回收站/版本/孤儿分片/一致性/Blob GC/去重 |
| `scloud-stats` | `stats.enabled: true` | 写 Redis 统计键，供管理后台看板 |
| `scloud-indexer` | `indexer.enabled: true` + Meilisearch | 全文索引同步与检索 |

部署与观测见 [operations/daemons.md](../operations/daemons.md)：主进程启动即探测、每 60s 一次，`GET /health` 的 `daemons` 字段给出在线/离线与原因。

## 7. 升级与回滚

```bash
# 1. 备份（见下节）
# 2. 替换二进制与前端产物
# 3. 执行迁移（主进程启动时也会自动执行）
/opt/scloud/bin/scloud migrate up --config /opt/scloud/config.yaml
# 4. 重启主进程；再重启守护进程
systemctl restart scloud scloud-scanner scloud-stats scloud-indexer

# 回滚迁移（谨慎：仅回滚最近 n 个版本）
scloud migrate down 1 --config /opt/scloud/config.yaml
scloud migrate version --config /opt/scloud/config.yaml
```

> `--config` 的**位置不限**（可写在步数前后，`migrate down --config X 1` 同样有效）。旧版本用标准 flag 解析，会把 `down 1` 后面的 `--config` 静默丢弃、回落到默认 `sqlite://./db/scloud.db`——若你运行的是旧二进制，请务必把 `--config` 放在步数之前，并先用 `migrate version` 确认连的是生产库。

多实例部署：每个实例必须配置唯一的 `SCLOUD_NODE_ID`（0–1023）；共享同一 PG + Redis；迁移只需执行一次。

## 8. 备份与恢复

| 数据 | 位置 | 备份方式 |
|---|---|---|
| 元数据（PostgreSQL） | `pg_dump -Fc scloud > scloud-$(date +%F).dump` | 建议每日 + 迁移前 |
| 元数据（SQLite） | `db/scloud.db`（含 `-wal`/`-shm`） | 停写后复制或用 SQLite 备份接口 |
| 文件内容 | 各存储后端目录（如 `data/`）或 S3 bucket | 增量同步/对象存储版本化 |
| 密钥 | `SCLOUD_AUTH_JWT_SECRET`、`SCLOUD_STORAGE_MASTER_KEY`、`.env` | 独立于数据库保管（**丢失 MasterKey = 存储凭证不可解**） |
| Redis | 会话/限流/任务（可重建） | 可不备份；RDB 仅作加速 |

恢复顺序：数据库 → 存储目录 → `.env` → 启动主进程 → 验证 `/health` 与登录。

## 9. 上线检查清单

- [ ] HTTPS 已启用（`public_url` 为 https，反代终结 TLS 或配置 `tls.cert_file`）
- [ ] `SCLOUD_AUTH_JWT_SECRET`（≥32B）与 `SCLOUD_STORAGE_MASTER_KEY` 已设置且未写入配置文件/仓库
- [ ] Redis 已设密码且不对外暴露；`redis.addr` 指向内网
- [ ] `auth.enable_register` 按需（默认关闭）；初始管理员已创建
- [ ] 反代场景已设 `trust_proxy` + `SCLOUD_TRUSTED_PROXIES`
- [ ] 跨域/打包端场景已设 `SCLOUD_ALLOWED_ORIGINS`（含全部实际 Origin）
- [ ] 存储目录已挂载持久卷并纳入备份；确认至少配置一个 storage 后端（`config.yaml` 的 `storage` 段是运行时的唯一来源）
- [ ] 启用协作时：`SCLOUD_OFFICE_SECRET` 两侧一致、`office.base_url` 已配置、反代放行 WebSocket 升级
- [ ] 启用守护进程时：`SCLOUD_DAEMON_TOKEN` 两侧一致；`/health` 的 `daemons` 全绿（关键 daemon 离线时该端点返回 **503 + `status=degraded`**，探活要把它算作失败）
- [ ] 备份与恢复演练过至少一次（含 MasterKey）
