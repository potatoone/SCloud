import { defineConfig } from 'vitest/config'
import { resolve } from 'path'

/**
 * Vitest 配置。
 *
 * - 使用 jsdom 环境提供 DOM API（document、FileReader 等）。
 * - 复用 @ 别名（与 vite.config.ts 对齐）。
 * - crypto.subtle 在 Node 20+ 内置可用。
 */
export default defineConfig({
  test: {
    environment: 'jsdom',
    include: ['tests/unit/**/*.test.ts'],
    globals: true,
    // 禁用 watch，CI 友好；`npx vitest` 仍可进入 watch
    watch: false,
    // mock 实际文件系统相关行为时排除源码
    server: {
      deps: {
        inline: [],
      },
    },
  },
  resolve: {
    alias: {
      '@': resolve(__dirname, 'src'),
    },
  },
})
