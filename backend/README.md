# SCloud 后端

Go 后端：单主进程（REST + WebDAV + asynq worker）+ 三个可选独立进程（扫描/统计/索引）。

## 快速开始

```bash
# 必需环境变量（也可写进 local-dev/secrets/backend.env，由 start.bat 加载）
export SCLOUD_AUTH_JWT_SECRET="<≥32 字节随机>"      # JWT 签名密钥（只从环境变量读；校验 ≥32 字节）
export SCLOUD_STORAGE_MASTER_KEY="<≥32 字节随机>"   # 存储凭证加密主密钥（只从环境变量读；代码仅校验非空，强烈建议 ≥32 字节）

go run ./cmd/scloud                 # 读 ./config.yaml（仓库自带这份已配成 PostgreSQL）
go run ./cmd/scloud create-admin    # 创建初始管理员（注册默认关闭）

go test ./...                       # 全量测试（见 docs/testing/README.md）
```

> **代码默认值**是 SQLite（`sqlite://./db/scloud.db`），但 Viper 会自动读到仓库里的 `backend/config.yaml`，而它写的是 `driver: postgres`；只想用 SQLite 请改该文件或用 `--config` 指向自己的配置。`storage` 段至少要有 1 个后端，否则 `Validate` 直接退出。

- Web 控制台：`cd ../frontend && pnpm dev`（:3000，`/api` 代理到 :8080）
- API 契约：`api/openapi.yaml` 与 [docs/api/README.md](../docs/api/README.md)
- 配置参考：[docs/getting-started/configuration.md](../docs/getting-started/configuration.md)

## 子命令

| 命令 | 说明 |
|---|---|
| `scloud` | 启动主进程（自动迁移；`--config` 指定配置） |
| `scloud migrate up\|down <n>\|version` | 手动迁移/回滚/查版本 |
| `scloud create-admin [--username] [--password] [--email]` | 创建管理员（不要求 Redis 与 JWT 密钥） |

## 独立进程（可选）

```bash
go run ./cmd/scloud-scanner    # 回收站/版本/孤儿/一致性/Blob GC/去重（:8091）
go run ./cmd/scloud-stats      # 统计收集 → Redis（:8092）
go run ./cmd/scloud-indexer    # Meilisearch 索引（:8090）
```

需在 `config.yaml` 打开对应 `*.enabled`；启动前主进程必须完成迁移；`SCLOUD_DAEMON_TOKEN` 与主进程保持一致。

## 文档

| 主题 | 文档 |
|---|---|
| 架构与分层 | [docs/architecture/backend.md](../docs/architecture/backend.md) |
| 数据模型与迁移 | [docs/architecture/data-model.md](../docs/architecture/data-model.md) |
| 功能语义 | [docs/features/](../docs/features/) |
| 部署与守护进程 | [docs/getting-started/deployment.md](../docs/getting-started/deployment.md) · [docs/operations/daemons.md](../docs/operations/daemons.md) |
| 工程约定 | [docs/development/conventions.md](../docs/development/conventions.md) |

## 目录

```
cmd/           # 入口：scloud（主进程）+ scanner/stats/indexer + 子命令
internal/
  config/      # Viper 加载、默认值、Validate
  database/    # 连接 + go:embed 迁移（双方言）
  http/        # server / router / middleware / handler / request / response
  service/     # 领域逻辑（唯一业务层）
  repository/  # 主要数据访问层（接口 + GORM；少数 service/scanner/cmd 仍直连 gorm.DB）
  storage/     # 存储抽象 + local/s3/webdav 驱动（WebDAV 中转包名 webdav_proxy）
  tasks/       # asynq 封装与任务实现
  scanner|stats|indexer  # 独立进程
  webdav/      # WebDAV 适配
  monitor/     # 守护进程健康探测
  pkg/         # crypto/id/logger/mime/path/pagination/archive/daemonauth/
               # apipath/hotsetting/indexsignal/mailer/officedoc/thumbkey/username
  version/     # 构建版本（ldflags 注入）
  models/      # GORM 模型（sc_* 表）
  cache/       # Redis 封装与 key 常量
api/openapi.yaml  # REST 契约
```
