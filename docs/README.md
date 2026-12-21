# SCloud 文档地图

SCloud 是自托管私有网盘（Web 工作台 + WebDAV + 分享 + ACL 权限 + 安卓客户端 + 自研 Office 套件）。
文档按"低耦合单元分目录"组织：`getting-started/` 入门与部署，`architecture/` 结构与模型，`features/` 功能语义，`operations/` 运行维护，`development/` 工程约定，`testing/` 测试，`api/` 接口契约。

## 我该读哪几篇

| 你是 | 建议路径 |
|---|---|
| 新开发者（第一次跑起来） | [getting-started](getting-started/README.md) → [architecture/overview](architecture/overview.md) → [architecture/backend](architecture/backend.md) |
| 后端开发者 | [architecture/backend](architecture/backend.md) → [architecture/data-model](architecture/data-model.md) → 对应 [features](features/) → [development/conventions](development/conventions.md) |
| 前端 / 移动端开发者 | [architecture/frontend](architecture/frontend.md) / [architecture/mobile](architecture/mobile.md) → [api/README](api/README.md) |
| 运维 | [getting-started/deployment](getting-started/deployment.md) → [getting-started/configuration](getting-started/configuration.md) → [operations/deployment-checklist](operations/deployment-checklist.md) → [operations/daemons](operations/daemons.md) → [operations/monitoring](operations/monitoring.md) |
| 安全评估 | [operations/security](operations/security.md) → [operations/known-issues](operations/known-issues.md) → [features/permissions](features/permissions.md) |
| 补测试 / 发布验收 | [testing/README](testing/README.md) → 对应用例清单（[testing/backend](testing/backend/)、[testing/frontend](testing/frontend/)） |

## 全部文档

### getting-started/ — 入门、配置与部署

| 文档 | 内容 |
|---|---|
| [README.md](getting-started/README.md) | 环境要求、Windows 一键启动、首次初始化、手动启动、移动端构建 |
| [configuration.md](getting-started/configuration.md) | 配置优先级、主要 `config.yaml` 配置项（键 / 默认值 / 说明）、环境变量与特例、启动校验、热更设置 |
| [deployment.md](getting-started/deployment.md) | 构建产物、密钥管理、systemd/Docker/反代、守护进程部署、升级与备份 |

### architecture/ — 结构与模型

| 文档 | 内容 |
|---|---|
| [overview.md](architecture/overview.md) | 进程模型、请求生命周期、模块边界与依赖方向、关键设计原则 |
| [backend.md](architecture/backend.md) | 后端目录职责、启动序列、分层约束、中间件链、适配器桥接层 |
| [data-model.md](architecture/data-model.md) | `sc_*` 表结构、索引、数据一致性机制、迁移规范、存储路径规则 |
| [frontend.md](architecture/frontend.md) | 技术选型、目录、CSS 架构、**桌面浮层（贴边 / 圆角 / 模糊）**、路由与页面、状态管理、API client、上传引擎、构建 |
| [mobile.md](architecture/mobile.md) | 安卓工程结构、页面、会话设计（TokenStore/X-Refresh-Token）、下载与网络配置 |

### features/ — 功能语义

| 文档 | 内容 |
|---|---|
| [auth.md](features/auth.md) | 双 token、刷新轮转与重放防护、限流与失败锁定、OAuth、应用密码、PIN、密码重置 |
| [permissions.md](features/permissions.md) | 权限位掩码、目录 ACL 与就近收窄、计算与缓存、失效触发点、逐节点校验 |
| [files.md](features/files.md) | 虚拟路径与挂载点、浏览与操作、内容寻址去重、配额规则、回收站、版本控制 |
| [upload.md](features/upload.md) | 分片上传时序、秒传与断点续传、驱动差异、配额预扣与回滚、清理 |
| [download-preview.md](features/download-preview.md) | Range 下载、目录 zip、媒体票据、预览分类、缩略图、文本编辑、病毒扫描 |
| [share.md](features/share.md) | 分享创建与访问流程、密码防爆破、次数原子占用、子树校验 |
| [search.md](features/search.md) | REST 搜索、共享可见性算法、Meilisearch 索引服务与同步 |
| [webdav.md](features/webdav.md) | 客户端接入、认证方式、路径映射与安全、锁、已知注意点 |
| [office-suite.md](features/office-suite.md) | 自研文档格式（swd/sxl/spt）、编辑与转换、协作编辑（`office/` Node 服务）、安全模型与配置 |
| [admin.md](features/admin.md) | 管理后台页面与接口、设置热更、安全日志、统计与守护进程面板 |

### operations/ — 运行与维护

| 文档 | 内容 |
|---|---|
| [daemons.md](operations/daemons.md) | scanner/stats/indexer 三进程：职责、接口、鉴权、部署与排障 |
| [monitoring.md](operations/monitoring.md) | `/health` 与守护进程状态、日志、常见故障排查手册 |
| [security.md](operations/security.md) | 安全机制清单、部署加固要求、已知取舍与风险 |
| [deployment-checklist.md](operations/deployment-checklist.md) | 上线前勾选清单：5 项待填拓扑、安全头/Redis/数据库检查、验证命令 |
| [known-issues.md](operations/known-issues.md) | 当前已知缺口与未接线项（含证据与建议） |

### development/ — 工程约定

| 文档 | 内容 |
|---|---|
| [conventions.md](development/conventions.md) | 代码与注释风格、错误处理、日志脱敏、迁移规范、提交约定、**前端样式规范**（设计令牌、TS 样式约束、可访问性、打印适配） |

### testing/ — 测试

| 文档 | 内容 |
|---|---|
| [README.md](testing/README.md) | **测试总指南**：运行命令、后端/前端测试现状、用例清单索引、覆盖缺口、发布前手工验收 |
| [e2e.md](testing/e2e.md) | E2E（Playwright）：已有用例与扩展建议 |
| [collab.md](testing/collab.md) | 协议级多用户协作测试：账号准备、覆盖范围、已发现缺陷与写用例的陷阱 |
| [backend/](testing/backend/)（12 篇） | 逐模块用例清单：crypto/path/id/pagination/mime/archive/config/auth_service/file_service/storage_local/repository/webdav |
| [frontend/](testing/frontend/)（6 篇） | 逐模块用例清单：path/utils/mime/retry/hasher/chunked |

### api/ — 接口契约

| 文档 | 内容 |
|---|---|
| [README.md](api/README.md) | 统一响应体、鉴权、分页、错误码表、HTTP 映射；`backend/api/openapi.yaml` |

## 社区与治理

| 文件 | 内容 |
|---|---|
| [CONTRIBUTING.md](../CONTRIBUTING.md) | 开发环境、代码规范摘要、提交与 PR 流程、CI 自检清单 |
| [SECURITY.md](../SECURITY.md) | 安全政策：漏洞私密上报、响应时效、部署方自查清单 |
| [CODE_OF_CONDUCT.md](../CODE_OF_CONDUCT.md) | 贡献者行为准则（Contributor Covenant 2.1） |
| [.github/workflows/ci.yml](../.github/workflows/ci.yml) | CI 门禁：后端 build/vet/test/race、前端 tsc/vitest/build/lint、office tsc、协作集成测试、ui-e2e（Playwright `ui-data-closure.spec.ts`） |

## 其他长期文档

- [CHANGELOG.md](CHANGELOG.md)：**变更记录 / 历史修复轮次**（逐轮记录，含部署注意事项）。各文档覆盖"当前状态"，CHANGELOG 覆盖"演进过程"。
- 子项目 README：[backend/README.md](../backend/README.md) · [frontend/README.md](../frontend/README.md) · [mobile/README.md](../mobile/README.md) · [office/README.md](../office/README.md)
- 说明：架构与行为细节以 `docs/` 为准；子项目 README 仅保留快速启动入口。

## 文档约定

- 每篇文档只描述**当前代码状态**，涉及取舍时在文中标注"已知注意点"。
- 引用代码位置统一写 `路径:行号`（如 `internal/service/auth_service.go:620`），便于校对；代码演进后可能偏移。
- 若文档与代码冲突，以代码为准，并欢迎直接修正文档。
