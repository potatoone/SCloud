/**
 * Window Snap — 窗口类型定义、Aero Snap 检测与预览。
 */

export interface WindowConfig {
  id: string
  title: string
  icon: string
  render: () => HTMLElement | Promise<HTMLElement>
  width?: number
  height?: number
}

export type SnapState = 'none' | 'left' | 'right' | 'maximized' | 'tl' | 'tr' | 'bl' | 'br'

/** 贴边方向状态（不含 none / maximized）— WindowManager 按此挂 snap-* 方向类，
 *  CSS 据此区分"与内容区角重合的角"（交给 .app-content 裁）与自由角（窗口自裁） */
export const SNAP_DIRS = ['left', 'right', 'tl', 'tr', 'bl', 'br'] as const

/** 8 方向缩放手柄方向 */
export type ResizeDir = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw'

export interface WindowInstance {
  id: string
  config: WindowConfig
  el: HTMLElement
  contentEl: HTMLElement
  minimized: boolean
  maximized: boolean
  snapState: SnapState
  /** 恢复用矩形（进入 snap/maximize 前的位置和尺寸） */
  prevRect: { left: number; top: number; width: number; height: number }
  /** snap 动画定时器引用（WindowManager 内部使用） */
  _snapTimer?: number
}

export interface WorkArea {
  rect: DOMRect | undefined
  workTop: number
  workH: number
  workW: number
  halfW: number
  gap: number
}

/** 边缘吸附触发阈值（px） */
export const SNAP_THRESHOLD = 12

/**
 * 窗口几何变化（拖动 / 缩放 / 吸附 / 还原 / 最大化）事件名。
 * 窗口是内联像素定位，拖动与缩放只改 style.left/top/width/height、不发任何通知，
 * 而 body 下的 fixed 浮层（定位菜单等）锚点就在窗口里 —— 不通知就会与锚点错位。
 * 由 window-drag / window-resize / window-manager 在几何落地后派发（bubbles）。
 */
export const WINDOW_GEOMETRY_EVENT = 'scloud:window-geometry'

/** 派发窗口几何变化事件（浮层据此重新定位） */
export function notifyWindowGeometry(el: HTMLElement): void {
  el.dispatchEvent(new CustomEvent(WINDOW_GEOMETRY_EVENT, { bubbles: true }))
}

/**
 * 计算窗口工作区几何参数。
 * 窗口和 Aero Snap 铺满整个工作区；gap 为贴边窗口之间的分隔缝（0 = 严丝合缝）。
 * workTop 为 0 是因为 .scloud-window-layer 已通过 CSS top 偏移避让状态栏，
 * snap 区域从 container 的顶部（即状态栏下方）开始。
 */
export function getWorkArea(container: HTMLElement | null): WorkArea {
  const rect = container?.getBoundingClientRect()
  return {
    rect,
    workTop: 0,
    workH: rect?.height ?? 800,
    workW: rect?.width ?? 1200,
    halfW: Math.floor((rect?.width ?? 1200) / 2),
    gap: 0,
  }
}

/**
 * 检测鼠标相对于容器边缘的位置，返回应触发的 snap 类型。
 *   - 左/右边缘 + 顶部 36px 带状区域 → tl/tr（四角优先于顶部最大化）
 *   - 左/右边缘 + 底部 → bl/br
 *   - 顶部边缘（且在容器水平范围内，非角落带）→ maximized
 *   - 左/右边缘其余部分 → left/right
 */
export function detectSnapZone(
  clientX: number, clientY: number, rect: DOMRect, workArea: WorkArea,
): SnapState {
  const { workTop } = workArea
  const topBound = rect.top + workTop
  const workBottom = rect.bottom

  const atLeft = clientX <= rect.left + SNAP_THRESHOLD
  const atRight = clientX >= rect.right - SNAP_THRESHOLD
  const atTop = clientY <= topBound + SNAP_THRESHOLD
  const atBottom = clientY >= workBottom - SNAP_THRESHOLD
  // 鼠标必须在容器水平范围内才触发顶部最大化
  const withinHorizontal = clientX >= rect.left && clientX <= rect.right

  // 四角判定必须先于最大化：拖到角落时 atTop 与 atLeft/atRight 同时成立，
  // 若先判 maximized，左上/右上会被最大化抢走（四角吸附几乎无法触发）
  if (atLeft && clientY <= topBound + SNAP_THRESHOLD * 3) return 'tl'
  if (atRight && clientY <= topBound + SNAP_THRESHOLD * 3) return 'tr'
  if (atLeft && atBottom) return 'bl'
  if (atRight && atBottom) return 'br'
  if (atTop && withinHorizontal) return 'maximized'
  if (atLeft) return 'left'
  if (atRight) return 'right'
  return 'none'
}

/**
 * 共享的 snap 几何计算。
 * 所有 snap 位置/尺寸都基于此函数，避免 getSnapStyles 和 showSnapPreview 重复计算。
 */
function snapLayout(wa: WorkArea) {
  const { gap, workTop, workH, workW, halfW } = wa
  // 上排高度扣掉分隔缝后取 floor；下排 top 接住上排底边（+ gap）、高度补满到
  // 工作区底边 —— 奇数高度时上下贴边窗口之间也不会丢/叠 1px
  const halfH = Math.floor((workH - gap) / 2)
  const lowerTop = halfH + gap
  const lowerH = workH - lowerTop
  // 右半屏宽度用 workW - halfW 确保精确贴右边，避免奇数像素丢 1px
  const rightW = workW - halfW - gap / 2
  const leftW = halfW - gap / 2
  return { gap, workTop, workH, workW, halfW, halfH, lowerTop, lowerH, rightW, leftW }
}

/** snap 各状态对应的 [left, top, width, height]（数值形式，用于预览覆盖层） */
function snapPositions(wa: WorkArea): Record<SnapState, [number, number, number, number]> {
  const { workTop, workH, workW, halfW, halfH, lowerTop, lowerH, rightW, leftW, gap } = snapLayout(wa)
  return {
    'none':     [0, 0, 0, 0],
    'maximized': [0, workTop, workW, workH],
    'left':      [0, workTop, leftW, workH],
    'right':     [halfW + gap / 2, workTop, rightW, workH],
    'tl': [0, workTop, leftW, halfH],
    'tr': [halfW + gap / 2, workTop, rightW, halfH],
    'bl': [0, workTop + lowerTop, leftW, lowerH],
    'br': [halfW + gap / 2, workTop + lowerTop, rightW, lowerH],
  }
}

/** 计算 snap 状态对应的 CSS 位置/尺寸（字符串形式，用于赋值 style） */
export function getSnapStyles(
  state: SnapState, wa: WorkArea,
): [string, string, string, string] {
  const [l, t, w, h] = snapPositions(wa)[state]
  return [`${l}px`, `${t}px`, `${w}px`, `${h}px`]
}

/** snap 状态的数值矩形 [left, top, width, height]（用于相邻贴边窗口检测） */
export function getSnapRect(state: SnapState, wa: WorkArea): [number, number, number, number] {
  return snapPositions(wa)[state]
}

/** 显示 snap 预览覆盖层 */
export function showSnapPreview(
  container: HTMLElement | null, preview: HTMLElement, zone: SnapState, wa: WorkArea,
): void {
  const [l, t, w, h] = snapPositions(wa)[zone] || [0, 0, 0, 0]
  preview.style.left = l + 'px'
  preview.style.top = t + 'px'
  preview.style.width = w + 'px'
  preview.style.height = h + 'px'
  preview.classList.add('visible')

  if (preview.parentElement !== container && container) {
    container.appendChild(preview)
  }
}

/** 隐藏 snap 预览覆盖层 */
export function hideSnapPreview(preview: HTMLElement | null): void {
  if (preview) preview.classList.remove('visible')
}
