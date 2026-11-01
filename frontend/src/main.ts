/**
 * SCloud — 应用入口。
 *
 * 职责：
 * 1. 导入全局样式 + Material Web 组件
 * 2. 初始化认证状态（尝试获取当前用户）
 * 3. 注册路由
 * 4. 挂载 App Shell
 * 5. 启动路由
 */

// ---- 全局错误捕获（必须在所有 import 之前注册）----
window.addEventListener('error', (e) => {
  // 静默 ResizeObserver loop 警告（浏览器已知无害警告，Material Web 组件常见）
  if (e.message?.includes('ResizeObserver loop')) return
  console.error('[SCloud] 未捕获错误:', e.error || e.message)
})
window.addEventListener('unhandledrejection', (e) => {
  console.error('[SCloud] 未处理的 Promise 拒绝:', e.reason)
})

// 禁用浏览器原生右键菜单 — 应用内所有右键均由自定义 ContextMenu 承接。
// 例外：输入类元素（编辑器 textarea / 表单）保留原生菜单，保证复制、粘贴、拼写检查可用。
window.addEventListener('contextmenu', (e) => {
  const target = e.target as HTMLElement | null
  if (target && target.closest('input, textarea, [contenteditable="true"]')) return
  e.preventDefault()
})
import '@/components/md'
// Roboto 本地化（替代 index.html 的 Google Fonts 外链）：仅打包常用字重，随构建产物发布
import '@fontsource/roboto/400.css'
import '@fontsource/roboto/500.css'
import '@fontsource/roboto/700.css'
import '@/styles/remixicon.css'
import '@/styles/app.css'

import { env } from '@/lib/env'
import { router } from '@/core/router'
import { registerVitePreloadErrorHandler } from '@/core/lazy-page'
import { auth, authStore } from '@/stores/auth-store'
import { setAccessToken, setApiErrorHook, ERR_CODE_NO_PERMISSION } from '@/lib/api/client'
import { toast } from '@/components/ui'
import { applyFullTheme, setGlobalTheme } from '@/stores/ui-store'
import { createAppShell, updateNavActive } from '@/components/app-shell'
import { authApi } from '@/core/auth-api'
import { authChannel } from '@/core/auth-channel'
import { isLocked, lockScreen, unlockScreen } from '@/core/session-lock'
import { apps } from '@/stores/app-store'
import { settingsApi } from '@/lib/api/settings'
import { systemSettings } from '@/stores/system-settings-store'
import { ROUTES, isPublicPath } from '@/lib/constants'

// 页面模块 — 全部路由懒加载（renderer 返回 Promise 与 PageRenderer 签名兼容），
// 首屏只加载 shell + 当前页，其余页面按需拆分为独立 chunk。
// login/register 统一走锁屏页（lockscreen.ts 内部根据路径区分模式）
// 旧的 login.ts / register.ts 保留为经典登录风格（管理后台可配置切换）
import { uploadScheduler } from '@/lib/upload/scheduler'
import { conflictGuard } from '@/lib/upload/conflict'
import { initI18n, t } from '@/stores/i18n-store'
import { initGlobalTooltip } from '@/lib/tooltip'
import { autoLock } from '@/core/auto-lock'
import { getPendingPath, setPendingPath } from '@/core/pending-path'

// ============================================================
// 初始化
// ============================================================

/** 是否已初始化路由 */
let routerInitialized = false

/** 内容容器（路由挂载点）— 模块级引用，供守卫中重建 Shell 使用 */
let contentContainer: HTMLDivElement | null = null

/** 当前 Shell 是否已挂载（含状态栏） */
let shellMounted = false

/** 创建并挂载 Shell（含状态栏），重复调用时先清理旧 Shell */
async function ensureShell(): Promise<void> {
  if (shellMounted || !contentContainer) return
  const app = document.getElementById('app')
  if (!app) return
  // 清除公开页的裸 wrapper（如果存在）
  app.innerHTML = ''
  const shell = await createAppShell(contentContainer)
  app.appendChild(shell)
  // 双 rAF 触发渐入动画：
  // 第一帧：shell 已在 DOM 中，添加 .scloud-shell-enter 设置 opacity:0
  // 第二帧：添加 .scloud-shell-enter-active 设置 opacity:1 + transition，浏览器渲染过渡
  requestAnimationFrame(() => {
    shell.classList.add('scloud-shell-enter')
    requestAnimationFrame(() => {
      shell.classList.add('scloud-shell-enter-active')
    })
  })
  // 动画结束后移除类，避免影响后续交互
  setTimeout(() => {
    shell.classList.remove('scloud-shell-enter')
    shell.classList.remove('scloud-shell-enter-active')
  }, 600)
  shellMounted = true
}

/**
 * 绑定跨标签页认证事件。
 *
 * 登录态（accessToken）只在内存里，各标签页互不知情：A 页退出登录后 B 页仍会
 * 显示已登录并继续操作，直到自己的 token 过期。这里收到事件后执行与本地操作
 * 等价的清理，使多标签页表现一致。
 */
function bindAuthChannel(): void {
  authChannel.subscribe((evt) => {
    switch (evt.type) {
      case 'logout':
        setAccessToken(null)
        auth.clear()
        window.location.href = ROUTES.login
        break
      case 'lock':
        // 本页已锁则不重复跳转；否则按同一路径上锁（不再广播，避免回环）。
        if (!isLocked()) {
          lockScreen(evt.redirect ?? window.location.pathname + window.location.search, false)
        }
        break
      case 'unlock':
        // 解锁后本页缺少用户信息（锁定期间跳过了 me 恢复），整页重载最稳妥。
        unlockScreen(false)
        window.location.reload()
        break
    }
  })
}

/** 初始化应用 */
async function initApp(): Promise<void> {
  // 全局自定义 tooltip（接管原生 title 悬浮提示）
  initGlobalTooltip()

  // 初始化 i18n（加载语言包，在任何组件渲染前完成）
  await initI18n()

  // 统一 403 提示：任何 API 返回"无操作权限"都给一致反馈。
  // 此前各页面自行 catch，有的静默失败、有的弹不同文案，用户无法判断是权限问题还是故障。
  setApiErrorHook((err) => {
    if (err.code === ERR_CODE_NO_PERMISSION || err.httpStatus === 403) {
      toast({ message: t('api.noPermission', { default: '你没有执行此操作的权限' }), type: 'error' })
    }
  })

  // Mock 模式：无后端时拦截 fetch 返回假数据（必须在任何 API 调用之前安装）
  if (env.mock) {
    const { installMock } = await import('@/mock')
    installMock()
  }

  // 应用主题
  applyFullTheme()

  // 公开页面不需要尝试获取当前用户（避免 401 循环）
  const currentPath = window.location.pathname
  // 锁定态下**不得**用 refresh cookie 恢复会话：那会在锁定期间重新拿到可用的
  // accessToken 与用户态，让"锁定后刷新/手输 URL 即可进入 /files"成为事实上的绕过。
  // 锁屏页需要展示的用户信息由 session-lock 保存的最小快照提供（不含凭据）。
  const locked = isLocked()
  if (!isPublicPath(currentPath) && !auth.user && !locked) {
    authStore.set({ loading: true })
    try {
      const result = await authApi.me()
      setAccessToken(result.accessToken)
      auth.setUser(result.user)
      // 加载自定义应用列表
      apps.load().catch(() => {})
      // 加载全局设置并应用主题
      // 使用公开设置端点：普通用户无法访问 admin-only 的 /admin/system/settings（403）
      try {
        const pub = await settingsApi.getPublic()
        // 公开设置（含编辑器限制）存入响应式 store，供 limits 等模块实时读取
        systemSettings.setAll(pub)
        setGlobalTheme(
          pub.THEME_MODE || 'light',
          pub.PRIMARY_COLOR || '',
          pub.SECONDARY_COLOR || '',
          pub.LOGO_URL || '',
          pub.BRAND_NAME || 'SCloud',
        )
        // 设置自动锁屏系统默认值
        const autoLockMin = parseInt(pub.AUTO_LOCK_MINUTES || '60', 10)
        autoLock.setSystemDefault(Number.isFinite(autoLockMin) ? autoLockMin : 60)
      } catch { /* 静默 */ }
    } catch {
      // 401 → 未登录,handle401 会重定向到登录页
      authStore.set({ loading: false })
      return
    } finally {
      authStore.set({ loading: false })
    }
  }

  // 启动自动锁屏（幂等，内部有 started 防重入）。
  // 放在 try 块之外：公开页/加载失败时也需要启动，登录/解锁成功路径会再次调用。
  autoLock.start()

  // 注册路由
  registerRoutes()

  // 跨标签页认证事件：登出 / 锁定 / 解锁同步到本标签页，
  // 避免"一个标签页已退出，另一个标签页还能继续操作"。
  bindAuthChannel()

  // 路由守卫：锁定时回到锁屏页；未登录时跳转登录页；已登录但 Shell 缺失时先创建 Shell
  router.beforeEach(async (ctx) => {
    // 公开页面不需要认证
    if (isPublicPath(ctx.path)) {
      return true
    }
    // 已锁定 → 无论 auth 状态如何都回锁屏页。
    // 这一条是锁屏有效性的关键：直接改地址栏、刷新、前进/后退都会经过守卫。
    if (isLocked()) {
      const redirect = encodeURIComponent(ctx.path + (ctx.query.toString() ? `?${ctx.query.toString()}` : ''))
      router.navigate(`${ROUTES.lockscreen}?redirect=${redirect}`)
      return false
    }
    // 未登录 → 跳转登录页
    if (!auth.isAuthenticated()) {
      const redirect = encodeURIComponent(ctx.path + (ctx.query.toString() ? `?${ctx.query.toString()}` : ''))
      window.location.href = `${ROUTES.login}?redirect=${redirect}`
      return false
    }
    // 已登录但 Shell 不存在（从公开页解锁/登录后首次进入）→ 先创建 Shell 再放行
    if (!shellMounted) {
      await ensureShell()
    }
    return true
  })

  // 内容容器（路由挂载点）
  contentContainer = document.createElement('div')
  contentContainer.id = 'route-outlet'
  contentContainer.style.cssText = 'flex:1;overflow:hidden;display:flex;flex-direction:column'

  // 已登录且非公开页 → 创建完整 App Shell（含状态栏）
  // 未登录或公开页 → 仅创建裸容器（无 Shell），守卫会在用户认证后补建 Shell
  const app = document.getElementById('app')
  if (app) {
    app.innerHTML = ''
    if (auth.isAuthenticated() && !isPublicPath(currentPath)) {
      // 已登录但访问的不是桌面 → 先切到桌面，桌面页会根据 pendingPath 打开对应窗口
      setPendingPath(
        currentPath !== ROUTES.desktop && currentPath !== ROUTES.home ? currentPath : null,
      )
      if (getPendingPath()) {
        window.history.replaceState({}, '', ROUTES.desktop)
      }
      await ensureShell()
    } else {
      // 公开页：直接挂载内容容器，无侧边栏
      const wrapper = document.createElement('div')
      wrapper.style.cssText = 'display:flex;min-height:100vh'
      wrapper.appendChild(contentContainer)
      app.appendChild(wrapper)
    }
  }

  // 挂载路由到内容容器
  router.mount(contentContainer)

  // 路由变化时更新导航高亮（navigate + popstate 均触发）
  router.afterEach(() => updateNavActive())

  routerInitialized = true

  // 启动上传调度器（监听 uploadStore，自动处理 queued 任务）
  // 先启动同名冲突守卫：queued 任务需通过前置检查（conflictChecked）后才会被调度
  conflictGuard.start()
  uploadScheduler.start()
}

/** 注册所有路由（页面 renderer 全部懒加载） */
function registerRoutes(): void {
  if (routerInitialized) return

  // 模块预加载失败兜底（P2-4）：dev 下 Vite 边请求边重建 optimizeDeps 会让
  // 动态 import 拿到失效 URL。路由渲染的 catch 已能重载恢复（见 core/router.ts），
  // 这里补上 modulepreload 失败这条独立路径。
  registerVitePreloadErrorHandler()

  // 公开页面 — 登录/注册统一使用锁屏界面（data-mode 区分模式）
  router.register(ROUTES.login, async () => (await import('@/pages/lockscreen')).createLockscreenPage())
  router.register(ROUTES.register, async () => (await import('@/pages/lockscreen')).createLockscreenPage())
  router.register('/setup', async () => (await import('@/pages/lockscreen')).createLockscreenPage())
  router.register(ROUTES.lockscreen, async () => (await import('@/pages/lockscreen')).createLockscreenPage())
  router.register('/oauth/success', async () => (await import('@/pages/oauth-result')).createOauthResultPage('success'))
  router.register('/oauth/error', async () => (await import('@/pages/oauth-result')).createOauthResultPage('error'))

  // 个人资料
  router.register('/profile', async () => (await import('@/pages/profile')).createProfilePage())

  // 需认证页面 — 桌面作为默认入口
  router.register(ROUTES.home, async () => (await import('@/pages/desktop')).createDesktopPage())
  router.register(ROUTES.files, async () =>
    (await import('@/pages/files')).createFilesPage({ path: '/files', params: { path: '/' }, query: new URLSearchParams() }))
  router.register('/files/*path', async (ctx) => (await import('@/pages/files')).createFilesPage(ctx))
  router.register(ROUTES.desktop, async () => (await import('@/pages/desktop')).createDesktopPage())
  router.register(ROUTES.favorites, async () => (await import('@/pages/favorites')).createFavoritesPage())
  router.register(ROUTES.recent, async () => (await import('@/pages/recent')).createRecentPage())
  router.register(ROUTES.trash, async () => (await import('@/pages/trash')).createTrashPage())
  router.register(ROUTES.shared, async () => (await import('@/pages/shared')).createSharedPage())
  router.register(ROUTES.sharedByMe, async () => (await import('@/pages/shared-by-me')).createSharedByMePage())
  router.register(ROUTES.myTeamSpaces, async () => (await import('@/pages/my-team-spaces')).createMyTeamSpacesPage())
  router.register(ROUTES.granted, async () => (await import('@/pages/granted')).createGrantedPage())
  router.register(ROUTES.search, async (ctx) => (await import('@/pages/search')).createSearchPage(ctx))
  router.register('/admin/*path', async (ctx) => (await import('@/pages/admin')).createAdminPage(ctx))
  router.register(ROUTES.admin, async () =>
    (await import('@/pages/admin')).createAdminPage({ path: '/admin', params: {}, query: new URLSearchParams() }))
  router.register('/editor/*path', async (ctx) => (await import('@/pages/editor')).createEditorPage(ctx))
  router.register('/share/:token', async (ctx) => (await import('@/pages/share-view')).createShareViewPage(ctx))
}

// 启动
initApp().catch((err) => {
  console.error('App init failed:', err)
  // 在页面上显示错误信息（帮助排查）
  // 错误详情用 textContent 写入，防止错误信息中的 HTML 被执行
  const app = document.getElementById('app')
  if (app) {
    const box = document.createElement('div')
    // 启动失败兜底页：此时样式表可能根本没加载，故颜色必须带字面回退值。
    // eslint-disable-next-line no-restricted-syntax -- 同上：CSS 可能不可用，保留字面回退
    box.style.cssText = 'padding:32px;font-family:monospace;color:var(--md-sys-color-error, #b3261e)'
    const h2 = document.createElement('h2')
    h2.textContent = t('app.initFailed')
    box.appendChild(h2)
    const pre = document.createElement('pre')
    pre.textContent = (err as Error)?.stack || (err as Error)?.message || String(err)
    box.appendChild(pre)
    app.innerHTML = ''
    app.appendChild(box)
  }
})
