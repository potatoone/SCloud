/**
 * Desktop Drag — 桌面拖拽框选（rubber band）。
 *
 * 在桌面空白区域按下左键拖拽，出现选区框，
 * 与桌面图标发生交集的图标被选中。
 * 支持 Ctrl 键多选（保留已有选中的基础上追加）。
 */
// const:变量本身从不重新赋值(只有其属性被就地修改),
// 声明为 let 会掩盖"状态是共享单例"这一事实。
const dragState = {
  active: false,
  started: false,
  startX: 0,
  startY: 0,
  ctrlHeld: false,
  box: null as HTMLDivElement | null,
  container: null as HTMLElement | null,
  /** 拖拽开始时已选中的图标（Ctrl 追加模式下保留），非 Ctrl 模式为空集 */
  baseSelection: new Set<HTMLElement>(),
}

const DRAG_THRESHOLD = 5

// ---- 图标包围矩形缓存 ----
// mousemove 中对全部图标调用 getBoundingClientRect 会强制同步布局。
// 改为 mousedown 时缓存一次，拖拽期间仅做几何比较；滚动 / 尺寸变化时失效并按需重算。
interface CachedIcon { el: HTMLElement; rect: DOMRect }

let cachedIcons: CachedIcon[] = []
let cachedIconsContainer: HTMLElement | null = null

function cacheIconRects(container: HTMLElement): void {
  const icons: CachedIcon[] = []
  container.querySelectorAll<HTMLElement>('.desktop-icon').forEach((el) => {
    icons.push({ el, rect: el.getBoundingClientRect() })
  })
  cachedIcons = icons
  cachedIconsContainer = container
}

function invalidateIconRects(): void {
  cachedIcons = []
  cachedIconsContainer = null
}

/** document 级监听 — 每次拖拽开始时挂载，mouseup 时移除（此前永不移除，跨路由泄漏） */
let docMousemove: ((e: MouseEvent) => void) | null = null
let docMouseup: (() => void) | null = null
/** rect 失效监听只注册一次（拖拽监听会反复挂载/卸载，避免重复累积） */
let rectInvalidatorsRegistered = false

function attachDocListeners(): void {
  if (docMousemove || docMouseup) return

  // 任意可滚动容器滚动（scroll 不冒泡，用捕获阶段）或窗口尺寸变化时，缓存 rect 失效
  if (!rectInvalidatorsRegistered) {
    rectInvalidatorsRegistered = true
    document.addEventListener('scroll', invalidateIconRects, true)
    window.addEventListener('resize', invalidateIconRects)
  }

  docMousemove = (e: MouseEvent) => {
    if (!dragState.active || !dragState.container) return
    const { startX, startY, container, baseSelection } = dragState
    const dx = Math.abs(e.clientX - startX)
    const dy = Math.abs(e.clientY - startY)

    if (!dragState.started) {
      if (dx < DRAG_THRESHOLD && dy < DRAG_THRESHOLD) return
      dragState.started = true
      if (!dragState.ctrlHeld) clearSelection(container)
      const box = document.createElement('div')
      box.className = 'desktop-selection-box'
      document.body.appendChild(box)
      dragState.box = box
    }

    if (!dragState.box) return
    const left = Math.min(startX, e.clientX)
    const top = Math.min(startY, e.clientY)
    dragState.box.style.left = `${left}px`
    dragState.box.style.top = `${top}px`
    dragState.box.style.width = `${dx}px`
    dragState.box.style.height = `${dy}px`

    const rect = { left, top, right: left + dx, bottom: top + dy }
    // 使用 mousedown 时缓存的图标 rect；滚动/尺寸变化失效后按需重算一次
    if (cachedIconsContainer !== container) cacheIconRects(container)
    for (const { el, rect: r } of cachedIcons) {
      const intersects = r.left < rect.right && r.right > rect.left && r.top < rect.bottom && r.bottom > rect.top
      const isSelected = baseSelection.has(el)
      if (intersects) el.classList.add('selected')
      else if (!isSelected) el.classList.remove('selected')
    }
  }

  docMouseup = () => {
    if (!dragState.active) return
    // 是否真的画过选区框（决定收尾时要不要吞掉随后的 click）
    const boxSelected = dragState.started
    dragState.active = false
    if (dragState.box) { dragState.box.remove(); dragState.box = null }
    if (!dragState.started && !dragState.ctrlHeld) {
      if (dragState.container) clearSelection(dragState.container)
    }
    dragState.started = false
    dragState.container = null
    invalidateIconRects()
    // 拖拽结束 → 移除 document 级监听
    detachDocListeners()
    // mouseup 之后浏览器会补发一次 click，其目标为“按下点与松开点的共同祖先”
    // （即桌面容器/壁纸层），会被桌面的「点击空白清空选中」当成空白点击，
    // 把刚框选出的图标全部取消；这里在捕获阶段吞掉它。
    // 只有松开位置落在桌面页之外（如屏幕边缘）时 click 才够不到该处理器，
    // 这正是此前“必须拖到屏幕边缘才生效”的原因。
    if (boxSelected) swallowNextClick()
  }

  document.addEventListener('mousemove', docMousemove)
  document.addEventListener('mouseup', docMouseup)
}

function detachDocListeners(): void {
  if (docMousemove) {
    document.removeEventListener('mousemove', docMousemove)
    docMousemove = null
  }
  if (docMouseup) {
    document.removeEventListener('mouseup', docMouseup)
    docMouseup = null
  }
}

/** 清空选中 */
function clearSelection(container: HTMLElement): void {
  container.querySelectorAll('.desktop-icon.selected').forEach((el) => el.classList.remove('selected'))
}

/**
 * 吞掉下一次 click（捕获阶段），用于拖拽收尾：
 * 桌面容器上有「点击空白清空选中」，而拖拽松手后浏览器补发的 click
 * 目标正是容器/壁纸层，不拦截就会把拖拽产生的选中态清掉。
 * 与 icon-arrange.ts 中图标拖拽的吞点击处理一致。
 */
function swallowNextClick(): void {
  const swallow = (c: MouseEvent): void => {
    c.stopPropagation()
    c.preventDefault()
  }
  document.addEventListener('click', swallow, { capture: true, once: true })
  // 未补发 click（例如松手位置在窗口外）时也要摘掉监听，避免残留
  setTimeout(() => document.removeEventListener('click', swallow, { capture: true }), 0)
}

/** 获取当前选中的桌面图标元素列表 */
export function getSelectedDesktopIcons(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>('.desktop-icon.selected'))
}

/**
 * 在桌面图标区启用拖拽框选。
 * 在容器上 mousedown 空白处开始，mousemove 绘制选区框，mouseup 结束。
 */
export function enableDesktopDragSelect(container: HTMLElement): void {

  container.addEventListener('mousedown', (e: MouseEvent) => {
    if (e.button !== 0) return
    const target = e.target as HTMLElement
    // 点在图标上不触发框选
    if (target.closest('.desktop-icon')) return
    // 点在窗口上不触发
    if (target.closest('.scloud-window')) return
    // 点在小组件上不触发（拖拽/缩放由 widget-layer 处理）
    if (target.closest('.desktop-widget')) return

    dragState.active = true
    dragState.started = false
    dragState.startX = e.clientX
    dragState.startY = e.clientY
    dragState.ctrlHeld = e.ctrlKey || e.metaKey
    dragState.container = container
    // 记录当前已选中的图标（用于 Ctrl 追加模式）
    dragState.baseSelection = new Set<HTMLElement>(
      dragState.ctrlHeld
        ? Array.from(container.querySelectorAll<HTMLElement>('.desktop-icon.selected'))
        : []
    )
    // 缓存各图标 rect：拖拽期间只做几何比较，避免每次 mousemove 触发全量 reflow
    cacheIconRects(container)
    // 悬挂 document 级 mousemove/mouseup（此前后者从未挂载，桌面框选不生效）
    attachDocListeners()
  })
}
