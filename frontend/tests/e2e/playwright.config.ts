import { defineConfig } from '@playwright/test'

/**
 * Playwright E2E 测试配置。
 *
 * 运行：
 *   pnpm exec playwright test              # 全部用例
 *   pnpm exec playwright test --headed     # 有头模式（调试用）
 *
 * 浏览器来源（重要）：
 *   本项目的浏览器端到端**不下载** Playwright 自带的 chromium —— `playwright install`
 *   需要访问 cdn.playwright.dev，在离线/受限网络里会直接卡死。这里改用
 *   `channel: 'chrome'`，直接驱动系统里已安装的 Google Chrome（同 Chromium 内核，
 *   BroadcastChannel / WebSocket / Yjs 行为一致），零下载。
 *   若机器上只有 Edge，把 channel 改成 'msedge' 即可。
 *
 * 前置：后端 :8080、office :8200、前端 :3000 已启动（见仓库根 scripts/start-stack.ps1）。
 * 本配置**不**自动拉起前端（见下方 webServer）。
 */
export default defineConfig({
  testDir: './',
  // 只收 TS 用例：同目录下的 api/*.spec.mjs 是 Node 直跑的 API 用例
  // （由 `pnpm test:e2e` 执行），Playwright 默认的 testMatch 会把它们也收进来，
  // 而它们在 import 期就会连后端执行断言，混跑只会互相污染。
  testMatch: '**/*.spec.ts',
  fullyParallel: false, // 协作类用例要按确定顺序抢同一房间，禁止并行互相干扰
  forbidOnly: !!process.env.CI,
  workers: 1,
  reporter: 'list',
  timeout: 60_000,
  use: {
    baseURL: process.env.PLAYWRIGHT_BASE_URL || 'http://localhost:3000',
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
  },
  projects: [
    {
      name: 'chromium',
      use: {
        // 用系统 Chrome，避免下载浏览器二进制
        channel: 'chrome',
      },
    },
  ],
  // 不自动起前端：整机栈由 scripts/start-stack.ps1 统一拉起（后端/office/DB 也得在），
  // 让 Playwright 只起 Vite 会得到一个"前端在、后端不在"的半成品环境。
  // webServer: { command: 'pnpm dev', url: 'http://localhost:3000', reuseExistingServer: true },
})
