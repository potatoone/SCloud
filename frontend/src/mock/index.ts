/**
 * Mock 拦截器 — 无后端时提供假数据。
 *
 * 原理：在应用启动前 monkey-patch window.fetch，
 * 匹配 URL + Method 的请求返回 mock 响应，未匹配的放行到真实网络。
 *
 * 启用条件：VITE_MOCK=1（在 .env.local 中设置）
 */

import type { ApiResult } from '@/types/api'
import type { User } from '@/types/user'

const MOCK_USER: User = {
  id: 'mock-user-001',
  username: 'admin',
  nickname: '管理员',
  email: 'admin@scloud.local',
  avatar: null,
  role: 'admin',
  quotaBytes: 100 * 1024 * 1024 * 1024, // 100GB
  usedBytes: 15 * 1024 * 1024 * 1024,   // 15GB
  groups: [{ id: 'g1', name: 'administrators' }],
}

const MOCK_FILES = [
  { id: '1', name: '文档', path: '/文档', parentPath: '/', type: 'dir', size: 0, mime: 'inode/directory', ext: '', ownerId: 'u1', ownerName: 'admin', storageId: 'local', createdAt: '2026-07-20T10:00:00Z', updatedAt: '2026-07-20T10:00:00Z', perms: 7, hasThumb: false },
  { id: '2', name: '图片', path: '/图片', parentPath: '/', type: 'dir', size: 0, mime: 'inode/directory', ext: '', ownerId: 'u1', ownerName: 'admin', storageId: 'local', createdAt: '2026-07-19T14:30:00Z', updatedAt: '2026-07-19T14:30:00Z', perms: 7, hasThumb: false },
  { id: '3', name: '音乐', path: '/音乐', parentPath: '/', type: 'dir', size: 0, mime: 'inode/directory', ext: '', ownerId: 'u1', ownerName: 'admin', storageId: 'local', createdAt: '2026-07-18T09:15:00Z', updatedAt: '2026-07-18T09:15:00Z', perms: 7, hasThumb: false },
  { id: '4', name: '视频', path: '/视频', parentPath: '/', type: 'dir', size: 0, mime: 'inode/directory', ext: '', ownerId: 'u1', ownerName: 'admin', storageId: 'local', createdAt: '2026-07-17T20:00:00Z', updatedAt: '2026-07-17T20:00:00Z', perms: 7, hasThumb: false },
  { id: '5', name: 'README.md', path: '/README.md', parentPath: '/', type: 'file', size: 4096, mime: 'text/markdown', ext: 'md', ownerId: 'u1', ownerName: 'admin', storageId: 'local', createdAt: '2026-07-25T08:00:00Z', updatedAt: '2026-07-25T08:00:00Z', perms: 6, hasThumb: false },
  { id: '6', name: 'config.json', path: '/config.json', parentPath: '/', type: 'file', size: 2048, mime: 'application/json', ext: 'json', ownerId: 'u1', ownerName: 'admin', storageId: 'local', createdAt: '2026-07-24T16:45:00Z', updatedAt: '2026-07-24T16:45:00Z', perms: 6, hasThumb: false },
  { id: '7', name: 'avatar.png', path: '/avatar.png', parentPath: '/', type: 'file', size: 51200, mime: 'image/png', ext: 'png', ownerId: 'u1', ownerName: 'admin', storageId: 'local', createdAt: '2026-07-23T11:20:00Z', updatedAt: '2026-07-23T11:20:00Z', perms: 6, hasThumb: true },
  { id: '8', name: 'report.pdf', path: '/report.pdf', parentPath: '/', type: 'file', size: 1048576, mime: 'application/pdf', ext: 'pdf', ownerId: 'u1', ownerName: 'admin', storageId: 'local', createdAt: '2026-07-22T13:10:00Z', updatedAt: '2026-07-22T13:10:00Z', perms: 6, hasThumb: false },
]


const MOCK_SHARES = [
  { id: 's1', token: 'abc123', path: '/README.md', createdAt: '2026-07-25T08:00:00Z', expiresAt: null, downloads: 3, views: 12 },
  { id: 's2', token: 'def456', path: '/report.pdf', createdAt: '2026-07-24T10:00:00Z', expiresAt: '2026-08-01T00:00:00Z', downloads: 1, views: 5 },
]

const MOCK_FAVORITES = MOCK_FILES.slice(0, 3).map(f => ({ ...f, favoritedAt: '2026-07-20T00:00:00Z' }))
const MOCK_RECENT = MOCK_FILES.slice(2, 7).map(f => ({ ...f, accessedAt: '2026-07-25T12:00:00Z' }))
const MOCK_TRASH = [
  { name: 'old-backup.zip', path: '/old-backup.zip', isDir: false, size: 52428800, mime: 'application/zip', mtime: '2026-07-10T00:00:00Z', deletedAt: '2026-07-15T00:00:00Z' },
]


// ============================================================
// 路由匹配
// ============================================================

type MockResult = { status: number; data: unknown } | { rawResponse: Response }
type MockHandler = (url: URL, init: RequestInit) => MockResult | null | Promise<MockResult | null>

function ok<T>(data: T): { status: number; data: unknown } {
  return { status: 200, data: { code: 0, message: 'ok', data } as ApiResult<T> }
}

function err(code: number, message: string): { status: number; data: unknown } {
  return { status: 200, data: { code, message, data: null } as ApiResult<unknown> }
}





const handlers: MockHandler[] = [
  // --- 认证 ---
  (url, init) => {
    if (url.pathname.endsWith('/auth/login') && init.method === 'POST') {
      const body = JSON.parse(init.body as string)
      if (body.username === 'admin' && body.password === 'admin') {
        return ok({ user: MOCK_USER })
      }
      return err(1002, '用户名或密码错误')
    }
    return null
  },
  (url, init) => {
    // 锁屏 PIN 解锁（演示环境：任意 4-8 位数字均可解锁）
    if (url.pathname.endsWith('/auth/unlock') && init.method === 'POST') {
      const body = JSON.parse(init.body as string) as { pin?: string }
      if (body.pin && /^\d{4,8}$/.test(body.pin)) {
        return ok({ user: MOCK_USER })
      }
      return err(1003, 'PIN码错误')
    }
    return null
  },
  (url) => {
    if (url.pathname.endsWith('/auth/me')) {
      return ok({ user: MOCK_USER })
    }
    return null
  },
  (url, init) => {
    if (url.pathname.endsWith('/auth/logout') && init.method === 'POST') {
      return ok(null)
    }
    return null
  },
  (url, init) => {
    if (url.pathname.endsWith('/auth/register') && init.method === 'POST') {
      return ok({ user: MOCK_USER })
    }
    return null
  },
  (url, init) => {
    if (url.pathname.endsWith('/auth/refresh') && init.method === 'POST') {
      return ok(null)
    }
    return null
  },

  // --- 文件列表 ---
  (url) => {
    const p = url.pathname
    if ((p.endsWith('/files') || p.endsWith('/files/list') || p.includes('/files/list')) && !p.includes('/files/recent') && !p.includes('/files/search') && !p.includes('/files/tree') && !p.includes('/files/acl') && !p.includes('/files/properties')) {
      const dir = url.searchParams.get('path') || '/'
      return ok({ items: MOCK_FILES, total: MOCK_FILES.length, path: dir })
    }
    return null
  },
  // --- 目录树 ---
  (url) => {
    if (url.pathname.includes('/files/tree')) {
      return ok(MOCK_FILES.filter(f => f.type === 'dir').map(f => ({ id: f.id, name: f.name, path: f.path, type: f.type, hasChildren: false })))
    }
    return null
  },
  // --- 文件属性 ---
  (url) => {
    if (url.pathname.includes('/files/properties')) {
      return ok({ childCount: 5, totalSize: 0, createdAt: '2026-07-20T10:00:00Z', ownerName: 'admin', storageType: 'local', size: 4096 })
    }
    return null
  },
  // --- 文本内容：读取与保存（编辑器用） ---
  (url, init) => {
    if (url.pathname.endsWith('/files/content') && (!init.method || init.method === 'GET')) {
      return ok({
        content: '# SCloud 演示文件\n\n这是 Mock 环境下的示例文件内容。\n可以在此编辑并保存（演示环境保存为模拟成功）。\n',
        updatedAt: '2026-07-25T08:00:00Z',
      })
    }
    if (url.pathname.endsWith('/files/content') && init.method === 'PUT') {
      return ok({ updatedAt: new Date().toISOString() })
    }
    return null
  },
  // --- 媒体票据（图片/视频/docx/pdf 预览共用） ---
  (url) => {
    if (url.pathname.endsWith('/files/media-ticket')) {
      return ok({ ticket: 'mock-ticket', expiresAt: Date.now() + 3600_000 })
    }
    return null
  },
  // --- 预览流：演示环境返回 public 下的测试 docx，供编辑器文档预览验证 ---
  async (url) => {
    if (url.pathname.endsWith('/preview')) {
      try {
        const res = await originalFetch.call(window, '/editor-test.docx')
        if (!res.ok) return null
        return {
          rawResponse: new Response(await res.arrayBuffer(), {
            status: 200,
            headers: { 'Content-Type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
          }),
        }
      } catch {
        return null
      }
    }
    return null
  },
  (url, init) => {
    if (url.pathname.endsWith('/files/mkdir') && init.method === 'POST') {
      return ok(null)
    }
    return null
  },
  (url, init) => {
    if (url.pathname.endsWith('/files/copy') && init.method === 'POST') {
      return ok(null)
    }
    return null
  },
  (url, init) => {
    if (url.pathname.endsWith('/files/move') && init.method === 'POST') {
      return ok(null)
    }
    return null
  },
  (url, init) => {
    if (url.pathname.includes('/files/delete') && init.method === 'POST') {
      return ok(null)
    }
    return null
  },
  (url, init) => {
    if (url.pathname.includes('/files/rename') && init.method === 'POST') {
      return ok(null)
    }
    return null
  },


  // --- 收藏 ---
  (url) => {
    if (url.pathname.endsWith('/favorites')) {
      return ok({ items: MOCK_FAVORITES })
    }
    return null
  },

  // --- 最近 ---
  (url) => {
    if (url.pathname.endsWith('/recent')) {
      return ok({ items: MOCK_RECENT })
    }
    return null
  },

  // --- 回收站 ---
  (url) => {
    if (url.pathname.endsWith('/trash')) {
      return ok({ items: MOCK_TRASH })
    }
    return null
  },

  // --- 分享 ---
  (url) => {
    if (url.pathname.endsWith('/shares')) {
      return ok({ items: MOCK_SHARES })
    }
    return null
  },

  // --- 搜索 ---
  (url) => {
    if (url.pathname.endsWith('/search')) {
      const q = url.searchParams.get('q') || ''
      const results = MOCK_FILES.filter(f => f.name.includes(q))
      return ok({ items: results })
    }
    return null
  },

  // --- 管理 ---
  (url) => {
    if (url.pathname.endsWith('/admin/stats') || url.pathname.endsWith('/admin/stats/summary')) {
      return ok({
        totalUsers: 42,
        activeUsers: 18,
        totalFiles: 1024,
        totalUsedBytes: 536870912000,
        recycleCount: 23,
        activeShares: 56,
      })
    }
    return null
  },
  (url) => {
    if (url.pathname.includes('/admin/users')) {
      return ok({
        items: [
          { id: 'u1', username: 'admin', nickname: '管理员', email: 'admin@scloud.local', role: 'admin', quotaBytes: 107374182400, usedBytes: 16106127360, groups: [], status: 'active' },
          { id: 'u2', username: 'zhang', nickname: '张三', email: 'zhang@scloud.local', role: 'user', quotaBytes: 53687091200, usedBytes: 5368709120, groups: [{ id: 'g2', name: 'users' }], status: 'active' },
        ],
      })
    }
    return null
  },
  (url) => {
    if (url.pathname.includes('/admin/groups')) {
      return ok({
        items: [
          { id: 'g1', name: 'administrators', description: '系统管理员', memberCount: 2, permissions: ['*'] },
          { id: 'g2', name: 'users', description: '普通用户', memberCount: 40, permissions: ['files:read', 'files:write'] },
        ],
      })
    }
    return null
  },
  (url) => {
    if (url.pathname.includes('/admin/storage')) {
      return ok({
        backends: [
          { id: 'local', name: '本地存储', type: 'local', path: '/data/storage', enabled: true, usedBytes: 536870912000, totalBytes: 1099511627776 },
        ],
      })
    }
    return null
  },
  (url) => {
    if (url.pathname.includes('/admin/scanner/status')) {
      return ok({ enabled: true, online: true, scanners: [{ name: 'recycle', lastRun: '2026-07-25T06:00:00Z', duration: '2.3s', success: true, running: false }] })
    }
    return null
  },
  (url) => {
    if (url.pathname.includes('/admin/stats-daemon/status')) {
      return ok({ enabled: true, online: true, collectors: [{ name: 'user', lastRun: '2026-07-25T05:00:00Z', duration: '1.2s', success: true, running: false }] })
    }
    return null
  },
  (url) => {
    if (url.pathname.includes('/admin/indexer/status')) {
      return ok({ enabled: true, online: true })
    }
    return null
  },
  (url) => {
    if (url.pathname.includes('/admin/org-sync/config')) {
      return ok({ enabled: false, provider: 'ldap', config: {} })
    }
    return null
  },

  // --- 设置 ---
  (url) => {
    if (url.pathname.endsWith('/settings') || url.pathname.includes('/settings')) {
      return ok({
        siteName: 'SCloud',
        allowRegister: true,
        defaultQuota: '53687091200',
        maxUploadSize: '524288000',
      })
    }
    return null
  },
]

// ============================================================
// 安装 mock
// ============================================================

const originalFetch = window.fetch

export function installMock(): void {
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string'
      ? new URL(input, window.location.origin)
      : input instanceof URL
        ? input
        : new URL(input.url, window.location.origin)

    const method = (init?.method || 'GET').toUpperCase()

    // 尝试匹配 mock 路由
    for (const handler of handlers) {
      const result = await handler(url, init || {})
      if (result) {
        // 二进制/自定义响应直接返回
        if ('rawResponse' in result) {
          return result.rawResponse
        }
        // 模拟网络延迟
        await new Promise(resolve => setTimeout(resolve, 150))
        return new Response(JSON.stringify(result.data), {
          status: result.status,
          headers: { 'Content-Type': 'application/json' },
        })
      }
    }

    // 未匹配 — 放行到真实网络
    console.warn(`[Mock] No handler for ${method} ${url.pathname}, falling through to network`)
    return originalFetch.call(window, input, init)
  }

  console.log('%c[Mock] Mock mode enabled — using fake data', 'color: #4caf50; font-weight: bold')
}
