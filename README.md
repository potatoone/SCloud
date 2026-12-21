# SCloud

**中文** · [English](README_EN.md)

> **本项目是为了研究和兴趣而做的「纯 AI coding」玩具级项目，不承诺生产可用性。**

自托管的私有网盘与文件协作系统，主线是四件事：**文件管理**（回收站、版本历史）、**WebDAV 挂载**、**外链分享**、**目录级 ACL 权限**；附带 Web 桌面式工作台、原生安卓客户端与自研 Office 套件。

[![CI](https://github.com/onepotato/SCloud/actions/workflows/ci.yml/badge.svg)](https://github.com/onepotato/SCloud/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Go](https://img.shields.io/badge/Go-1.26-00ADD.svg)](backend/go.mod)
[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](CONTRIBUTING.md)

技术栈：Go 1.26（Gin / GORM / asynq）+ 原生 TypeScript（Vite / Lit / Material 3）+ Kotlin（Compose）。存储后端可插拔（local / S3 兼容 / WebDAV 中转），内容寻址去重。

## 截图

<table>
  <tr>
    <td width="50%"><img src="docs/assets/screenshots/02-desktop.png" alt="桌面式工作台" width="100%"><br><sub>桌面式工作台：窗口、图标、壁纸与全局搜索</sub></td>
    <td width="50%"><img src="docs/assets/screenshots/03-files.png" alt="文件管理" width="100%"><br><sub>文件管理：目录树、详情面板与 SHA-256 校验</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/assets/screenshots/04-share.png" alt="外链分享" width="100%"><br><sub>外链分享：备注、访问密码、有效期与下载次数限制</sub></td>
    <td width="50%"><img src="docs/assets/screenshots/06-office.png" alt="Office 表格" width="100%"><br><sub>自研 Office 套件：<code>.sxl</code> 表格在线编辑与公式</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/assets/screenshots/05-admin.png" alt="管理后台" width="100%"><br><sub>管理后台：用户、角色、状态与配额用量</sub></td>
    <td width="50%"><img src="docs/assets/screenshots/01-login.png" alt="登录页" width="100%"><br><sub>登录页：账号密码登录</sub></td>
  </tr>
</table>

## 功能一览

| 模块 | 能力 | 文档 |
|---|---|---|
| 文件管理 | 分片上传 / 秒传 / 断点续传、目录树、重命名与移动、回收站、版本历史、SHA-256 校验、缩略图 | [files.md](docs/features/files.md) · [upload.md](docs/features/upload.md) |
| 权限 | 目录级 ACL（继承与覆盖）、用户组、只读 / 可写 / 可管理 | [permissions.md](docs/features/permissions.md) |
| 分享 | 外链分享（访问密码、有效期、最大下载次数）、分享清单与撤销 | [share.md](docs/features/share.md) |
| WebDAV | 独立挂载点，可直接被系统资源管理器或第三方客户端挂载 | [webdav.md](docs/features/webdav.md) |
| 预览与下载 | 图片 / 音视频 / PDF / 文本 / 代码预览，`.docx` 只读预览，目录流式打包下载，下载令牌 | [download-preview.md](docs/features/download-preview.md) |
| Office | 自研 `.swd` / `.sxl` / `.spt` 在线编辑与多人协作；原生 `.docx` / `.xlsx` / `.pptx` 均可转换为自研格式后编辑，并支持自研格式反向导出为原生文件；`.docx` 支持浏览器只读预览，`.xlsx` / `.pptx` 原生预览尚未实现 | [office-suite.md](docs/features/office-suite.md) |
| 搜索 | 文件名检索（API 支持类型 / 时间 / 大小 / 扩展名过滤，当前 `/search` 页面仅提供关键字输入）；可选 Meilisearch 索引 | [search.md](docs/features/search.md) |
| 认证 | 账号密码、JWT 会话、注册开关、首次管理员初始化 | [auth.md](docs/features/auth.md) |
| 管理后台 | 用户 / 用户组 / 团队空间 / 存储 / 外观 / 认证提供商 / 组织同步 / 邮件 / 后台进程 / 系统设置 | [admin.md](docs/features/admin.md) |
| 客户端 | 响应式 Web 工作台 + 原生 Android（Compose） | [mobile.md](docs/architecture/mobile.md) |

## 快速开始

Windows 一键启动：

```bat
mkdir local-dev\secrets
copy backend\.env.example local-dev\secrets\backend.env
:: 填写 SCLOUD_AUTH_JWT_SECRET 与 SCLOUD_STORAGE_MASTER_KEY（各 ≥32 字节）
start.bat
```

前端 <http://localhost:3000>，后端 <http://localhost:8080>（`GET /health` 查看健康状况）。

手动启动：

```bash
cd backend  && go run ./cmd/scloud              # 先导出 local-dev/secrets/backend.env 中的环境变量
cd frontend && pnpm install && pnpm dev         # 前端统一 pnpm（packageManager 已锁定）
```

首个管理员：`cd backend && go run ./cmd/scloud create-admin --username admin`。注册默认关闭。

## 开发

| 组件 | 要求 |
|---|---|
| Go / Node / pnpm | 1.26.5+ / 20（`frontend/.nvmrc`）/ 11.22 |
| Redis / PostgreSQL | 7（必需）/ 16（仓库 `config.yaml` 已配 PG，代码默认 SQLite） |
| JDK | 17（仅移动端） |

提交前自检（与 CI 一致）：

```bash
cd backend  && gofmt -l . && go build ./... && go vet ./... && go test ./...
cd frontend && pnpm run check     # tsc ×2 + eslint + i18n/架构门禁 + vitest
cd office   && npm run type-check
```

## 文档

细节都在 [`docs/`](docs/README.md)，常用入口：

| 我要… | 看这里 |
|---|---|
| 把项目跑起来 | [getting-started](docs/getting-started/README.md) |
| 改配置 | [configuration.md](docs/getting-started/configuration.md) |
| 部署到服务器 | [deployment.md](docs/getting-started/deployment.md) |
| 理解架构 | [总览](docs/architecture/overview.md) · [后端](docs/architecture/backend.md) · [数据模型](docs/architecture/data-model.md) · [前端](docs/architecture/frontend.md) · [移动端](docs/architecture/mobile.md) |
| 查功能语义 | [`docs/features/`](docs/features/)（文件 / 上传 / 分享 / 权限 / WebDAV / Office / 管理后台…） |
| 调接口 | [api/README.md](docs/api/README.md) + `backend/api/openapi.yaml` |
| 运维排障 | [`docs/operations/`](docs/operations/)（守护进程 / 监控 / 安全 / 已知问题） |
| 写测试 | [testing/README.md](docs/testing/README.md) |
| 遵循规范 | [conventions.md](docs/development/conventions.md) |

## 项目状态与支持范围

本项目按开源惯例公开源码与文档，但请先明确预期：

| 项目 | 说明 |
|---|---|
| 项目定位 | 个人研究与兴趣驱动的「纯 AI coding」项目，不是产品，也没有商业支持 |
| 维护模式 | 尽力而为（best-effort）。Issue / PR 会看，但不保证响应时限与修复排期 |
| 生产可用性 | **不承诺**。默认配置面向内网与单机；暴露到公网前请阅读[安全基线](docs/operations/security.md)，启用 HTTPS 并做好边界防护 |
| 版本策略 | 无 LTS、无固定发版节奏，`main` 即最新；升级前请备份数据库与存储目录，不保证跨版本兼容 |
| 部署形态 | 单实例；多实例需要共享 Redis / PostgreSQL 与对象存储，未做压测 |
| 已验证环境 | Windows 10/11、Go 1.26、Node 20 + pnpm 11、Redis 7、PostgreSQL 16、Chrome / Edge 最新版 |
| 未验证 | Safari / Firefox 全量功能、iOS 客户端、集群与高并发场景 |
| 安全模型 | 单租户自托管，不防御拥有服务器权限的管理员；请自行承担边界防护责任 |
| 已知问题 | 见 [known-issues.md](docs/operations/known-issues.md) |

## 贡献

欢迎 Issue、讨论与 PR，开工前请先读 [CONTRIBUTING.md](CONTRIBUTING.md)（环境、代码规范、CI 自检清单）。安全漏洞请按 [SECURITY.md](SECURITY.md) **私密上报**，不要开公开 Issue；参与者请遵守[行为准则](CODE_OF_CONDUCT.md)。

## 许可

[MIT License](LICENSE)。自研 Office 格式（swd/sxl/spt）支持在线编辑与多人协作；原生 OOXML 中 `.docx` 支持只读预览，`.docx` / `.xlsx` / `.pptx` 均可转换为自研格式后编辑并支持反向导出（`.xlsx` / `.pptx` 原生预览未实现）；生产部署请启用 HTTPS，密钥（`local-dev/secrets/backend.env`、`SCLOUD_STORAGE_MASTER_KEY`）不要提交或外发。
