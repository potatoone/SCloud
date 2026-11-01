import { defineConfig } from 'vitest/config'
import { resolve } from 'path'

/**
 * 协作测试台配置（协议级多用户）。
 *
 * 与 `vitest.config.ts`（单元测试，jsdom）分开：本套用例**不打浏览器**，
 * 而是用真实的 y-websocket 客户端连 office 服务、真实票据走主后端，
 * 在 node 环境里断言同步内容、席位、拒写与快照回填。确定性强、可重复执行。
 *
 * 用法（需先起后端 :8080 与 office :8200，见 start.bat）：
 * ```bash
 * npx vitest run --config vitest.collab.config.ts
 * ```
 *
 * `fileParallelism: false`：协作房间是"最后一人断开后延迟销毁"（office 侧
 * 30s 空闲回收），同一文件若被两个用例并行使用会互相看到对方的房间状态，
 * 断言就不确定了。串行执行换来确定性。
 *
 * 账号：默认用 `collab_a` / `collab_b` 两个一次性管理员（可用环境变量覆盖），
 * 创建方式见 docs/testing/collab.md。
 */
export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/collab/**/*.test.ts'],
    globals: true,
    watch: false,
    // 涉及真实 WS 往返 + 首轮 sync 抖动 + 房间回收，比单元测试宽裕
    testTimeout: 30_000,
    hookTimeout: 60_000,
    fileParallelism: false,
  },
  resolve: {
    alias: {
      '@': resolve(__dirname, 'src'),
    },
  },
})
