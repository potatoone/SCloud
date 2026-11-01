/**
 * 通用工具函数。
 */

/** 格式化文件大小 */
export function formatSize(bytes: number, decimals = 1): string {
  // 后端缺 size 字段 / undefined 透传时会得到 NaN；Infinity 会算出
  // sizes[NaN] = undefined，渲染出 "NaN undefined" / "Infinity YB"。
  if (!Number.isFinite(bytes)) return '--'
  if (bytes === 0) return '0 B'
  if (bytes < 0) return '--'
  const k = 1024
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB', 'PB', 'EB', 'ZB', 'YB']
  const i = Math.min(
    Math.floor(Math.log(bytes) / Math.log(k)),
    sizes.length - 1,
  )
  const value = bytes / Math.pow(k, i)
  return `${value.toFixed(decimals)} ${sizes[i]}`
}

/** 格式化相对时间 */
export function formatRelativeTime(iso: string | null, locale = 'zh-CN'): string {
  if (!iso) return '--'
  const date = new Date(iso)
  if (isNaN(date.getTime())) return '--'
  const diff = Date.now() - date.getTime()
  const seconds = Math.floor(diff / 1000)
  const minutes = Math.floor(seconds / 60)
  const hours = Math.floor(minutes / 60)
  const days = Math.floor(hours / 24)
  const rtf = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' })
  if (days > 0) return rtf.format(-days, 'day')
  if (hours > 0) return rtf.format(-hours, 'hour')
  if (minutes > 0) return rtf.format(-minutes, 'minute')
  return rtf.format(-seconds, 'second')
}

/** 格式化日期 */
export function formatDate(iso: string | null, locale = 'zh-CN'): string {
  if (!iso) return '--'
  const date = new Date(iso)
  if (isNaN(date.getTime())) return '--'
  return date.toLocaleString(locale, {
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit',
  })
}

/** 路径段转路径字符串 */
export function segmentsToPath(segments: string[]): string {
  if (segments.length === 0) return '/'
  return '/' + segments.join('/')
}

/** 路径字符串转段 */
export function pathToSegments(path: string): string[] {
  if (!path || path === '/') return []
  return path.split('/').filter(Boolean)
}

/** 生成唯一 ID（用于上传任务等） */
export function genId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

/**
 * 防抖。
 *
 * 用 `A extends unknown[]` 承接参数元组，而不是 `T extends (...args: any[]) => void`
 * 再 `as T` 断言回去：后者让人造函数在静态类型上拥有原函数的全部签名，
 * 调用点的参数检查也一并失效。
 */
export function debounce<A extends unknown[]>(
  fn: (...args: A) => void,
  delay: number,
): (...args: A) => void {
  let timer: ReturnType<typeof setTimeout> | null = null
  return (...args: A) => {
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => fn(...args), delay)
  }
}

/**
 * 节流（首次立即执行，之后进入冷却期）。
 *
 * 同 debounce：用参数元组承接，不把返回值断言成原函数类型。
 */
export function throttle<A extends unknown[]>(
  fn: (...args: A) => void,
  interval: number,
): (...args: A) => void {
  let lastTime = 0
  return (...args: A) => {
    const now = Date.now()
    if (now - lastTime >= interval) {
      lastTime = now
      fn(...args)
    }
  }
}

/** HTML 实体转义表（含引号：属性值里的引号未转义即可闭合属性/注入事件处理器） */
const HTML_ESCAPE_MAP: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
}

/**
 * HTML 转义 —— 面向"必须拼接 HTML 字符串"的场景（模板片段 / 属性值）。
 *
 * 此前用 `div.textContent → div.innerHTML` 实现：只覆盖 `& < >`，**不转义引号**，
 * 放进属性位置时 `"` 可直接闭合属性并注入新属性（如 onerror），且依赖 DOM
 * 与浏览器行为。改为纯字符串映射，五种字符一次到位（R8 P3-4）。
 *
 * 能用 DOM 的场景仍应优先用 `textContent`（天然免疫解析），本函数只服务于
 * 无法避免字符串拼接的调用点。
 */
export function escapeHtml(str: string): string {
  return str.replace(/[&<>"']/g, (ch) => HTML_ESCAPE_MAP[ch] ?? ch)
}

/**
 * 从任意抛出值里取可展示的错误文案。
 *
 * strict 模式下 catch 变量是 unknown；此前各页一律写 `catch (e: any)` 再读
 * `e?.message`，既散落又让 message 变成 any 穿透 toast 的类型检查。
 * 这里收口：只有 Error 的 message 可信，其余（字符串、null、ApiError 之外的
 * 普通对象）一律回落到调用方给的兜底文案。
 */
export function errMessage(e: unknown, fallback: string): string {
  return e instanceof Error && e.message ? e.message : fallback
}
