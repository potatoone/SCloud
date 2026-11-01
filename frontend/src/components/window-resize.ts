/**
 * Window Resize — 8 方向窗口缩放手柄。
 */
import type { WindowInstance, ResizeDir } from './window-snap'
import { notifyWindowGeometry } from './window-snap'

/** 缩放所需的 API 接口（由 WindowManager 实现） */
export interface ResizeApi {
  getWindow(el: HTMLElement): WindowInstance | undefined
  beginTransition(win: WindowInstance): void
  clearSnapTimer(win: WindowInstance): void
}

const MIN_W = 320
const MIN_H = 240

/** 为窗口元素绑定缩放手柄 */
export function makeResizable(
  el: HTMLElement, handle: HTMLElement, dir: ResizeDir, api: ResizeApi,
): void {
  let resizing = false
  let startX = 0, startY = 0
  let startL = 0, startT = 0, startW = 0, startH = 0
  // rAF 节流：高频指针事件（高回报率鼠标/触控板）合并为每帧最多一次样式写入，
  // 避免同一帧内多次触发全窗口 layout；抬手时再落地最终尺寸保证准确
  let rafId = 0
  let pending: { l: number; t: number; w: number; h: number } | null = null

  const flush = (): void => {
    rafId = 0
    if (!pending) return
    el.style.left = pending.l + 'px'
    el.style.top = pending.t + 'px'
    el.style.width = pending.w + 'px'
    el.style.height = pending.h + 'px'
    // 缩放会同时改左/上（西北方向）与宽高：通知浮层重新定位
    notifyWindowGeometry(el)
    pending = null
  }

  handle.addEventListener('pointerdown', (e: PointerEvent) => {
    const win = api.getWindow(el)
    if (!win) return
    if (win.snapState !== 'none') return
    win.el.classList.remove('snapping')
    api.clearSnapTimer(win)
    win.el.classList.add('resizing')
    resizing = true
    startX = e.clientX
    startY = e.clientY
    startL = parseInt(el.style.left) || 0
    startT = parseInt(el.style.top) || 0
    startW = el.offsetWidth
    startH = el.offsetHeight
    handle.setPointerCapture(e.pointerId)
    e.preventDefault()
    e.stopPropagation()
  })

  handle.addEventListener('pointermove', (e: PointerEvent) => {
    if (!resizing) return
    const dx = e.clientX - startX
    const dy = e.clientY - startY
    let newL = startL, newT = startT, newW = startW, newH = startH

    // 水平
    if (dir.includes('e')) {
      newW = Math.max(MIN_W, startW + dx)
    } else if (dir.includes('w')) {
      newW = Math.max(MIN_W, startW - dx)
      newL = startL + (startW - newW)
    }

    // 垂直
    if (dir.includes('s')) {
      newH = Math.max(MIN_H, startH + dy)
    } else if (dir.includes('n')) {
      newH = Math.max(MIN_H, startH - dy)
      newT = startT + (startH - newH)
    }

    pending = { l: newL, t: newT, w: newW, h: newH }
    if (!rafId) rafId = requestAnimationFrame(flush)
  })

  const stop = (e: PointerEvent) => {
    if (resizing) {
      // 丢弃未执行的帧回调，直接落地最终尺寸
      if (rafId) { cancelAnimationFrame(rafId); rafId = 0 }
      flush()
      const win = api.getWindow(el)
      if (win) {
        win.el.classList.remove('resizing')
        api.beginTransition(win)
      }
    }
    resizing = false
    try { handle.releasePointerCapture(e.pointerId) } catch { /* ignore */ }
  }
  handle.addEventListener('pointerup', stop)
  handle.addEventListener('pointercancel', stop)
}
