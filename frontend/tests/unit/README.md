# 单元测试目录（Vitest + jsdom）

- 运行：`pnpm test`（`vitest run`）；覆盖率：`pnpm test:coverage`
- 用例文件：`tests/unit/**/*.test.ts`，共 26 个文件
- 断言库：Vitest（`describe` / `it` / `expect` / `vi`）
- 环境：jsdom；Material Web 组件在 jsdom 下会打印 Lit dev-mode 警告，属正常现象
- 门禁：`pnpm run check` 会依次执行 tsc ×2、ESLint、i18n、架构分层与本项目录下的单测

## 与相邻测试目录的分工

| 目录 | 框架 / 环境 | 需要真实栈 | 命令 |
|---|---|---|---|
| `tests/unit/` | Vitest + jsdom | 否 | `pnpm test` |
| `tests/collab/` | Vitest + node（真实 WS / 真实票据） | 是（:8080 + :8200 + PG + Redis） | `pnpm test:collab` |
| `tests/e2e/` | Playwright + 系统 Chrome | 是（:3000 + :8080 + :8200） | `pnpm test:e2e:ui` |
| `tests/e2e/api/` | Node 原生 fetch（零依赖） | 是（:8080 + PG + Redis） | `pnpm test:e2e` |

> 注意 `SCLOUD_API` 在 `tests/collab/helpers/harness.ts` 与 `tests/e2e/api/harness.mjs`
> 中的语义不同（含 `/api/v1` 前缀 vs 基址）；写用例前先确认取的是哪一个。

@see `docs/testing/README.md`
