/**
 * Window Drag — 窗口拖拽 + Aero Snap 边缘检测集成。
 *
 * 性能策略：pointermove 用 requestAnimationFrame 合并，每帧只读写一次 DOM。
 * snap 恢复时序：restoreAnimating 锁与 CSS snapping 过渡时长（280ms）一致，
 * 确保 restoreRect 的过渡动画完成后才允许正常拖拽。
 */
import type { WindowInstance, SnapState, WorkArea } from './window-snap'
import { detectSnapZone, SNAP_DIRS, notifyWindowGeometry } from './window-snap'

/** 拖拽所需的 API 接口（由 WindowManager 实现） */
export interface DragApi {
  getWindow(el: HTMLElement): WindowInstance | undefined
  getContainerRect(): DOMRect | undefined
  getWorkArea(): WorkArea
  showSnapPreview(zone: SnapState): void
  hideSnapPreview(): void
  saveRect(win: WindowInstance): void
  restoreRect(win: WindowInstance, animate?: boolean): void
  applySnap(win: WindowInstance, state: SnapState): void
  clearSnapTimer(win: WindowInstance): void
}

/** snap 恢复动画时长，与 CSS .snapping transition（280ms）保持一致 */
const RESTORE_DURATION = 280

/** 为窗口元素绑定拖拽行为 */
export function makeDraggable(el: HTMLElement, handle: HTMLElement, api: DragApi): void {
  let dragging = false
  let startX = 0, startY = 0
  let startLeft = 0, startTop = 0
  let wasSnapped = false
  let restoreApplied = false
  let restoreAnimating = false
  let cursorRatioX = 0

  // rAF 节流：pointermove 高频触发，每帧只处理一次
  let pendingMove: PointerEvent | null = null
  let rafId = 0

  const processMove = () => {
    rafId = 0
    const e = pendingMove
    pendingMove = null
    if (!e || !dragging) return

    const dx = e.clientX - startX
    const dy = e.clientY - startY

    const win = api.getWindow(el)
    if (!win) return

    // 从 snap 状态拖出 — 恢复原始大小
    if (wasSnapped && !restoreApplied) {
      if (Math.abs(dx) > 4 || Math.abs(dy) > 4) {
        api.restoreRect(win, true)
        const newW = win.prevRect.width
        const newLeft = Math.max(0, e.clientX - newW * cursorRatioX)
        const { workTop } = api.getWorkArea()
        win.el.style.left = newLeft + 'px'
        win.el.style.top = (workTop + 4) + 'px'
        notifyWindowGeometry(el)
        restoreAnimating = true
        restoreApplied = true
        wasSnapped = false
        setTimeout(() => {
          restoreAnimating = false
          startLeft = parseInt(el.style.left) || 0
          startTop = parseInt(el.style.top) || 0
          startX = e.clientX
          startY = e.clientY
        }, RESTORE_DURATION)
        return
      }
    }

    if (restoreAnimating) return

    // 正常拖拽
    let newLeft = startLeft + dx
    let newTop = startTop + dy
    const rect = api.getContainerRect()
    if (rect) {
      newLeft = Math.max(-el.offsetWidth + 100, Math.min(newLeft, rect.width - 100))
      newTop = Math.max(0, Math.min(newTop, rect.height - 48))
    }
    el.style.left = newLeft + 'px'
    el.style.top = newTop + 'px'
    // 窗口位移改变了锚点位置：通知浮层（定位菜单）跟随，而不是留在原坐标错位
    notifyWindowGeometry(el)

    // Aero Snap 边缘检测
    if (rect) {
      const wa = api.getWorkArea()
      const snapZone = detectSnapZone(e.clientX, e.clientY, rect, wa)
      if (snapZone !== 'none') {
        api.showSnapPreview(snapZone)
        // 拖动中窗口已脱离贴边位置：清掉方向类，避免按贴边方向的规则裁角
        for (const s of SNAP_DIRS) el.classList.remove(`snap-${s}`)
      } else {
        api.hideSnapPreview()
      }
    }
  }

  handle.addEventListener('pointerdown', (e: PointerEvent) => {
    const win = api.getWindow(el)
    if (!win) return
    if ((e.target as HTMLElement).closest('.scloud-window-controls button')) return
    win.el.classList.remove('snapping')
    api.clearSnapTimer(win)

    dragging = true
    startX = e.clientX
    startY = e.clientY
    startLeft = parseInt(el.style.left) || 0
    startTop = parseInt(el.style.top) || 0
    wasSnapped = win.snapState !== 'none'
    restoreApplied = false

    const handleRect = handle.getBoundingClientRect()
    cursorRatioX = (e.clientX - handleRect.left) / handleRect.width

    handle.setPointerCapture(e.pointerId)
    e.preventDefault()
  })

  handle.addEventListener('pointermove', (e: PointerEvent) => {
    if (!dragging) return
    pendingMove = e
    if (rafId === 0) {
      rafId = requestAnimationFrame(processMove)
    }
  })

  const stop = (e: PointerEvent) => {
    if (dragging) {
      // 取消待处理的 rAF
      if (rafId !== 0) {
        cancelAnimationFrame(rafId)
        rafId = 0
      }
      pendingMove = null

      // 点击（按下未拖动）标题文字：派发点击事件供标题交互（如打开权限设置）。
      // 用 elementFromPoint 判定，避免 setPointerCapture 把 click 目标改成标题栏本身。
      const moved = Math.abs(e.clientX - startX) > 4 || Math.abs(e.clientY - startY) > 4
      if (!moved && !restoreAnimating) {
        const hit = document.elementFromPoint(e.clientX, e.clientY)
        if (hit?.closest('.scloud-window-title')) {
          handle.dispatchEvent(new CustomEvent('scloud:window-title-tap', { bubbles: true }))
        }
      }

      const rect = api.getContainerRect()
      if (rect && !restoreAnimating) {
        const wa = api.getWorkArea()
        const snapZone = detectSnapZone(e.clientX, e.clientY, rect, wa)
        if (snapZone !== 'none') {
          const win = api.getWindow(el)
          if (win) {
            if (win.snapState === 'none') api.saveRect(win)
            api.applySnap(win, snapZone)
          }
        }
      }
      api.hideSnapPreview()
    }
    dragging = false
    wasSnapped = false
    restoreApplied = false
    restoreAnimating = false
    try { handle.releasePointerCapture(e.pointerId) } catch { /* ignore */ }
  }
  handle.addEventListener('pointerup', stop)
  handle.addEventListener('pointercancel', stop)
}
