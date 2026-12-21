# 测试指南

本文是测试的**唯一权威入口**：运行命令、两端测试现状、用例设计清单索引与发布前手工验收。用例级细节见 `backend/`、`frontend/`、`e2e.md` 子文档。

## 运行命令

```bash
# ---- 后端（在 backend/）----
go test ./...                    # 全量
go test -cover ./...             # 覆盖率
go test -race ./...              # 竞态检测（需 CGO + C 工具链；Go 的竞态运行时不支持 Windows，
                                 # Windows 下请在 WSL/Linux 跑 `CGO_ENABLED=1 go test ./... -race`）
# 注意:cache 包的用例需要本地 Redis(127.0.0.1:6379),连不上会 skip 而不是失败
go test -coverprofile=coverage.out ./... && go tool cover -html=coverage.out   # 覆盖率 HTML
go test ./internal/service/ -run TestCanInstantReuse -v    # 单个用例

# ---- 前端单元测试（在 frontend/）----
pnpm test                        # vitest run（jsdom）
pnpm test:coverage               # 覆盖率

# ---- 前端 E2E：两套，命令与前置服务都不同，勿混淆 ----
pnpm test:e2e                    # Node API E2E（tests/e2e/api/*.spec.mjs，自带 harness，需后端 :8080）
pnpm test:e2e:ui                 # Playwright 浏览器 E2E（tests/e2e/playwright.config.ts，需前端 :3000）
# 说明：配置在 tests/e2e/ 下，frontend/ 根目录没有 playwright.config.ts，
#      因此必须带 --config（或直接用上面的 npm script）；webServer 未启用，
#      需先自行起后端 :8080 与前端 dev server :3000。
#      channel: 'chrome' 复用系统 Chrome，无需 `playwright install`。

# ---- 协作测试（协议级多用户，需后端 :8080 + office :8200）----
npx vitest run --config vitest.collab.config.ts          # swd/sxl/spt 多用户协作
npx vitest run --config vitest.collab.config.ts tests/collab/codec.test.ts   # 编解码单测（不需服务端）
```

E2E 需要后端（:8080）与前端 dev server 同时可用；`admin/admin` 账号仅 Mock 模式成立。

## 后端现状（45 个 `_test.go`）

| 包 | 文件 | 覆盖点 |
|---|---|---|
| config | `config_test.go` | 默认值、加载优先级（env > 文件）、JWT 密钥强制环境变量注入、Validate、仓库 config.yaml 与 defaults 漂移（CFG-015） |
| database | `migrate_000022_test.go` | 迁移 000022 的前向/回退 |
| database | `sqlite_legacy_constraints_test.go` | SQLite 完整迁移后：软删同名重建、同 sha 共享、存活唯一索引约束 |
| monitor | `daemon_monitor_test.go` | 探测结果分类（在线/401/无法连接/未配置）、LastSeen 保留 |
| repository | `repository_test.go` | User/Node/Share/Session CRUD、软删与恢复 |
| repository | `list_filter_test.go` | 列表过滤参数（排序/类型/时间/关键词）解析与边界 |
| repository | `recycle_repo_test.go` | 回收站聚合/过期查询 |
| service | `auth_service_test.go` | JWT 签发/验签/过期/篡改、密码哈希与强度、登录/注册分支、应用密码 |
| service | `file_service_test.go` | List/Meta/Tree/Mkdir |
| service | `permission_service_test.go` | ACL 门禁/掩码/条目组装/继承收窄并集/"共享给我"（内存 SQLite + 真实仓储） |
| service | `search_scope_test.go` | 共享子树可见性与 ACL 遮蔽 |
| service | `setting_schema_test.go` | 系统设置的 schema 校验与默认值 |
| service | `upload_service_test.go` | 秒传跨用户权限门（canInstantReuse） |
| webdav | `fs_test.go` / `handler_test.go` / `lock_test.go` | ETag、认证方式与越权、锁冲突与 TTL |
| http/handler | `auth_handler_test.go` | refresh token 三通道提取、Origin 判定、按通道下发 |
| http/handler | `acl_handler_test.go` | ACL 端点参数/越权（403 不产生审计）、授权撤销审计落库、"共享给我"返回 |
| http/handler | `daemon_handler_test.go` | 代理 token 转发、上游错误归因、未配置语义 |
| http/handler | `query_filter_test.go` | 列表查询参数绑定与校验 |
| http/router | `routes_test.go` | 路由注册与中间件挂载 |
| pkg/crypto | `aes_test.go` / `hash_test.go` | AES-GCM、SHA256 流式 |
| pkg/path | `normalize_test.go` / `validate_name_test.go` | 规范化、SafeJoin、zip-slip、IsWithin；名称校验（NUL/控制字符/分隔符） |
| pkg/id | `snowflake_test.go` | 唯一性/单调性/并发（`TestNextID_ConcurrentSafe`，100 goroutine）/时钟回拨 |
| cache | `redis_conditional_test.go` / `redis_concurrency_test.go` | 按版本原子条件写；并发自增不丢更新、并发衰减既不少减也**不为负**（K7 依赖）、连接池多 goroutine 共用（需本地 Redis，不可用则 skip） |
| pkg/mime / pkg/pagination / pkg/archive / pkg/officedoc | 各自 `_test.go` | MIME 探测、分页、zip（含 zip-slip）、office 文档探测 |
| storage/local | `local_test.go` | Put/Get/Range/Copy/Move/路径穿越/分片 |
| database | `migrate_000023_test.go` | 迁移 000023（前缀索引）的前向/回退与 SQLite 翻译 |
| repository | `security_log_count_test.go` | 安全日志计数上界（`LIMIT 50000`）与 `totalCapped` |
| service | `maintenance_service_test.go` | 维护能力未装配（5010）与清理进行中（1014）语义 |
| service | `setting_sensitive_test.go` | 敏感项掩码下发与"占位符不修改原值"往返 |
| scanner | `consistency_scanner_test.go` / `quarantine_gc_test.go` / `blobgc_run_test.go` | 隔离区对象解析白名单、保留期钳制、BlobGC 主流程端到端（离线 sqlite + 真实 local 后端） |
| http/response | `respond_test.go` | 错误码 → HTTP 状态映射与统一信封 |
| pkg/mailer | `mailer_test.go` | SMTP 配置装配与发送路径 |
| tasks/tasks | `cleanup_task_test.go` | 清理任务的分批与幂等 |

模式：service 层用 mock repo（见 `file_service_test.go` 的 `newTestFileService`）；handler 层用 gin + httptest；pkg 层表驱动。

## 前端现状（27 个单测文件 + 10 个协作测试文件 + 6 例 Playwright + 2 个 API E2E spec）

- **单元测试**（vitest + jsdom，`tests/unit/*.test.ts`，27 个文件）：API `client`（解包/401 刷新去重/超时）、上传引擎 `chunked`/`chunked-blob-fallback`/`hasher`/`retry`、`path`/`mime`/`router`/`store`/`utils`/`setting-i18n`/`i18n-gate`、安全消毒 `safe-url`（外链与文档超链接协议白名单）/`css-safe`、office 管线 `docx-import`（含超链接协议白名单不变式）/`office-container`/`office-save`/`office-menu`、编辑器 `doc-format`/`doc-strip`/`doc-find-anchor`/`sheet-format`/`sheet-formula`/`sheet-model`、桌面 `context-menu`/`desktop-icon-look`、`download-manager`。配置在 `vitest.config.ts`。
- **协作测试**（`tests/collab/*.test.ts`，10 个文件，协议级多用户，需后端 :8080 + office :8200）：见 [collab.md](collab.md)。
- **E2E**（Playwright，3 个 spec 共 6 例）：`tests/e2e/smoke.spec.ts`（2 例：首页加载 / 登录页表单可用）、`tests/e2e/seed-multitab.spec.ts`（1 例：多标签页播种仲裁）、`tests/e2e/ui-data-closure.spec.ts`（3 例：登录→UI 上传→列表一致 / 未登录守卫+管理后台+令牌刷新 / 分享备注必填校验；CI `ui-e2e` job 运行此文件），以及 API 级 E2E `tests/e2e/api/*`（2 个 spec，Node 运行器，见 [tests/e2e/api/README.md](../../frontend/tests/e2e/api/README.md)）。注意：`pnpm test:e2e` 是 API 运行器，`pnpm test:e2e:ui` 才是 Playwright。
- `pnpm lint` 已就位（eslint，`--max-warnings 0`，当前 0 error / 0 warning）；`pnpm check` = type-check + lint + i18n 门禁 + 架构门禁 + 全量单测。

## 用例设计清单（`backend/`、`frontend/`、`e2e.md`）

`testing/backend/*.md`（12 篇）与 `testing/frontend/*.md`（6 篇）是测试体系搭建初期（2026-08-23）生成的**用例级设计清单**：按模块列出用例编号（如 `CHK-003`）、函数名、输入与预期。清单已随实现落地，**但部分条目仍是设计稿**：`webdav.md`、`auth_service.md`、`file_service.md` 里若干函数名在代码中并不存在（如 `TestWebDAV_PUT_File`、`TestRefreshToken_Valid`、`TestList_PermissionDenied`），请以测试代码中的实际函数名为准，把清单当作"设计意图 + 待补缺口"看。

### 后端（12 篇）

| 模块 | 清单 | 模块 | 清单 |
|---|---|---|---|
| pkg/crypto | [crypto.md](backend/crypto.md) | service/auth_service | [auth_service.md](backend/auth_service.md) |
| pkg/path | [path.md](backend/path.md) | service/file_service | [file_service.md](backend/file_service.md) |
| pkg/id | [id.md](backend/id.md) | storage/local | [storage_local.md](backend/storage_local.md) |
| pkg/pagination | [pagination.md](backend/pagination.md) | repository | [repository.md](backend/repository.md) |
| pkg/mime | [mime.md](backend/mime.md) | webdav | [webdav.md](backend/webdav.md) |
| pkg/archive | [archive.md](backend/archive.md) | config | [config.md](backend/config.md) |

### 前端（6 篇）与 E2E

| 模块 | 清单 | 模块 | 清单 |
|---|---|---|---|
| lib/path | [path.md](frontend/path.md) | lib/upload/retry | [retry.md](frontend/retry.md) |
| lib/utils | [utils.md](frontend/utils.md) | lib/upload/hasher | [hasher.md](frontend/hasher.md) |
| lib/mime | [mime.md](frontend/mime.md) | lib/upload/chunked | [chunked.md](frontend/chunked.md) |

E2E 现状与扩展建议：[e2e.md](e2e.md)。

### 协作（协议级多用户）

`tests/collab/`（配置 `vitest.collab.config.ts`）：用真实 y-websocket 客户端 + 真实票据
对 swd / sxl / spt 做多用户协作验证，不打浏览器。账号准备、覆盖范围、已发现的缺陷与
写这类用例的陷阱见 **[collab.md](collab.md)**。

### 覆盖缺口（清单未覆盖，补测试时从代码出发）

- 后端：`http/router`（routes_test.go 已补路由注册）、`database`（migrate_000022_test.go 已补单条迁移）、`repository/recycle_repo`（已补回收站聚合）、`pkg/officedoc`（已补 office 探测）、`pkg/path/validate_name`（已补名称校验）；其余缺口集中在 `service/operation`（zip/解压/批量操作）与 `repository/node`（子树/聚合查询）。
- 前端：上述清单之外的缺口集中在 office 编辑器的交互层（doc/sheet/slide 的编辑动作与协作写冲突路径，主要由 collab 协议级用例覆盖）。

## 手工验收清单（发布前）

- [ ] 全新空库启动：迁移成功；空库未配管理员时日志出现创建指引
- [ ] `scloud create-admin` 创建/重复创建被拒；`SCLOUD_BOOTSTRAP_PASSWORD` 引导创建
- [ ] 登录 → 15 分钟后自动刷新（轮转）；登出后旧 refresh token 失效
- [ ] 注册默认关闭（403）；开启后注册用户为 `user` 角色且无管理入口
- [ ] 分片上传：断网续传、秒传（重复文件零字节完成）、超配额拒绝、sha 不符弃件
- [ ] 下载：Range 拖动、目录 zip（>10000 条目报错）、无权限子树打包整体失败
- [ ] ACL：深层收窄目录不可复制/打包/搜索到
- [ ] 分享：密码错误 5 次锁定、过期 410、次数用尽 410、目录分享浏览
- [ ] WebDAV：Windows 映射挂载、应用密码撤销后立即失效
- [ ] 守护进程：启用后 `/health` 的 `daemons` 在线；停掉进程 60s 内日志与状态翻转；token 不一致显示"认证失败"
- [ ] 病毒扫描（配置 ClamAV）：命中文件被隔离且产生安全日志与邮件
