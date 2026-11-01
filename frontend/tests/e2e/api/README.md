# API 级端到端用例（tests/e2e/api）

从早期一次性探针（作者本地的 `_e2e/` 目录，未入库）迁移过来的**稳定不变量**用例。
跑在真实栈上（后端 + Postgres + Redis），用 HTTP 断言业务规则。

## 跑法

需要一套已启动的栈（仓库根 `scripts/start-stack.ps1` 可起全套，仅限本地开发），然后：

```bash
cd frontend
SCLOUD_E2E_ADMIN_USER=<管理员> SCLOUD_E2E_ADMIN_PASS=<口令> pnpm test:e2e
```

环境变量：

| 变量 | 默认 | 说明 |
|---|---|---|
| `SCLOUD_API_BASE` | `http://localhost:8080` | 后端**基址**（不含 `/api/v1`）；与 collab harness 的 `SCLOUD_API_PREFIX` 语义不同，勿混用 |
| `SCLOUD_E2E_ADMIN_USER` | `admin` | 管理员账号 |
| `SCLOUD_E2E_ADMIN_PASS` / `SCLOUD_BOOTSTRAP_PASSWORD` | 无（必填） | 管理员口令 |

## 与早期一次性探针的区别（迁移的目的）

1. **不硬编码账号**：只从环境变量取一个管理员，测试用户全部经 `POST /admin/users`
   现建（本环境 `enable_register=false`，自助注册不可用）。用户名带运行标识，可重复跑。
2. **不依赖本地路径**：不读 `local-dev/secrets/backend.env`、不连 `local-dev/runtime/pgsql`、不调 redis-cli。
3. **零第三方依赖**：Node 18+ 直接跑（用内置 fetch），不装 Playwright/测试框架。
4. **不进 CI**：要一套真实栈，CI 里只有 `collab` job 起得起。这是"排查时手动跑"的资产。

## 当前用例

| 文件 | 不变量 |
|---|---|
| `optimistic-lock.spec.mjs` | `PUT /files/content` 缺/过期 `baseUpdatedAt` 必须被拒（否则并发编辑静默互相覆盖） |
| `quota-reclaim.spec.mjs` | 上传→删除→清空回收站后 `usedBytes` 必须回落（否则"文件没了空间也没还"） |

加新用例：在 `api/` 下新建 `*.spec.mjs`，`run.mjs` 会自动收（按文件名排序执行）。
断言用 `harness.mjs` 导出的 `expect/suite`，结果自动汇总。

## 待补充

分享生命周期、回收站配额、权限矩阵、WebDAV、会话等不变量目前只有手动探针覆盖，
欢迎按上表格式补成 `*.spec.mjs`（用 `createUser()` 建号，勿硬编码账号）。

## 同目录还有一套浏览器端到端（Playwright）

`pnpm test:e2e:ui`（= `playwright test --config tests/e2e/playwright.config.ts`）：
`smoke.spec.ts`（冒烟）+ `seed-multitab.spec.ts`（K23 播种仲裁，真实浏览器多标签页）。

**浏览器二进制不下载**：`playwright install` 要访问 cdn.playwright.dev，离线/受限网络会
直接卡死。配置里用 `channel: 'chrome'` 直接驱动**系统已安装的 Chrome**（同 Chromium 内核，
BroadcastChannel / WebSocket / Yjs 行为一致），零下载；只有 Edge 就把 channel 改成 `'msedge'`。

这套原本是 Vite 模板残留（`@playwright/test` 没进 package.json、`webServer.command` 写的
`npm run dev` 而仓库用 pnpm、引用的文档不存在、还断言"欢迎回来"这类文案），
R21 已修好并真的跑通（3 passed）。

前置：后端 :8080、office :8200、前端 :3000 已启动（仓库根 `scripts/start-stack.ps1`），
且 `collab_a` 账号存在（见 `docs/testing/collab.md`）。配置**不**自动拉起前端 ——
整机栈由 start_stack 统一拉起，只让 Playwright 起 Vite 会得到"前端在、后端不在"的半成品。

## 踩过的坑

**块注释里不要写出"星号紧跟斜杠"**：`harness.mjs` 的头部注释里曾写了
`_e2e/round*/` 这样的路径，其中的 `*/` 提前闭合了块注释，把后面的 `import` 变成代码、
反引号错位 —— 报错位置（`{`）离真正原因隔了几十行，极难定位。
