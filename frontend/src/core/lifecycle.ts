/**
 * 生命周期作用域（Cleanup Scope）— 页面级副作用的归属容器。
 *
 * 背景：`router.setCleanup` 注册的清理函数只在「路由切换」时执行。桌面窗口内的
 * 页面不改变 location（开/关窗口与 URL 无关），因此窗口关闭或窗口内容被替换时，
 * 这些副作用不会回收。典型表现：pages/files 抢占的全局导航拦截器与 document 级
 * popstate 监听在窗口关闭后仍生效，之后从应用菜单进入 /trash 等页面时 URL 变了
 * 但界面被渲染进已脱离文档的容器。
 *
 * 本模块提供"当前渲染作用域"：window-manager 在渲染窗口内容前创建并激活作用域，
 * router.setCleanup 除了压入路由清理栈，也把同一清理注册进当前作用域；窗口关闭 /
 * 内容替换时 dispose 作用域即可回收该窗口页面的全部副作用。
 */

/** 清理函数：由页面在渲染期间注册，生产路由切换或所属作用域释放时执行。 */
export type CleanupFn = () => void

/** 清理作用域：一组同生共死的清理函数。 */
export interface CleanupScope {
  /** 作用域是否已释放 */
  readonly disposed: boolean
  /**
   * 注册清理函数。
   * 已释放的作用域会立即执行该函数，避免"释放后才注册"造成的静默泄漏
   * （异步渲染在窗口关闭后才 settle 时会出现这种时序）。
   */
  add(fn: CleanupFn): void
  /** 释放作用域：按注册逆序（LIFO）执行全部清理，幂等 */
  dispose(): void
}

/**
 * 把清理函数包装为"最多执行一次"。
 * 清理可能被两条路径触发（路由切换 + 窗口关闭），once 保证重复触发无副作用。
 */
export function once(fn: CleanupFn): CleanupFn {
  let done = false
  return () => {
    if (done) return
    done = true
    try {
      fn()
    } catch (err) {
      console.error('cleanup error:', err)
    }
  }
}

/** 创建清理作用域。 */
export function createCleanupScope(): CleanupScope {
  const fns: CleanupFn[] = []
  let disposed = false
  return {
    get disposed() {
      return disposed
    },
    add(fn) {
      if (disposed) {
        once(fn)()
        return
      }
      fns.push(fn)
    },
    dispose() {
      if (disposed) return
      disposed = true
      while (fns.length > 0) {
        const fn = fns.pop()
        try {
          fn?.()
        } catch (err) {
          console.error('cleanup scope error:', err)
        }
      }
    },
  }
}

/** 当前激活的作用域栈（窗口渲染期间非空）。 */
const activeScopes: CleanupScope[] = []

/** 最近激活且未释放的作用域；非窗口渲染期间返回 null。 */
export function currentCleanupScope(): CleanupScope | null {
  for (let i = activeScopes.length - 1; i >= 0; i--) {
    if (!activeScopes[i].disposed) return activeScopes[i]
  }
  return null
}

/**
 * 在指定作用域内执行 fn（同步或异步）。
 *
 * 页面 renderer 普遍是 async：作用域需保持激活直到 Promise settle，
 * 否则在 await 之后注册的清理函数会漏掉归属。多个渲染并发时按"移除自身"
 * 退栈（而非严格 LIFO），避免交错渲染破坏栈序。
 */
export function runInCleanupScope<T>(scope: CleanupScope, fn: () => T): T {
  activeScopes.push(scope)
  const release = (): void => {
    const idx = activeScopes.lastIndexOf(scope)
    if (idx >= 0) activeScopes.splice(idx, 1)
  }
  try {
    const result = fn()
    if (result instanceof Promise) {
      return result.finally(release) as unknown as T
    }
    release()
    return result
  } catch (err) {
    release()
    throw err
  }
}
