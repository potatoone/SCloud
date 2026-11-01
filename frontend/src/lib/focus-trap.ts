/**
 * 简易焦点陷阱 — 用于自绘对话框（非 md-dialog）。
 *
 * 行为：
 * - 打开时聚焦指定元素（默认容器内首个可聚焦元素）。
 * - Tab / Shift+Tab 在容器内循环，不会逃逸到页面其余部分。
 * - 返回的释放函数移除监听并（默认）恢复打开前的焦点。
 *
 * 注意：Shadow DOM 内部控件（如 md-outlined-text-field 的原生 input）
 * 无法通过 querySelectorAll 直接枚举，故仅作用于宿主元素为可聚焦的节点。
 */

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',')

export interface FocusTrapOptions {
  /** 打开时优先聚焦的元素（默认容器内首个可聚焦元素） */
  initialFocus?: HTMLElement | null
  /** 释放时是否恢复打开前的焦点（默认 true） */
  restoreFocus?: boolean
}

/** 在容器内启用焦点陷阱，返回释放函数 */
export function trapFocus(container: HTMLElement, options: FocusTrapOptions = {}): () => void {
  const { restoreFocus = true } = options
  const previous = (typeof document !== 'undefined' ? document.activeElement : null) as HTMLElement | null

  const getFocusable = (): HTMLElement[] =>
    Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
      (el) => el.tabIndex >= 0,
    )

  const onKeyDown = (e: KeyboardEvent): void => {
    if (e.key !== 'Tab') return
    const focusable = getFocusable()
    if (focusable.length === 0) {
      // 无内部可聚焦元素时阻止 Tab 逃逸
      e.preventDefault()
      container.focus?.()
      return
    }
    const first = focusable[0]
    const last = focusable[focusable.length - 1]
    const active = document.activeElement as HTMLElement | null

    if (e.shiftKey) {
      if (active === first || !container.contains(active)) {
        e.preventDefault()
        last.focus()
      }
    } else if (active === last || !container.contains(active)) {
      e.preventDefault()
      first.focus()
    }
  }

  document.addEventListener('keydown', onKeyDown, true)

  const target = options.initialFocus ?? getFocusable()[0] ?? container
  // 延迟到元素挂载/动画之后聚焦
  requestAnimationFrame(() => target?.focus?.())

  return () => {
    document.removeEventListener('keydown', onKeyDown, true)
    if (restoreFocus && previous && previous.isConnected) previous.focus?.()
  }
}
