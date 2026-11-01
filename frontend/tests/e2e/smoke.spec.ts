import { expect, test } from '@playwright/test'

/**
 * 前端冒烟测试。
 *
 * 只断言"页面能起来、登录表单可用"这类**不会因为改文案就红**的东西 ——
 * 这里原本是 Vite 模板留下的一条断言（找 `h2` 里含"欢迎回来"），
 * 与本项目的实际 UI 无关，纯粹是模板残留，已删除。
 *
 * 浏览器来源见 playwright.config.ts：用系统 Chrome，不下载 Playwright 的 chromium。
 */
test.describe('冒烟测试', () => {
  test('首页能正常加载', async ({ page }) => {
    await page.goto('/')
    await expect(page.locator('body')).toBeVisible()
  })

  test('登录页表单可用', async ({ page }) => {
    await page.goto('/login')
    await expect(page.getByLabel('用户名')).toBeVisible()
    await expect(page.getByLabel('密码')).toBeVisible()
    await expect(page.getByRole('button', { name: /登录/ })).toBeVisible()
  })
})
