# 前端 E2E 测试（Playwright）

> 运行方式：`pnpm test:e2e` / `pnpm test:e2e:ui`（= `playwright test --config tests/e2e/playwright.config.ts`）。
> 配置在 `frontend/tests/e2e/` 下，`frontend/` 根目录没有 `playwright.config.ts`，所以裸跑 `npx playwright test` 不会读到本项目配置。
> `channel: 'chrome'` 复用系统 Chrome，无需 `playwright install`；`webServer` 未启用，需先自行起后端（:8080）与前端 dev server（:3000），协作相关用例另需 office 服务（:8200）。

---

## 已有测试

**文件**：`frontend/tests/e2e/smoke.spec.ts`

| 用例 | 描述 | 状态 |
|---|---|---|
| 首页能正常加载 | 访问 `/` 后页面可渲染（未登录会跳转登录态） | ✅ 已有 |
| 登录页表单可用 | 用户名/密码输入框可定位 | ✅ 已有 |

**文件**：`frontend/tests/e2e/seed-multitab.spec.ts`

| 用例 | 描述 | 状态 |
|---|---|---|
| 多标签页播种仲裁 | 两个浏览器上下文同时打开同一自研文档，验证服务端仲裁不会让正文翻倍（K23） | ✅ 已有（需后端 + office） |

**API 级 E2E**：`frontend/tests/e2e/api/`（`run.mjs` / `harness.mjs` / `*.spec.mjs`），直接打 REST 接口验证契约，不需要浏览器；用法见 [api/README.md](../../frontend/tests/e2e/api/README.md)。

---

## 建议新增 E2E 测试

| 用例编号 | 测试文件 | 描述 |
|---|---|---|
| E2E-001 | `auth.spec.ts` | 未登录访问受保护路由 → 跳转 `/login?redirect=` |
| E2E-002 | `share.spec.ts` | 公开分享页 `/share/<token>` 免登录可浏览 |
| E2E-003 | `auth.spec.ts` | 正常登录流程 → 跳转桌面；登出 → 回登录页 |
| E2E-004 | `files.spec.ts` | 浏览文件列表、进入目录、返回上级 |
| E2E-005 | `files.spec.ts` | 新建目录、上传文件、删除文件 |
| E2E-006 | `share.spec.ts` | 创建分享链接（含备注必填）、访问分享页 |
| E2E-007 | `upload.spec.ts` | 分片上传文件 → 列表中出现 |
| E2E-008 | `search.spec.ts` | 搜索关键词 → 结果展示 |
| E2E-009 | `trash.spec.ts` | 删除到回收站 → 还原 |
| E2E-010 | `admin.spec.ts` | 管理员面板 → 用户管理 CRUD |
