# 参与贡献 SCloud

感谢你愿意参与 SCloud！本项目欢迎 Issue、讨论和 Pull Request。提交任何贡献前，请阅读本文件与 [行为准则](CODE_OF_CONDUCT.md)。

## 目录

- [本地开发环境](#本地开发环境)
- [快速启动](#快速启动)
- [代码规范](#代码规范)
- [提交与分支约定](#提交与分支约定)
- [Pull Request 流程](#pull-request-流程)
- [测试](#测试)
- [文档同步义务](#文档同步义务)
- [安全问题](#安全问题)

## 本地开发环境

| 组件 | 要求 | 说明 |
|---|---|---|
| Go | 1.26.5+ | 以 `backend/go.mod` 为准 |
| Node.js | 20+（`frontend/.nvmrc` 为 20；CI 使用 22 LTS） | 前端与 office 服务 |
| pnpm | 11.22 | 由 `frontend/package.json` 的 `packageManager` 锁定 |
| JDK + Android SDK | JDK 17 | 仅移动端需要，可用 Android Studio 自带 |
| Redis | 7 | 会话 / 权限缓存 / WebDAV 锁，**必需** |
| PostgreSQL | 16 | 可选；缺省使用 SQLite |

## 快速启动

Windows 一键（自动加载 `local-dev/secrets/backend.env` → Redis → PostgreSQL → 后端 → office → 前端）：

```bat
mkdir local-dev\secrets
copy backend\.env.example local-dev\secrets\backend.env
:: 编辑该文件填入 SCLOUD_AUTH_JWT_SECRET 与 SCLOUD_STORAGE_MASTER_KEY
start.bat
```

其他平台 / 自定义启动见 [docs/getting-started/README.md](docs/getting-started/README.md)（含配置参考、生产部署）。

各子模块的详细说明见各自的 README：`backend/README.md`、`frontend/README.md`、`mobile/README.md`、`office/README.md`。

## 代码规范

完整约定见 [docs/development/conventions.md](docs/development/conventions.md)。提交前至少遵守以下硬性规则：

- **注释用中文**，写"为什么"而非复述"是什么"；Go 导出符号必须有注释。
- **分层**：后端 `handler → service → repository → models`，SQL 只存在于 repository；handler 层错误必须经 `response.RespondError` 收口，禁止把 `err.Error()` 直接返回给客户端。
- **密钥**只经 `SCLOUD_*` 环境变量注入，不写配置文件、不落日志。
- **前端**：TypeScript strict、无框架；样式一律走设计令牌（CSS 自定义属性），禁止裸色值 / 裸圆角；TS 中禁止直接写具体尺寸颜色。
- **路径安全**：文件路径一律经 `internal/pkg/path`（`Normalize` / `SafeJoin`），禁止手工拼接直通存储层。
- **编码**：源码保持 UTF-8 无 BOM。

## 提交与分支约定

- 分支：`main`（生产）/ `develop`（集成）/ `feature/*` / `fix/*`。
- Commit message：`type(scope): subject`，`type ∈ feat / fix / docs / refactor / test / chore`。
- 一个 PR 只做一件事；保持 CI 全绿后再请求 review。

## Pull Request 流程

1. Fork 或从 `develop` 切 `feature/*` 分支。
2. 按[代码规范](#代码规范)实现，并完成下方自检。
3. 推送分支，基于 `develop` 开 PR，使用 PR 模板填写变更说明与自检清单。
4. 维护者 review 通过、CI 全绿后合入。

自检清单（与 CI 门禁一致，详见 [.github/workflows/ci.yml](.github/workflows/ci.yml)）：

```bash
# 后端（任一后端改动）
cd backend && gofmt -l . && go build ./... && go vet ./... && go test ./... -count=1

# 前端（任一前端改动；check = type-check 主/Node 配置 + eslint + i18n + 架构门禁 + vitest）
cd frontend && pnpm run check

# office 协作服务（任一改动）
cd office && npm run type-check
```

> PowerShell 不支持 `&&`，请分步执行或使用 `;` 分隔。

## 测试

测试指南与用例清单见 [docs/testing/README.md](docs/testing/README.md)；协作（collab）集成测试见 [docs/testing/collab.md](docs/testing/collab.md)。新增行为**必须**带测试，尤其是：

- 权限 / ACL 变更（默认拒绝语义）；
- 上传 / 秒传 / 断点续传逻辑；
- 认证、锁定、分享口令等安全相关路径。

## 文档同步义务

- 接口契约变更：同步 `docs/api/README.md` 与 `backend/api/openapi.yaml`（新增错误码还需补 `HTTPStatus` 映射）。
- 配置项变更：按 `defaults.go → config.go → config.yaml → .env.example（若涉密）→ docs/getting-started/configuration.md` 清单补全。
- 行为变化：在 [docs/CHANGELOG.md](docs/CHANGELOG.md) 记录。

## 安全问题

**请勿通过 public Issue 提交安全漏洞**，遵循 [SECURITY.md](SECURITY.md) 的私密上报流程。
