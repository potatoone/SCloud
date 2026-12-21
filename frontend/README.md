# SCloud Web 前端

原生 TypeScript（strict，无 React/Vue）+ Vite 6 + Lit + `@material/web`（Material 3）的企业级私有云盘界面。

## 技术栈

| 类别 | 选型 |
|---|---|
| 构建 | Vite 6（`/api` 代理到 `:8080`，manualChunks 分包） |
| 语言 | 原生 TypeScript 5（strict，无 JSX/TSX） |
| UI | `@material/web` 2.5（M3 Web Components）+ Lit 3.3；图标 remixicon；字体本地 `@fontsource/roboto` |
| 路由 | 自研 History API 路由（`core/router.ts`，支持 `/files/*path`、守卫、清理栈） |
| 状态 | 自研 Observable Store（`createStore`/`createPersistedStore`，1s 节流落盘） |
| 上传 | 自研分片引擎（`lib/upload/*`：固定 5MB 分片、SHA-256、并发 3、重试 3 次；下载分片为 2MB，OPFS 边下边写仅用于下载） |
| i18n | 自研（zh-CN / en-US，动态 import 语言包） |
| 测试 | Vitest（jsdom）+ Playwright（E2E） |

## 快速开始

```bash
pnpm install
pnpm dev            # http://localhost:3000，/api 代理到后端 :8080
pnpm build          # 先跑完整门禁（pnpm run check），再 vite build → dist/
pnpm test           # vitest 单测
pnpm run check      # 只跑门禁，不构建
```

- **Mock 模式**（无后端调 UI）：`frontend/.env.local` 写 `VITE_MOCK=1`（内置演示账号 `admin/admin`），勿用于生产构建。

## 校验门禁

`pnpm build` 会先跑 `pnpm run check`，任何一项失败都不会产出 `dist/`。

| 命令 | 作用 |
|---|---|
| `pnpm run type-check` | 主 `tsconfig.json`（src + tests）类型检查 |
| `pnpm run type-check:node` | `tsconfig.node.json`：vite / vitest 配置的类型检查（此前完全未受保护） |
| `pnpm run type-check:strict` | `tsconfig.strict.json`：更严档位（**当前不计入门禁**，用于度量与增量改造，见文件内注释） |
| `pnpm run lint` | ESLint 10 扁平配置，`--max-warnings 0`（含根目录构建配置） |
| `pnpm run check:i18n` | `scripts/check-i18n.mjs`：语言包对称性、占位符一致性、源码 `t()` 的 key 是否都存在 |
| `pnpm run check:arch` | `scripts/check-arch.mjs`：分层依赖方向、import 环、跨两级相对导入 |
| `pnpm run test` | Vitest 单测 |

### 分层约定（`check-arch` 强制执行）

```
0 types          纯类型，无运行时依赖
1 infra          core / lib / stores / i18n —— 带内允许互相依赖
1 ui-primitive   components/md、components/ui、components/widgets（被 80+ 模块当原语用）
2 components     其余业务组件
3 pages          路由页面（只能被 app 层或页面自身静态引用，其余一律动态 import）
4 mock           演示数据旁路（运行时由 isMockDataEnabled() 守卫）
5 app            main.ts 等装配层，可引用任意层
```

新增模块时注意：低序号层不得引用高序号层；`import type` 不计入依赖图（编译后被擦除）。

### 新增文案的三步

1. 在 `src/i18n/locales/zh-CN.json` 与 `en-US.json` **同时**加 key（缺一侧 `check:i18n` 直接失败）；
2. 源码用 `t('命名空间.键名')`，不要拼中文（`scloud/no-hardcoded-ui-text` 会拦；规则对部分历史文件覆盖不全，改动相关文件时应顺手清理）；
3. 动态拼接的 key（如 `t(\`office.kind.${kind}\`)`）由脚本按静态前缀自动比对语言包；确实无法静态证明的，登记到 `scripts/i18n-dynamic-allowlist.json` 并写明理由。

## 环境变量（`frontend/.env*`，`VITE_` 前缀）

| 变量 | 说明 | 默认值 |
|------|------|--------|
| `VITE_API_URL` | 后端 API 地址（Vite proxy 目标） | `http://localhost:8080` |
| `VITE_API_PREFIX` | API 基础路径 | `/api/v1` |
| `VITE_DIRECT_API_URL` | 直连后端（开发调试，留空走同源代理） | — |
| `VITE_MOCK` | 启用接口 Mock | — |
| `VITE_DEFAULT_LOCALE` | 默认语言 | `zh-CN` |
| `VITE_APP_NAME` | 应用名称 | `SCloud` |
| `VITE_PUBLIC_URL` | 对外公开访问地址（如分享页链接/构建期 CSP connect-src 拼装） | — |
| `VITE_OFFICE_URL` | Office 协作服务连接地址（构建期 CSP/WS 源拼装） | — |

## 目录结构

```
frontend/
├── index.html              # HTML 入口（含 CSP meta）
├── vite.config.ts          # Vite 配置（alias / proxy / manualChunks）
├── public/                 # 静态资源（仅 editor-test.docx；壁纸为代码内纯色方案）
├── scripts/                # 门禁脚本（check-i18n.mjs / check-arch.mjs + i18n 豁免登记表）
├── tests/                  # vitest 单测（unit/）与 Playwright（e2e/）
└── src/
    ├── main.ts             # 入口：初始化 → 路由注册 → 守卫 → App Shell
    ├── core/               # router / store / lifecycle / auto-lock / 领域 API 组装
    ├── lib/                # api/*（HTTP client）、upload/*、utils、env、mock-mode
    ├── stores/             # 全局状态（auth/app/file/tree/ui/upload/music/i18n/…）
    ├── pages/              # 页面工厂（desktop / files / admin/×18 文件（16 子页+common+widgets）/ share-view / editor / …）
    ├── components/         # md.ts / ui.ts / app-shell / window-manager / file / topbar / widgets / office / upload / share / music / download
    ├── types/              # 冻结契约（permission / api / share / oauth）
    ├── i18n/ styles/ mock/ # 国际化 / 样式 / Mock
```

## 架构要点

- **无框架**：页面是返回 `HTMLElement` 的工厂函数，DOM API 构建；用户数据一律 `textContent`（防 XSS）。
- **冻结契约**：`src/types/*` 与后端 DTO/权限位一一对应（修改需双侧同步，见 docs/api/README.md）。
- **令牌驱动主题**：`--md-sys-color-*` CSS 变量 + `.dark` 深色模式；壁纸支持内置纯色与后端代理的 Bing 每日壁纸（后端不可用时回退纯色，不直连第三方）。
- **安全**：access token 仅内存；401 刷新去重；CSP meta（`default-src 'self'`）。

## 文档

- [前端架构](../docs/architecture/frontend.md)（目录 / 路由 / 状态 / API client / 上传引擎 / 构建）
- [API 约定](../docs/api/README.md) · [测试指南](../docs/testing/README.md) · [已知问题](../docs/operations/known-issues.md)
