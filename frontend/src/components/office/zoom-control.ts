/**
 * office 编辑器缩放 — 底部状态栏内的缩放控件 + 键鼠缩放。
 *
 * - 控件：− / 滑块 / + / 百分比 /（可选）适应宽度，放在编辑器固定底部状态栏里
 * - 键鼠：Ctrl/Cmd + 滚轮（以指针为锚点）、Ctrl/Cmd + 加号 / 减号 / 0（重置）
 * - 缩放偏好按编辑器类型分别记忆（swd / sxl / spt 互不影响），不随窗口大小自动变化
 */
import '@material/web/slider/slider.js'
import { createCompactIconBtn } from '@/components/md'
import { t } from '@/stores/i18n-store'

const MIN_ZOOM = 25 // %
const MAX_ZOOM = 400
const STEP = 25
const SLIDER_STEP = 5
const LS_PREFIX = 'scloud.office.zoom'
/** Ctrl+滚轮的单次缩放系数 */
const WHEEL_FACTOR = 1.1

/**
 * 底部状态栏控件统一规格（按钮 26px / 图标 15px）。
 * 状态栏里所有交互控件（缩放 ±、适应宽度、幻灯片翻页、新建工作表）
 * 一律走这套尺寸，避免出现 40px 的 md-icon-button 与 24px 紧凑按钮混排。
 */
export const STATUS_BTN_SIZE = 26
export const STATUS_BTN_ICON = 15

export interface ZoomControl {
  el: HTMLElement
  /** 当前缩放（小数，1 = 100%） */
  get(): number
  /** 设置缩放（会触发 onChange 并记住偏好） */
  set(zoom: number): void
  /** 重置为 100% */
  reset(): void
  /** 适应宽度：由调用方给出目标缩放时调用 */
  fitTo(zoom: number): void
}

/**
 * 夹紧到 [25, 400]。**入参是百分数**（如 125），调用方（± 按钮 / 滑块 /
 * 适应宽度）都按百分数传入——这里不能再乘 100，否则任何操作都会顶到 400%。
 */
function clamp(percent: number): number {
  return Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Math.round(percent)))
}

/** localStorage 读写（隐私模式/配额满时抛错，降级为不记忆） */
function readStored(key: string): number | null {
  try {
    const raw = localStorage.getItem(key)
    return raw == null ? null : Number(raw)
  } catch {
    return null
  }
}
function writeStored(key: string, value: number): void {
  try {
    localStorage.setItem(key, String(value))
  } catch {
    // 忽略：缩放仍生效，仅不记忆
  }
}

/** 是否支持 CSS zoom（参与布局，缩放后滚动范围随之变化） */
const ZOOM_SUPPORTED =
  typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('zoom', '1.5')

/**
 * 将缩放应用到内容元素。
 *
 * 首选 CSS zoom（参与布局，滚动区尺寸正确）；运行环境不支持时退化为
 * transform 缩放并置顶左上角（视觉缩放仍可用，滚动范围为兜底语义）。
 * 三个编辑器（表格 / 文档 / 演示）统一走这里，避免各处写法不一致。
 */
export function applyElementZoom(el: HTMLElement, zoom: number): void {
  if (ZOOM_SUPPORTED) {
    el.style.zoom = String(zoom)
    el.style.transform = ''
    el.style.transformOrigin = ''
  } else {
    el.style.zoom = ''
    el.style.transform = `scale(${zoom})`
    el.style.transformOrigin = '0 0'
  }
}

/** 读取某编辑器的上次缩放偏好（缺省 100%） */
export function savedZoom(kind?: string): number {
  const raw = readStored(kind ? `${LS_PREFIX}.${kind}` : LS_PREFIX)
  if (raw == null || !Number.isFinite(raw) || raw < MIN_ZOOM || raw > MAX_ZOOM) return 1
  return raw / 100
}

/**
 * 创建缩放控件。
 * @param opts.kind     编辑器类型（swd / sxl / spt）：缩放偏好按类型分别记忆
 * @param opts.onChange 缩放变化回调（调用方应用到画布）
 * @param opts.fitWidth 可选："适应宽度"按钮按下时计算目标缩放（返回 null 表示不支持）
 */
export function createZoomControl(opts: {
  kind?: string
  onChange: (zoom: number) => void
  fitWidth?: () => number | null
}): ZoomControl {
  const el = document.createElement('div')
  el.className = 'scloud-office-zoom'

  const lsKey = opts.kind ? `${LS_PREFIX}.${opts.kind}` : LS_PREFIX
  let zoom = savedZoom(opts.kind)

  // 缩放条复用全站统一的 md-slider 进度条（圆角内联轨道，见 styles/modules/_slider.css）：
  // 原生 input[type=range] 与主题/滑块规范脱节（accent-color、轨道高度、圆角都对不上）
  const slider = document.createElement('md-slider') as HTMLElement & {
    value: number
    min: number
    max: number
    step: number
  }
  slider.className = 'scloud-office-zoom-slider'
  slider.min = MIN_ZOOM
  slider.max = MAX_ZOOM
  slider.step = SLIDER_STEP
  slider.value = Math.round(zoom * 100)
  slider.setAttribute('aria-label', t('office.zoom'))

  const labelEl = document.createElement('span')
  labelEl.className = 'scloud-office-zoom-value'

  const apply = (next: number, persist = true): void => {
    zoom = clamp(next) / 100
    if (persist) writeStored(lsKey, Math.round(zoom * 100))
    slider.value = Math.round(zoom * 100)
    labelEl.textContent = `${Math.round(zoom * 100)}%`
    opts.onChange(zoom)
  }

  const minus = createCompactIconBtn('ri-subtract-line', t('office.zoomOut'), STATUS_BTN_SIZE, STATUS_BTN_ICON)
  minus.addEventListener('click', () => apply(zoom * 100 - STEP))

  const plus = createCompactIconBtn('ri-add-line', t('office.zoomIn'), STATUS_BTN_SIZE, STATUS_BTN_ICON)
  plus.addEventListener('click', () => apply(zoom * 100 + STEP))

  slider.addEventListener('input', () => apply(slider.value))

  labelEl.textContent = `${Math.round(zoom * 100)}%`
  el.append(minus, slider, plus, labelEl)

  if (opts.fitWidth) {
    // 与步进控件用分隔线分组的独立动作
    const sep = document.createElement('span')
    sep.className = 'scloud-office-zoom-sep'
    const fit = createCompactIconBtn('ri-fullscreen-line', t('office.zoomFit'), STATUS_BTN_SIZE, STATUS_BTN_ICON)
    fit.addEventListener('click', () => {
      const target = opts.fitWidth?.() ?? null
      if (target) apply(target * 100)
    })
    el.append(sep, fit)
  }

  return {
    el,
    get: () => zoom,
    set: (next: number) => apply(next * 100),
    reset: () => apply(100),
    fitTo: (next: number) => apply(next * 100),
  }
}

/**
 * 在编辑器滚动/内容容器上绑定键鼠缩放，返回解绑函数（编辑器 destroy 时调用）。
 *
 * - Ctrl / Cmd + 滚轮：指针所在编辑器内即响应（无需窗口已聚焦，
 *   多窗口并存时天然只作用于指针下的编辑器），配合 onWheelZoom 以指针为锚点
 * - Ctrl / Cmd + 加号 / 减号 / 0：放大 / 缩小 / 重置为 100%
 * - 键盘缩放挂窗口级（焦点在工具栏/状态栏时也能响应），由"本编辑器拥有焦点"判定
 * - 一律阻止浏览器自身的页面缩放
 */
export function bindZoomShortcuts(
  el: HTMLElement,
  ctrl: ZoomControl,
  opts: { onWheelZoom?: (next: number, prev: number, e: WheelEvent) => void } = {},
): () => void {
  /**
   * 键盘缩放是否由本编辑器响应：
   * 窗口带 .focused 类，或焦点/选中内容落在本编辑器内即视为"正在编辑它"。
   * （不再单看 .focused：窗口状态异常时会导致缩放整体失效）
   */
  const ownsKeyboardFocus = (): boolean => {
    if (!el.isConnected) return false
    const winEl = el.closest('.scloud-window')
    if (!winEl) return true
    if (winEl.classList.contains('focused')) return true
    return winEl.contains(document.activeElement)
  }

  const onWheel = (e: WheelEvent): void => {
    if (!e.ctrlKey && !e.metaKey) return
    if (!el.isConnected) return
    e.preventDefault() // 阻止浏览器页面缩放
    const prev = ctrl.get()
    ctrl.set(prev * (e.deltaY < 0 ? WHEEL_FACTOR : 1 / WHEEL_FACTOR))
    opts.onWheelZoom?.(ctrl.get(), prev, e)
  }

  const onKey = (e: KeyboardEvent): void => {
    if (!e.ctrlKey && !e.metaKey) return
    if (!ownsKeyboardFocus()) return
    if (e.key === '=' || e.key === '+') {
      e.preventDefault()
      ctrl.set(ctrl.get() + STEP / 100)
    } else if (e.key === '-' || e.key === '_') {
      e.preventDefault()
      ctrl.set(ctrl.get() - STEP / 100)
    } else if (e.key === '0') {
      e.preventDefault()
      ctrl.reset()
    }
  }

  el.addEventListener('wheel', onWheel, { passive: false })
  window.addEventListener('keydown', onKey)

  return () => {
    el.removeEventListener('wheel', onWheel)
    window.removeEventListener('keydown', onKey)
  }
}

/**
 * 编辑器底部状态栏（固定高度，不随内容滚动）。
 * @param opts.main    左侧内容（如工作表 tabs / 幻灯片页码导航），可选
 * @param opts.stats   中部信息区（如表格选区统计），推到缩放控件左侧，可选
 * @param opts.zoomEl  缩放控件元素（表格编辑器暂无缩放，可缺省）
 */
export function createOfficeStatusbar(opts: {
  main?: HTMLElement
  stats?: HTMLElement
  zoomEl?: HTMLElement
}): HTMLElement {
  const bar = document.createElement('div')
  bar.className = 'scloud-office-statusbar'
  const main = document.createElement('div')
  main.className = 'scloud-office-statusbar-main'
  if (opts.main) main.appendChild(opts.main)
  bar.append(main)
  if (opts.stats) {
    opts.stats.className = 'scloud-office-statusbar-stats'
    bar.appendChild(opts.stats)
  }
  if (opts.zoomEl) bar.appendChild(opts.zoomEl)
  return bar
}
