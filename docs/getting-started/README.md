# 本地开发与首次初始化

本篇面向"第一次把项目跑起来"：环境要求 → Windows 一键启动 → 首次初始化 → 手动启动 → 前端与移动端 → 常见问题。

## 1. 环境要求

| 组件 | 版本 | 说明 |
|---|---|---|
| Go | 1.26+（`backend/go.mod`） | 后端编译运行 |
| Node.js | 20（`frontend/.nvmrc`）+ pnpm 或 npm | 前端构建与开发服务器 |
| Redis | 7+ | **主进程硬依赖**（会话/限流/任务队列）；Windows 由 `start.bat` 探测 `local-dev/runtime/redis/` 便携版或仓库根的 `redis/`（仓库本身不内置受控的 `redis/` 目录） |
| 数据库 | PostgreSQL 16 / SQLite（代码默认值） | 由 `config.yaml` 的 `db.driver` 决定。**注意**：仓库自带的 `backend/config.yaml` 已写成 `driver: postgres`，且 Viper 会自动读到它 —— 只想用 SQLite 请先改该文件或 `--config` 指向自己的配置，否则「零配置 SQLite」不成立 |
| Android Studio | Ladybug+（可选） | 仅移动端开发需要 |

## 2. Windows 一键启动（推荐）

`start.bat` 依次做八步（脚本内 `[1/8]`…`[8/8]`）：

1. 加载 `local-dev\secrets\backend.env` 为环境变量（文件不存在会警告，并按 `backend\.env.example` 提示创建）
2. 启动 Redis（`127.0.0.1:6379`，仅绑定回环；持久化目录 `local-dev\runtime\redis\data`）
3. 启动 PostgreSQL（`local-dev\runtime\pgsql` 便携版，数据目录 `local-dev\runtime\pgdata`，无数据目录时跳过）
4. 启动 Meilisearch（探测 `local-dev\runtime\meilisearch\meilisearch.exe` 等路径，找到则跑在 `127.0.0.1:7700`；找不到跳过并提示 indexer 不可用）
5. 启动后端：始终从源码 `go build -o .temp\bin\scloud.exe .\cmd\scloud` 并运行该产物（不读取 `backend\bin`，也不回退 `go run`；新窗口）
6. 启动三个独立进程：`scloud-scanner` `:8091` / `scloud-stats` `:8092` / `scloud-indexer` `:8090`（各占一个窗口；等待后端 `/health` 就绪后拉起）
7. 启动 office 协作服务（`office/`，`:8200`；密钥随子进程继承上文加载的 `local-dev\secrets\backend.env`）
8. 启动前端：`frontend` 下 `pnpm install && pnpm dev`（统一使用 pnpm，`packageManager` 已锁定版本）

> 三个 daemon 的**代码默认值**是 `scanner=false`、`stats=true`、`indexer=false`，但仓库自带的 `config.yaml` 三项都写成 `true`；一键脚本另用 `START_SCANNER` / `START_STATS` / `START_INDEXER`（均默认 `1`，写在脚本顶部）注入 `SCLOUD_*_ENABLED=true`，`.env` 里显式写 `false` 则跳过。
>
> indexer 需要 Meilisearch：脚本会自动拉起仓库内的 `local-dev\runtime\meilisearch\` 便携版并探测 7700 可达；两者都没有时自动跳过 indexer。
>
> **本机产物全部集中在 `local-dev/`（git 忽略），分三层，语义不同：**
>
> | 子目录 | 内容 | 能删吗 |
> |---|---|---|
> | `local-dev/runtime/` | PostgreSQL / Redis / Meilisearch 的**二进制与数据库/索引数据**、启动日志 | **能**：删掉后 `start.bat` 重新下载并建空库，等于重置本机环境 |
> | `local-dev/secrets/backend.env` | 本地密钥（JWT / 存储主密钥 / office 共享密钥），由 `start.bat` 加载 | **不能**：主密钥丢失 = 已有存储凭证无法解密；需从备份恢复 |
> | `local-dev/storage/` | `personal/` `shared/` `recycle/` 三个本地存储后端，内含用户上传的真实文件（`blobs/` 内容寻址）与缩略图/版本/隔离区 | **不能**：这是用户数据，删了不可恢复；备份只需要备份这个目录 |
>
> 存储后端的路径在 `backend/config.yaml` 的 `storage` 段配置（现为 `../local-dev/storage/*`，相对 `backend/` 工作目录）。

```bat
mkdir local-dev\secrets
copy backend\.env.example local-dev\secrets\backend.env
:: 编辑 local-dev\secrets\backend.env，至少填两项（见下）
start.bat
```

### 首次初始化：两个必填密钥 + 初始管理员

`local-dev\secrets\backend.env` 必填（缺失会启动失败并在日志中给出原因）：

| 变量 | 要求 |
|---|---|
| `SCLOUD_AUTH_JWT_SECRET` | ≥ 32 字节随机串；**只从环境变量读**，`config.yaml` 中的值会被忽略 |
| `SCLOUD_STORAGE_MASTER_KEY` | 建议 ≥ 32 字节随机串（代码仅校验非空）；用于加密存储后端凭证（AES-GCM） |

生成示例（PowerShell）：

```powershell
[Convert]::ToBase64String((1..48 | ForEach-Object { Get-Random -Max 256 }))
```

初始管理员二选一（注册默认关闭，见 [features/auth.md](../features/auth.md)）：

```bash
# 方式一：命令行创建（推荐，密码可交互输入）
cd backend && go run ./cmd/scloud create-admin --username admin

# 方式二：在 local-dev/secrets/backend.env 设置 SCLOUD_BOOTSTRAP_PASSWORD=...，首次启动自动创建
```

> `start.bat` 每次启动都会从源码构建：`go build -o .temp\bin\scloud.exe .\cmd\scloud` 并运行，不读取 `backend\bin\scloud.exe`，也不回退 `go run`（该策略已更新，早期文档描述已过时）。预编译可用于手动启动：`cd backend && go build -o bin/scloud.exe ./cmd/scloud`。

验证：浏览器打开 http://localhost:3000 ；后端健康检查 `curl http://localhost:8080/health` 应返回 `{"status":"ok"}`。**若启用了某个 daemon 而它当时离线，该端点返回 HTTP 503 且 `status="degraded"`、`unhealthy[]` 给出原因**——这是预期行为，不是主进程故障。

## 3. 手动启动（Linux/macOS 或自定义）

```bash
# 后端（在 backend/ 下）
export SCLOUD_AUTH_JWT_SECRET="<32+ 字节>"
export SCLOUD_STORAGE_MASTER_KEY="<32+ 字节>"
go run ./cmd/scloud                    # 默认读 ./config.yaml；可用 --config 指定
# 主进程启动时会自动执行数据库迁移

# 前端（在 frontend/ 下）
pnpm install
pnpm dev                               # http://localhost:3000，/api 代理到 :8080
```

可选：启用独立进程（代码默认 `scanner=false` / `indexer=false` / `stats=true`，见 [operations/daemons.md](../operations/daemons.md)）：

```bash
go run ./cmd/scloud-scanner             # 需 config 中 scanner.enabled=true
go run ./cmd/scloud-stats               # stats.enabled=true
go run ./cmd/scloud-indexer             # indexer.enabled=true + Meilisearch
```

## 4. 前端开发要点

| 事项 | 说明 |
|---|---|
| 代理 | `vite.config.ts` 将 `/api` 代理到 `http://localhost:8080`；接口基路径 `/api/v1` |
| 环境变量 | 仅 `frontend/.env*` 生效（`VITE_*`）；根目录的 `.env.local` 不会被读取 |
| Mock 模式 | `.env.local` 写 `VITE_MOCK=1` → `window.fetch` 被替换为本地假数据（含演示账号 `admin/admin`），仅用于无后端时调 UI |
| 演示数据开关 | 另有一个独立开关 `window.__SCLOUD_MOCK__`（或 `localStorage.setItem('scloud:mock','1')`）用于注入演示内容，默认关闭 |
| 构建 | `pnpm build` = `pnpm run check && vite build`，产物 `dist/`；`check` 含 type-check、lint、i18n 校验、架构校验与单测 |
| 测试 | `pnpm test`（vitest）；`pnpm lint` 可用且带 `--max-warnings 0`（**warning 即失败**）；E2E 用 `pnpm test:e2e:ui`（Playwright 已在 devDependencies，复用系统 Chrome） |

## 5. 移动端构建

1. Android Studio 打开 `mobile/`（Gradle 8.9 / AGP 8.7.3 / Kotlin 2.0.21）
2. 连接设备或模拟器后 `Run`
3. 首次运行在登录页填写服务器地址（内网明文 `http://192.168.x.x:8080` 仅 `main`/`debug` 变体放行，`app/src/release/res/xml/network_security_config.xml` 已禁止明文，生产必须用 HTTPS）

会话模型（X-Refresh-Token 续期、登出吊销）见 [architecture/mobile.md](../architecture/mobile.md)。

## 6. 常见问题

| 症状 | 原因与处理 |
|---|---|
| 启动即退出：`SCLOUD_AUTH_JWT_SECRET 长度不足 32 字节` | 密钥未设置或过短；检查 `.env` 是否被加载（手动启动需自行导出） |
| 启动即退出：`SCLOUD_STORAGE_MASTER_KEY 不能为空` | 同上；该值变化会导致已加密的存储凭证无法解密 |
| `redis unavailable: Redis 为必需依赖…` | Redis 未启动；主进程不做无 Redis 降级 |
| 注册页返回 403 | 注册默认关闭；用 `create-admin` 建号，或将设置 KV `USER_REGISTRATION` 设为 `true`（其优先级高于 `auth.enable_register`；未写入 KV 时才读 config 并需重启） |
| 独立进程启动报"数据库尚未就绪" | 三个独立进程要求先由主进程完成迁移（`VerifyMigrations`） |
| 前端 404 / 接口跨域 | 确认经 Vite 代理访问（:3000）或反代同源；直连 :8080 需要正确 CORS 白名单（`http.allowed_origins`） |
| 分享密码连续输错后被拒 | 分享密码失败锁定：同一 token + IP 5 次 / 15 分钟（详见 [features/share.md](../features/share.md)） |

配置细节见 [configuration.md](configuration.md)；生产部署见 [deployment.md](deployment.md)。
