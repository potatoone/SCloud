/**
 * 简易客户端路由 — 基于 History API。
 *
 * 支持:
 * - 静态路由: /login, /files, /desktop
 * - 动态路由: /files/* → params.path
 * - 路由守卫: 可注册 beforeEach
 */
import { t } from '@/stores/i18n-store'
import { decodePath } from '@/lib/path'
import { clearLazyReloadGuard, shouldReloadOnModuleError } from './lazy-page'
import { once, currentCleanupScope } from './lifecycle'

export interface RouteParams {
  [key: string]: string
}

export interface RouteContext {
  path: string
  params: RouteParams
  query: URLSearchParams
}

export type PageRenderer = (ctx: RouteContext) => Promise<HTMLElement | null> | (HTMLElement | null)
export type GuardFn = (ctx: RouteContext) => boolean | Promise<boolean>
export type AfterHook = (ctx: RouteContext) => void
export type NavigateInterceptor = (path: string) => boolean

interface RouteEntry {
  pattern: string           // 如 '/files' 或 '/files/*path'
  regex: RegExp
  paramNames: string[]
  renderer: PageRenderer
}

class Router {
  private routes: RouteEntry[] = []
  private guards: GuardFn[] = []
  private afterHooks: AfterHook[] = []
  private container: HTMLElement | null = null
  /** 页面清理栈 — LIFO：路由离开时按注册逆序全部执行后清空 */
  private cleanupStack: (() => void)[] = []
  private navigateInterceptor: NavigateInterceptor | null = null
  /** 导航序号 — 每次导航递增，用于丢弃过期的异步渲染结果（防双页共存） */
  private navSeq = 0
  /** popstate 处理器引用（供 destroy 移除） */
  private popstateHandler: (() => void) | null = null

  /** 设置渲染容器（幂等：重复 mount 不叠加 popstate 监听） */
  mount(container: HTMLElement) {
    this.container = container
    if (!this.popstateHandler) {
      this.popstateHandler = () => this.handleLocationChange()
      window.addEventListener('popstate', this.popstateHandler)
    }
    this.handleLocationChange()
  }

  /** 卸载路由：执行所有 cleanup、移除 popstate 监听、清空容器 */
  destroy() {
    this.runCleanups()
    if (this.popstateHandler) {
      window.removeEventListener('popstate', this.popstateHandler)
      this.popstateHandler = null
    }
    if (this.container) this.container.innerHTML = ''
    this.container = null
    this.navSeq++
  }

  /** 注册路由 */
  register(pattern: string, renderer: PageRenderer) {
    // 将 '/files/*path' 转为正则
    const paramNames: string[] = []
    const regexStr = pattern
      .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
      // 支持 *name 形式（通配符捕获，如 *path）
      .replace(/\*(\w+)/g, (_, name) => {
        paramNames.push(name)
        return '(.*)'
      })
      // 支持 :param 形式
      .replace(/:([^/]+)/g, (_, name) => {
        paramNames.push(name)
        return '([^/]+)'
      })

    this.routes.push({
      pattern,
      regex: new RegExp(`^${regexStr}$`),
      paramNames,
      renderer,
    })
  }

  /** 注册路由守卫 */
  beforeEach(guard: GuardFn) {
    this.guards.push(guard)
  }

  /** 注册路由后置钩子（每次导航成功后触发） */
  afterEach(hook: AfterHook) {
    this.afterHooks.push(hook)
  }

  /** 导航到指定路径 */
  navigate(path: string, options?: { bypassInterceptor?: boolean; force?: boolean }) {
    if (!options?.bypassInterceptor && this.navigateInterceptor && this.navigateInterceptor(path)) return
    // 比较完整 URL（路径 + 查询参数），避免相同路径不同 query 被错误拦截
    // force: 跳过同路径去重，强制重新渲染（用于分页/搜索后刷新当前页）
    if (!options?.force) {
      const current = (window.location.pathname.replace(/\/+$/, '') || '/') + window.location.search
      const target = path.replace(/\/+$/, '') || '/'
      if (current === target) return
    }
    window.history.pushState({}, '', path)
    this.handleLocationChange()
  }

  /** 重新渲染当前路由（等价 navigate(current) 但绕过同路径去重） */
  reload() {
    this.handleLocationChange()
  }

  /** 设置导航拦截器（返回 true 表示已处理，阻止默认导航） */
  setNavigateInterceptor(fn: NavigateInterceptor | null): NavigateInterceptor | null {
    const prev = this.navigateInterceptor
    this.navigateInterceptor = fn
    return prev
  }

  /** 匹配路由但不导航，返回渲染器和上下文 */
  matchRoute(fullPath: string): { renderer: PageRenderer; ctx: RouteContext } | null {
    const url = new URL(fullPath, window.location.origin)
    const pathname = url.pathname
    const query = url.searchParams
    const ctx: RouteContext = { path: pathname, params: {}, query }
    for (const route of this.routes) {
      const match = pathname.match(route.regex)
      if (match) {
        if (match.length > 1) {
          for (let i = 0; i < route.paramNames.length; i++) {
            // 用 decodePath 而非 decodeURIComponent：文件名含孤立 `%`（如 `100%.txt`）
            // 时后者抛 URIError，会打断本函数并让整页白屏。
            ctx.params[route.paramNames[i]] = decodePath(match[i + 1])
          }
        }
        return { renderer: route.renderer, ctx }
      }
    }
    return null
  }

  /** 获取当前路径 */
  get path(): string {
    return window.location.pathname
  }

  private async handleLocationChange() {
    if (!this.container) return

    // 导航序号：每个 await 之后校验，过期导航直接放弃（防快速导航双页共存 / cleanup 错杀）
    const seq = ++this.navSeq

    // 统一去掉尾斜杠（保留根 "/"），与 navigate 的归一化行为一致
    const path = window.location.pathname.replace(/\/+$/, '') || '/'
    const query = new URLSearchParams(window.location.search)
    const ctx: RouteContext = { path, params: {}, query }

    // 匹配路由
    let matched: RouteEntry | null = null
    for (const route of this.routes) {
      const match = path.match(route.regex)
      if (match) {
        matched = route
        // 提取参数（此处在 try 之外，绝不能因非法百分号序列抛错中断渲染）
        if (match.length > 1) {
          for (let i = 0; i < route.paramNames.length; i++) {
            ctx.params[route.paramNames[i]] = decodePath(match[i + 1])
          }
        }
        break
      }
    }

    // 执行守卫
    for (const guard of this.guards) {
      const ok = await guard(ctx)
      if (!ok) return // 守卫应负责重定向
      if (seq !== this.navSeq) return // 守卫期间发生了新导航
    }

    // 清理上一页（栈式：LIFO 全部执行后清空）
    this.runCleanups()
    this.container.innerHTML = ''

    if (!matched) {
      // 404
      this.container.appendChild(this.render404())
      return
    }

    // 渲染页面
    try {
      const el = await matched.renderer(ctx)
      if (seq !== this.navSeq) return // 渲染期间发生了新导航，丢弃过期结果
      if (el && this.container) {
        this.container.appendChild(el)
      }
      // 渲染成功 → 复位懒加载重载守卫：上一次失败消耗掉的重试机会在这里归还，
      // 否则守卫会一直停留到用户手动刷新/新开标签页（R8 P3-4 的"无调用方"）。
      clearLazyReloadGuard()
      // 触发后置钩子
      this.afterHooks.forEach((fn) => fn(ctx))
    } catch (err) {
      if (seq !== this.navSeq) return
      console.error('Route render error:', err)
      // 依赖预构建竞态（P2-4）：dev server 冷启动时 Vite 可能边请求边重建
      // optimizeDeps，导致本次动态 import 拿到已失效的模块 URL。此时重载一次
      // 即可恢复，而不是让用户对着"渲染失败"手动刷新。命中即直接返回，
      // 不再渲染错误界面（否则会先闪一下错误再白屏重载）。
      if (shouldReloadOnModuleError(err)) return
      this.container.appendChild(this.renderError(err))
    }
  }

  /**
   * 设置页面清理函数（支持多次注册，路由离开时按 LIFO 顺序全部执行）。
   *
   * 清理函数有两条触发路径：路由切换（本类清空清理栈）与所属窗口关闭/内容替换
   * （window-manager 释放作用域，见 core/lifecycle）。once 包装保证最多执行一次，
   * 两条路径重复触发是安全的。
   */
  setCleanup(fn: () => void) {
    const run = once(fn)
    this.cleanupStack.push(run)
    currentCleanupScope()?.add(run)
  }

  /** 执行并清空清理栈（LIFO） */
  private runCleanups(): void {
    while (this.cleanupStack.length > 0) {
      const fn = this.cleanupStack.pop()
      try {
        fn?.()
      } catch (err) {
        console.error('Route cleanup error:', err)
      }
    }
  }

  private render404(): HTMLElement {
    const div = document.createElement('div')
    div.className = 'page-not-found'
    div.innerHTML =
      '<div style="display:flex;flex-direction:column;align-items:center;justify-content:center;height:100%;gap:var(--scloud-space-4)">' +
      '<h1 style="font-size:var(--scloud-icon-3xl);margin:0">404</h1>' +
      '<p style="color:var(--md-sys-color-on-surface-variant)">' + t('router.notFound') + '</p>' +
      '<md-filled-tonal-button id="not-found-back">' + t('router.back') + '</md-filled-tonal-button>' +
      '</div>'
    const backBtn = div.querySelector('#not-found-back')
    backBtn?.addEventListener('click', () => history.back())
    return div
  }

  private renderError(err: unknown): HTMLElement {
    const div = document.createElement('div')
    div.className = 'page-error'
    div.innerHTML =
      '<div style="display:flex;flex-direction:column;align-items:center;justify-content:center;height:100%;gap:var(--scloud-space-4)">' +
      '<p style="color:var(--md-sys-color-error)">' + t('router.renderFailed') + '</p>' +
      '</div>'
    // 错误详情用 textContent 写入，防止错误信息中的 HTML 被执行（XSS）
    const code = document.createElement('code')
    code.style.cssText = 'font-size:var(--scloud-text-sm);color:var(--md-sys-color-on-surface-variant)'
    code.textContent = String(err)
    div.firstElementChild!.appendChild(code)
    return div
  }
}

export const router = new Router()
