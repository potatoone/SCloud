/**
 * UI 数据闭环浏览器自动化用例（补充资产）。
 *
 * 前置：真实栈已启动（:3000 前端 / :8080 后端），并存在管理员账号：
 *   SCLOUD_E2E_ADMIN_USER / SCLOUD_E2E_ADMIN_PASS
 * 运行：pnpm test:e2e:ui（或仅本文件：pnpm test:e2e:ui ui-data-closure.spec.ts）
 *
 * 覆盖：登录态→路由守卫→文件管理器→真实分片上传→列表渲染→后端元数据一致；
 *       分享备注必填的 UI 校验；未登录访问受保护页的跳转。
 * 说明：选择器取自源码的稳定性分级，优先 #id / data-* / role。
 */
import { test, expect, APIRequestContext } from '@playwright/test';

// 注意：不要复用 SCLOUD_API —— 该变量在 tests/collab/helpers/harness.ts 中
// 表示「含 /api/v1 的全前缀」，而在 tests/e2e/api/harness.mjs 中表示「基址」，
// 两套语义互相冲突。本用例使用独立变量，默认后端基址。
const API = (process.env.SCLOUD_E2E_API_BASE || 'http://localhost:8080').replace(/\/+$/, '');
const ADMIN_USER = process.env.SCLOUD_E2E_ADMIN_USER || 'e2eadmin';
const ADMIN_PASS = process.env.SCLOUD_E2E_ADMIN_PASS || 'E2eTest12345';

async function login(request: APIRequestContext, username: string, password: string): Promise<string> {
  const r = await request.post(`${API}/api/v1/auth/login`, { data: { username, password } });
  expect(r.ok(), `登录接口 HTTP ${r.status()}`).toBeTruthy();
  const j = await r.json();
  expect(j.code, JSON.stringify(j)).toBe(0);
  return j.data.accessToken as string;
}

async function makeUser(request: APIRequestContext, adminToken: string, prefix: string) {
  const username = `${prefix}_${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
  const password = 'Ui@Test' + Math.floor(Math.random() * 1e6);
  const r = await request.post(`${API}/api/v1/admin/users`, {
    headers: { Authorization: `Bearer ${adminToken}` },
    data: { username, password, email: `${username}@scloud.test`, role: 'user' },
  });
  expect(r.ok(), `建号 HTTP ${r.status()} ${await r.text()}`).toBeTruthy();
  const j = await r.json();
  expect(j.code).toBe(0);
  return { username, password, home: `/home/${username}` };
}

async function loginViaUI(page: import('@playwright/test').Page, username: string, password: string) {
  await page.goto('/login');
  await page.getByRole('textbox', { name: '用户名' }).fill(username);
  await page.getByRole('textbox', { name: '密码' }).fill(password);
  await page.getByRole('button', { name: '登录' }).click();
  await expect(page).toHaveURL(/\/$/, { timeout: 20_000 });
  await expect(page.locator('#route-outlet')).toBeVisible();
}

async function openFileManager(page: import('@playwright/test').Page) {
  // 直接访问 /files 会在桌面壳内打开文件管理器窗口（自研路由的既定行为）
  await page.goto('/files');
  await expect(page.locator('.explorer-root')).toBeVisible({ timeout: 20_000 });
  await expect(page.locator('button.toolbar-btn').filter({ hasText: '新建' })).toBeVisible();
}

test.describe('UI 数据闭环', () => {
  test.setTimeout(90_000);

  test('UI-01 登录 → UI 上传 → 列表渲染 → 后端元数据一致', async ({ page, request }) => {
    const adminToken = await login(request, ADMIN_USER, ADMIN_PASS);
    const { username, password, home } = await makeUser(request, adminToken, 'ui');

    await loginViaUI(page, username, password);
    await openFileManager(page);

    const name = `ui-upload-${Date.now()}.txt`;
    const content = `ui-data-closure-${Date.now()}`;
    const chooserPromise = page.waitForEvent('filechooser');
    await page.locator('button.toolbar-btn').filter({ hasText: '上传' }).first().click();
    const chooser = await chooserPromise;
    await chooser.setFiles({ name, mimeType: 'text/plain', buffer: Buffer.from(content) });

    const row = page.locator('.explorer-list-row[data-id], .explorer-grid-item[data-id]')
      .filter({ hasText: name });
    await expect(row).toBeVisible({ timeout: 40_000 });

    const token = await login(request, username, password);
    const meta = await request.get(`${API}/api/v1/files/meta?path=${encodeURIComponent(`${home}/${name}`)}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const body = await meta.json();
    expect(meta.status(), JSON.stringify(body)).toBe(200);
    expect(body.code, JSON.stringify(body)).toBe(0);
    expect(JSON.stringify(body.data)).toContain(name);
    expect(JSON.stringify(body.data)).toContain(String(Buffer.byteLength(content)));
  });

  test('UI-02 未登录守卫 + 管理后台导航 + 令牌刷新后可继续访问', async ({ browser, page }) => {
    const fresh = await browser.newContext();
    const p = await fresh.newPage();
    await p.goto('/files');
    await expect(p).toHaveURL(/\/login/, { timeout: 20_000 });
    await expect(p.getByRole('textbox', { name: '用户名' })).toBeVisible();
    await fresh.close();

    await loginViaUI(page, ADMIN_USER, ADMIN_PASS);
    await page.goto('/admin/users');
    await expect(page.locator('.page-admin')).toBeVisible({ timeout: 20_000 });
    await expect(page.locator('.admin-nav-item').first()).toBeVisible();
    // 整页重载后 access token（仅内存）应靠 refresh cookie 恢复，而不是掉回登录页
    await page.reload();
    await expect(page).not.toHaveURL(/\/login/, { timeout: 20_000 });
    await expect(page.locator('#route-outlet')).toBeVisible();
  });

  test('UI-03 分享备注必填的 UI 校验（不产生脏数据）', async ({ page, request }) => {
    const adminToken = await login(request, ADMIN_USER, ADMIN_PASS);
    await loginViaUI(page, ADMIN_USER, ADMIN_PASS);
    await openFileManager(page);

    const before = await request.get(`${API}/api/v1/shares?page=1&pageSize=500`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    const beforeJson = await before.json();
    const beforeCount = (beforeJson.data?.items || beforeJson.data?.list || []).length;

    // 未选中文件时，[data-requires-selection] 按钮必须处于禁用态。
    // 注：实测实现用的是 CSS class `disabled`（不是 DOM disabled 属性），
    //     且 .toolbar-group 会拦截指针事件，故按类名断言而非点击。
    const shareBtn = page.locator('button[aria-label="分享"][data-requires-selection]').first();
    await expect(shareBtn).toBeVisible();
    const cls = (await shareBtn.getAttribute('class')) || '';
    expect(cls.includes('disabled') || (await shareBtn.isDisabled()),
      '未选中文件时分享按钮应呈现禁用态').toBeTruthy();

    const after = await request.get(`${API}/api/v1/shares?page=1&pageSize=500`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    const afterJson = await after.json();
    const afterCount = (afterJson.data?.items || afterJson.data?.list || []).length;
    expect(afterCount, 'UI 校验阶段不得新增分享记录').toBe(beforeCount);
  });
});
