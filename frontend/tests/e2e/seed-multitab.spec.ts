import { test, expect } from '@playwright/test'

import {
  USER_A,
  buildSxl,
  login,
  mkdir,
  uploadFile,
} from '../collab/helpers/harness'

/**
 * 播种仲裁（K23）在**真实浏览器**里的验证 —— 补的是 Node 侧测不到的那一块。
 *
 * tests/collab 的 seed-arbitration.test.ts 用的是 `disableBc: true` 的
 * y-websocket provider：它刻意关掉了跨标签页 BroadcastChannel，为的是让 Node 里
 * 测到的确实是"服务端中继"。但真实浏览器里两个标签页会**先**通过 BC 直连同域
 * 文档，那条路径此前从未被验证过。
 *
 * 所以这里必须用**同一个 browser context 的两个 page**：
 *   - 同一 context ⇒ 共享 Cookie（第二个标签页免登录）+ 共享 BroadcastChannel
 *     （同 origin 同 profile，BC 才会真的互通）；
 *   - 用两个独立 context 会得到"两套互不干扰的客户端"，BC 根本不参与，
 *     那就退化成 Node 用例已经在测的东西了。
 *
 * 前置：后端 :8080、office :8200、前端 :3000 已启动，且 collab_a 账号存在
 * （见 docs/testing/collab.md 的建号步骤）。
 */
const RUN = Date.now().toString(36)

test.describe('播种仲裁（K23）· 真实浏览器多标签页', () => {
  test('两个标签页同时打开同一协作文档，初始内容只播种一份', async ({ browser }) => {
    // ---- 造数据：全新文件 ⇒ 全新房间 ⇒ 首次打开必然触发播种 ----
    const s = await login(USER_A.username, USER_A.password)
    const dir = await mkdir(s, '/home/' + USER_A.username, 'e2e-multitab-' + RUN)
    const bytes = await buildSxl('多标签播种')
    const path = await uploadFile(s, dir, `seed-${RUN}.sxl`, bytes)
    const editorUrl = '/editor' + path
    console.log('  editor url =', editorUrl)

    const ctx = await browser.newContext()

    // 第一个标签页：走 UI 登录
    const p1 = await ctx.newPage()
    await p1.goto('/login')
    await p1.getByLabel('用户名').fill(USER_A.username)
    await p1.getByLabel('密码').fill(USER_A.password)
    await p1.getByRole('button', { name: /登录/ }).click()
    await p1.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 20_000 })

    // 第二个标签页：同 context，已带登录态，且 BC 与第一个标签页互通
    const p2 = await ctx.newPage()

    // 同时打开同一文档 —— 这是修复前完全靠运气的一步
    await Promise.all([p1.goto(editorUrl), p2.goto(editorUrl)])

    // 等协作握手 + 播种 + 同步完成
    await p1.waitForTimeout(8000)

    const t1 = await p1.evaluate(() => document.body.innerText)
    const t2 = await p2.evaluate(() => document.body.innerText)

    // 两个标签页都真的进到了协作房间（不是空白页/报错页）
    expect(t1.length).toBeGreaterThan(0)
    expect(t2.length).toBeGreaterThan(0)
    expect(t1).toContain('协作中')
    expect(t2).toContain('协作中')

    // 两个标签页看到的是**同一份**内容（收敛，而不是各自为政）
    expect(t1).toBe(t2)

    // 核心断言：初始内容只被播种了一份。
    // 表格状态栏的"非空计数"是播种结果的直接读数：种子内容只有 1 个非空单元格，
    // 若两个标签页各自播了一遍（K23 修复前的竞态），这里会变成 2（或冒出重复 Sheet）。
    const nonEmpty = (t: string) => {
      const m = /非空计数\s*(\d+)/.exec(t)
      return m ? Number(m[1]) : null
    }
    expect(nonEmpty(t1), '标签页1 非空计数').toBe(1)
    expect(nonEmpty(t2), '标签页2 非空计数').toBe(1)

    // 没有出现重复的工作表（双份播种常见的另一种表现：Sheet1 与 Sheet1(1)）
    expect(t1.match(/Sheet1/g)?.length ?? 0).toBe(1)

    await ctx.close()
  })
})
