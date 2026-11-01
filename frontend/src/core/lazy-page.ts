/**
 * 懒加载页面的失败兜底 —— 依赖预构建竞态的一次性重载。
 *
 * 背景（见 AUDIT_REPORT_R7 P2-4）：dev server 冷启动后首次进入页面偶发白屏，
 * 控制台报
 *
 *   TypeError: Failed to fetch dynamically imported module: /src/pages/desktop.ts
 *
 * 根因是 Vite 的**依赖预构建竞态**：首次请求某个入口时 Vite 才发现新的依赖并
 * 重新执行 optimizeDeps，重建期间旧模块 URL 失效，正在飞行的动态 import 于是
 * 失败。重载一次即可恢复 —— 此时预构建已完成，模块图稳定。
 *
 * 已排除的其他可能（R7 实测）：
 *   - 不是源码错误：`tsc --noEmit` 全仓 0 错误，`vite build` 成功；
 *   - 不是目标模块损坏：直接 GET /src/pages/desktop.ts 返回 200 且是合法 JS；
 *   - 不是服务端陈旧：换一个新端口的 dev server 后同一 import 立即成功。
 *
 * 接入方式：core/router.ts 的渲染 catch 是**所有路由页面的唯一收敛点**，
 * 在那里调用 shouldReloadOnModuleError() 即可覆盖全部懒加载页面，无需逐个
 * 包装 16 处 `await import(...)`。生产构建下模块图是静态的，不会触发这条
 * 路径；守卫仍保留以防万一（真源码错误只会重载一次，随后如实显示错误，
 * 不掩盖问题）。
 */

/** 重载守卫的 sessionStorage 键 */
const RELOAD_GUARD_KEY = 'scloud:lazy-reload-guard'

/**
 * 判定"像是模块加载失败"的错误（不同浏览器文案不同，取宽松匹配）。
 *
 * 只匹配模块加载类失败，避免把业务异常也当成要重载的信号。
 */
function isModuleLoadFailure(err: unknown): boolean {
  if (!(err instanceof Error)) return false
  const msg = err.message.toLowerCase()
  return (
    msg.includes('failed to fetch dynamically imported module') ||
    msg.includes('error loading dynamically imported module') ||
    msg.includes('importing a module script failed') ||
    msg.includes('dynamically imported module')
  )
}

/**
 * 读取并消耗重载守卫。
 * @returns true 表示本次允许重载
 */
function consumeReloadGuard(): boolean {
  try {
    if (sessionStorage.getItem(RELOAD_GUARD_KEY) === '1') return false
    sessionStorage.setItem(RELOAD_GUARD_KEY, '1')
    return true
  } catch {
    // 隐私模式下 sessionStorage 不可用：降级为不重载，直接显示错误
    return false
  }
}

/**
 * 页面渲染失败时调用：若判定为依赖预构建竞态，则整页重载一次。
 *
 * @param err 路由渲染抛出的错误
 * @returns true 表示已触发重载（调用方应直接返回，不要再渲染错误界面）
 */
export function shouldReloadOnModuleError(err: unknown): boolean {
  if (!isModuleLoadFailure(err) || !consumeReloadGuard()) return false
  window.location.reload()
  return true
}

/** 清除守卫（页面成功渲染后调用，让后续导航重新获得一次重试机会） */
export function clearLazyReloadGuard(): void {
  try {
    sessionStorage.removeItem(RELOAD_GUARD_KEY)
  } catch {
    /* 忽略 */
  }
}

/**
 * 调用渲染工厂并复用 router 的模块加载失败兜底（R8 P3-4）。
 *
 * router.handleLocationChange 的 catch 是路由页面的唯一收敛点,但窗口渲染
 * 工厂（app-menu / app-registry 的 openAppWindow / renderWith）与 files 的子路由
 * 是 renderer 直调,绕过了它 —— 依赖预构建竞态导致的动态 import 失败在那里
 * 既不会触发一次性重载,也不会走到失败界面。收口到这里即可获得与主路径一致的兜底。
 *
 * @returns 渲染结果；命中"模块加载失败且已触发重载"时返回 null（调用方直接返回）
 */
export async function renderGuarded(
  factory: () => HTMLElement | null | Promise<HTMLElement | null>,
): Promise<HTMLElement | null> {
  try {
    return (await factory()) ?? null
  } catch (err) {
    // 已触发重载:不要继续渲染(会先闪一下失败界面再白屏重载)
    if (shouldReloadOnModuleError(err)) return null
    throw err
  }
}

/**
 * 注册 Vite 预加载错误监听。
 *
 * Vite 在 dev 下会对 `<link rel="modulepreload">` 失败派发 `vite:preloadError`，
 * 与上面的动态 import 失败同源，同样用一次重载兜住。仅 dev 下注册。
 */
export function registerVitePreloadErrorHandler(): void {
  if (!import.meta.env.DEV) return
  window.addEventListener('vite:preloadError', () => {
    if (consumeReloadGuard()) window.location.reload()
  })
}
