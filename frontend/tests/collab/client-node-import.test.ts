/**
 * CG-01 回归：src/lib/api/client.ts 必须能在 Node（无 window）环境导入。
 *
 * 背景：`pnpm test:collab` 使用 vitest.collab.config.ts 的 node 环境，
 * 而 client.ts 模块顶层曾无条件读取 `window.location.*` 计算 directFallbackPrefix，
 * 导致 tests/collab/swd-poison.test.ts 在导入阶段整体崩溃（ReferenceError）。
 * CI 因设置了 VITE_DIRECT_API_URL 恰好绕过该分支，故此前未被发现。
 *
 * 本用例只验证「模块级求值无浏览器全局依赖」，不发起任何网络请求。
 */
import { describe, expect, it } from 'vitest'

describe('CG-01 client.ts 模块级副作用', () => {
  it('无 window 的 Node 环境下导入不抛错且导出可用', async () => {
    expect(typeof (globalThis as { window?: unknown }).window).toBe('undefined')
    const mod = await import('@/lib/api/client')
    expect(typeof mod.get).toBe('function')
    expect(typeof mod.requestBlob).toBe('function')
  })
})
