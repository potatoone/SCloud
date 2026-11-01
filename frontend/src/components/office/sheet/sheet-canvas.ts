/**
 * sxl canvas 网格渲染器 — 虚拟滚动 + Pretext 行高预计算 + 冻结窗格。
 *
 * 只负责「画」与「命中」，不持有业务状态：数据模型（SxlSheet）、公式求值、
 * 选区/编辑状态由 sheet-editor.ts 通过 host 回调提供。
 * - 行高：Pretext（@chenglou/pretext）绕过 DOM reflow 预计算换行——
 *   prepare(text, font) 缓存字体度量后 layout 单次 ~0.0002ms 纯算术，
 *   文本换行时行自适应增高（旧 DOM 网格 nowrap + 固定行高的正道替代）。
 * - 虚拟滚动：前缀和 + 二分定位可视行列，只画窗口内格子。
 * - 视口跟随：canvas 是滚动容器的**绝对定位**子节点，会随内容一起滚走；
 *   因此每次滚动都把它重新钉在滚动视口左上（left/top = scrollX/scrollY），
 *   否则「滚一点网格就整体错位/空白」。
 * - 冻结窗格：主区 / 冻结行带 / 冻结列带 / 左上角 四段分别裁剪绘制，
 *   表头（列标 / 行号）同样分成「跟随滚动」与「钉住」两批。
 */
import {
  layoutWithLines,
  prepareWithSegments,
  type PreparedTextWithSegments,
} from '@chenglou/pretext'
import { cellKey, type SxlBorderStyle, type SxlCellStyle, type SxlSheet } from '@/lib/office/sheet-model'

export const GRID_FONT = '13px "Segoe UI", system-ui, sans-serif'
export const LINE_HEIGHT = 18
export const BASE_ROW_HEIGHT = 26
export const BASE_COL_WIDTH = 96
export const HEAD_COL_W = 44
const CELL_PAD_X = 8
/** 单元格缩进：每级宽度（px；≈ 一个汉字的宽度，与 Excel 的"字符级缩进"观感一致） */
export const CELL_INDENT_UNIT = 12
const INDENT_UNIT = CELL_INDENT_UNIT

/** 边框线型 → 线宽（hairline 倍数 = 物理像素）+ 虚线模式 + 是否双线 */
const BORDER_SPEC: Record<SxlBorderStyle, { w: number; dash?: number[]; double?: boolean }> = {
  thin: { w: 1 },
  medium: { w: 2 },
  thick: { w: 3 },
  dashed: { w: 1, dash: [5, 3] },
  dotted: { w: 1, dash: [1, 2.5] },
  double: { w: 1, double: true },
}

/** 单元格在视口内的矩形（canvas 内逻辑坐标）+ 是否可见 */
export interface ViewportCellRect {
  x: number
  y: number
  w: number
  h: number
  visible: boolean
}

/** 选区矩形（0 基、已归一化） */
export interface GridRect {
  r1: number
  c1: number
  r2: number
  c2: number
}

/** 远端协作者的单元格存在（编辑/选区高亮，不含自己） */
export interface RemotePresence {
  /** 活动格（编辑格或选区锚点） */
  r: number
  c: number
  /** 选区范围（已归一化），用于画高亮框；与编辑格一致即单格 */
  sel: GridRect
  /** 是否正在该格内联编辑 */
  editing: boolean
  name: string
  /** 协作色（hsl 串） */
  color: string
}

export interface GridHost {
  getSheet(): SxlSheet
  getCell(r: number, c: number): { text: string; style?: SxlCellStyle; isFormula: boolean; isError: boolean }
  coveredBy(r: number, c: number): { r: number; c: number } | null
  mergeSpan(r: number, c: number): { rs: number; cs: number } | null
  getSelection(): GridRect
  /** Ctrl 加选的附加选区（多选批量操作；可缺省） */
  getExtraSelections?(): GridRect[]
  getEditingCell(): { r: number; c: number } | null
  /** 远端协作者的单元格存在（编辑/选区高亮，不含自己；可缺省） */
  getRemotePresence?(): RemotePresence[]
  /** 冻结窗格：前 rows 行 / 前 cols 列固定（0/0 = 不冻结，可缺省） */
  getFreeze?(): { rows: number; cols: number } | null
  /**
   * 自动筛选状态（列头漏斗图标用；可缺省）：
   * - `inRange`：落在筛选区内的列（画淡色漏斗，Excel 同款"这列可筛选"）
   * - `active`：已设条件的列（漏斗高亮）
   */
  getFilterState?(): { inRange: Set<number>; active: Set<number> } | null
}

export interface HitCell {
  r: number
  c: number
  /** cell 普通格 / rowhead 行号 / colhead 列标 / corner 全选角 /
   *  colresize 列宽拖拽 / rowresize 行高拖拽 / fill 填充柄 / filter 列头筛选按钮 */
  zone: 'cell' | 'rowhead' | 'colhead' | 'corner' | 'colresize' | 'rowresize' | 'fill' | 'filter'
}

/** 表头分隔线热区（逻辑 px；拖拽改列宽 / 行高的命中带宽，左右各半） */
const RESIZE_HIT = 4
/** 列头筛选漏斗按钮：宽 14，右内边距 4；列太窄（<40）时既不画也不接管点击 */
const FILTER_BTN_W = 14
const FILTER_BTN_PAD = 4
const FILTER_BTN_MIN_COL = 40
/** 填充柄命中半径（逻辑 px；画出来的方块是 6×6，命中放大到 10 好拖） */
const FILL_HIT = 5

/** 溢出文本：单行左对齐文本超宽时跨右侧空邻格显示；延后到所有窗格画完后统一绘制 */
interface OverflowText {
  text: string
  x: number
  y: number
  clipX: number
  clipY: number
  clipW: number
  clipH: number
  color: string
  font: string
  underline: boolean
}

/** 绘制期共享上下文（一次 paint 内不变） */
interface PaintCtx {
  C: Record<'line' | 'head' | 'headText' | 'text' | 'surface' | 'primary' | 'error' | 'frozen', string>
  sel: { r1: number; c1: number; r2: number; c2: number }
  editing: { r: number; c: number } | null
  /** 网格线线宽（逻辑单位 = 1/scale）：让网格线恒为 1 物理像素（hairline），
   *  不随 devicePixelRatio / zoom 放大变粗（最细、对齐 Excel 观感） */
  hairline: number
  /** 本帧收集的溢出文本（逐格绘制时右侧邻格的底色会盖掉溢出部分，必须延后） */
  overflows: OverflowText[]
}

function colLabel(c: number): string {
  let s = ''
  let n = c
  while (n >= 0) {
    s = String.fromCharCode((n % 26) + 65) + s
    n = Math.floor(n / 26) - 1
  }
  return s
}

/**
 * 两端对齐绘制：把一行文字用**均分字间隙**的方式撑满给定宽度。
 * canvas 没有 text-align:justify，逐字量宽后递推定位即可；
 * 只有样式为 justify 的单元格会走这里，每帧多几次 measureText 可以接受。
 */
function drawJustifiedText(
  g: CanvasRenderingContext2D,
  text: string,
  x: number,
  width: number,
  y: number,
): void {
  const chars = [...text]
  if (chars.length < 2) {
    g.fillText(text, x, y)
    return
  }
  const widths = chars.map((ch) => g.measureText(ch).width)
  const total = widths.reduce((a, b) => a + b, 0)
  // 末字不参与均分（否则行尾会多出一段空隙）
  const gap = (width - total) / (chars.length - 1)
  let cx = x
  for (let i = 0; i < chars.length; i++) {
    g.fillText(chars[i]!, cx, y)
    cx += widths[i]! + gap
  }
}

function withAlpha(rgb: string, alpha: number): string {
  const m = /^#([0-9a-f]{6})$/i.exec(rgb.trim())
  if (!m) return rgb
  const v = parseInt(m[1]!, 16)
  return `rgba(${(v >> 16) & 255},${(v >> 8) & 255},${v & 255},${alpha})`
}

export class CanvasGrid {
  readonly canvas: HTMLCanvasElement
  readonly spacer: HTMLDivElement
  private readonly scrollEl: HTMLDivElement
  private ctx: CanvasRenderingContext2D
  private host: GridHost
  private sheet: SxlSheet

  private colX: number[] = []
  private rowY: number[] = []
  private rowH: number[] = []

  private static cache = new Map<string, PreparedTextWithSegments>()
  private static cacheOrder: string[] = []

  scrollX = 0
  scrollY = 0
  viewW = 0
  viewH = 0
  /**
   * 缩放系数（1 = 100%）。**渲染层缩放而非 CSS transform**——
   * transform 会把 canvas 位图拉花（文字发虚），这里把 zoom 并入
   * devicePixelRatio 一起做 setTransform，矢量重绘保证文字清晰；
   * 命中测试与滚动同步都按 zoom 换算回逻辑坐标。
   */
  zoom = 1

  /** 冻结窗格：行数 / 列数与其在视口内的宽高（relayout 时刷新） */
  private freezeRows = 0
  private freezeCols = 0
  private freezeW = 0
  private freezeH = 0
  /** 主题变化触发的重绘是否已在帧队列中（rAF 合帧，避免连发多次 paint） */
  private themePaintQueued = false

  constructor(host: GridHost, scrollEl: HTMLDivElement) {
    this.host = host
    this.sheet = host.getSheet()
    this.scrollEl = scrollEl
    this.canvas = document.createElement('canvas')
    this.canvas.className = 'scloud-sxl-canvas'
    // canvas 默认不可聚焦 → 不设 tabindex 时 grid.canvas.focus() 是空操作，
    // 方向键导航、直接键入、Ctrl+C/V 全部失效（焦点一直在 body）
    this.canvas.tabIndex = 0
    this.spacer = document.createElement('div')
    this.spacer.className = 'scloud-sxl-spacer'
    scrollEl.appendChild(this.canvas)
    scrollEl.appendChild(this.spacer)
    this.ctx = this.canvas.getContext('2d')!
    this.relayout()

    // 主题切换（:root 的 dark 类 / 用户自定义色的内联变量）不经过任何滚动或
    // 交互，canvas 不会重绘 —— 屏幕上停留的还是旧配色帧（如坐标轴颜色）。
    // 监听根元素的 class / style 变化，rAF 合帧后重绘一次；canvas 脱离文档
    // （编辑窗口关闭）后自动断开观察器，不依赖调用方显式销毁。
    const themeObserver = new MutationObserver(() => {
      if (!this.canvas.isConnected) {
        themeObserver.disconnect()
        return
      }
      if (this.themePaintQueued) return
      this.themePaintQueued = true
      requestAnimationFrame(() => {
        this.themePaintQueued = false
        if (this.canvas.isConnected) this.paint()
      })
    })
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class', 'style'],
    })
  }

  setSheet(sheet: SxlSheet): void {
    this.sheet = sheet
    this.relayout()
  }

  /** 滚动位置同步（同时把 canvas 重新钉到视口左上） */
  scrollTo(x: number, y: number): void {
    this.scrollX = x
    this.scrollY = y
    this.syncOffset()
  }

  /** 列前缀和 + 行高（Pretext 预计算）+ spacer 滚动范围；内容变化后调用 */
  relayout(): void {
    const s = this.sheet
    this.colX = new Array(s.cols + 1)
    this.colX[0] = HEAD_COL_W
    for (let c = 0; c < s.cols; c++) {
      this.colX[c + 1] = this.colX[c]! + (s.colWidths?.[String(c)] ?? BASE_COL_WIDTH)
    }

    // 行高预算：只遍历真实存在的单元格（按行聚合），避免 rows×cols 全表扫描
    // ——插入大量行后仍是一次 O(单元格数) 的遍历
    const colsByRow = new Map<number, number[]>()
    for (const key of Object.keys(s.cells)) {
      const i = key.indexOf(':')
      const r = Number(key.slice(0, i))
      if (!Number.isInteger(r)) continue
      const c = Number(key.slice(i + 1))
      if (!Number.isInteger(c)) continue
      const list = colsByRow.get(r)
      if (list) list.push(c)
      else colsByRow.set(r, [c])
    }
    this.rowH = new Array(s.rows)
    for (let r = 0; r < s.rows; r++) this.rowH[r] = this.measureRow(r, colsByRow.get(r))

    this.rowY = new Array(s.rows + 1)
    this.rowY[0] = BASE_ROW_HEIGHT
    for (let r = 0; r < s.rows; r++) this.rowY[r + 1] = this.rowY[r]! + this.rowH[r]!
    // spacer 用 CSS px（逻辑尺寸 × 缩放）撑出滚动范围
    this.spacer.style.width = `${Math.round(this.colX[s.cols]! * this.zoom)}px`
    this.spacer.style.height = `${Math.round(this.rowY[s.rows]! * this.zoom)}px`

    const f = this.host.getFreeze?.() ?? null
    this.freezeRows = Math.max(0, Math.min(f?.rows ?? 0, s.rows - 1))
    this.freezeCols = Math.max(0, Math.min(f?.cols ?? 0, s.cols - 1))
    this.freezeW = this.freezeCols > 0 ? this.colX[this.freezeCols]! - HEAD_COL_W : 0
    this.freezeH = this.freezeRows > 0 ? this.rowY[this.freezeRows]! - BASE_ROW_HEIGHT : 0
  }

  /** 按内容算该行需要的高度（忽略显式行高，自适应与自动测量共用） */
  private measureRowContent(r: number, cols?: number[]): number {
    const s = this.sheet
    let max = BASE_ROW_HEIGHT
    if (!cols) return max
    for (const c of cols) {
      if (c >= s.cols) continue
      const span = this.host.mergeSpan(r, c)
      // 被合并覆盖的格不参与测量；合并锚点要按**合并后总宽**测量，
      // 否则跨列合并的文本按单列宽换行 → 行高被高估，跨行合并则被整体跳过 → 文本截断
      if (!span && this.host.coveredBy(r, c)) continue
      if (!s.cells[cellKey(r, c)]) continue
      const info = this.host.getCell(r, c)
      if (!info.text) continue
      const width = span && span.cs > 1 ? this.cellRect(r, c).w : this.colWidth(c)
      const lines = this.lineCountOf(r, c, width - CELL_PAD_X * 2)
      const lh = this.lineHeightOf(this.sheet.cells[cellKey(r, c)]?.s)
      max = Math.max(max, lines * lh + 8)
    }
    return Math.round(max)
  }

  private measureRow(r: number, cols?: number[]): number {
    const explicit = this.sheet.rowHeights?.[String(r)]
    // 必须判 undefined 而不是真值：行高 0 就是"隐藏行"（筛选与手工隐藏共用这套语义），
    // 用 `if (explicit)` 会把 0 当成"未设置"→ 掉回内容高度 → 隐藏行照样画出来
    if (explicit !== undefined) return explicit
    return this.measureRowContent(r, cols)
  }

  /**
   * 双击列标分隔线 → 自适应列宽（按该列已有内容的单行宽度，Excel 同款）。
   * 只测"有值的格"，不遍历整列（默认 5000 行会把双击卡住）。
   */
  autofitCol(c: number): number {
    const s = this.sheet
    const g = this.ctx
    let max = this.colWidth(c)
    let seen = false
    g.save()
    for (const [key, cell] of Object.entries(s.cells)) {
      const [rs, cs] = key.split(':')
      if (Number(cs) !== c) continue
      const r = Number(rs)
      const info = this.host.getCell(r, c)
      if (!info.text) continue
      // 跨列合并的锚点不该被单列宽度约束（它管的是整块宽度）
      const span = this.host.mergeSpan(r, c)
      if (span && span.cs > 1) continue
      g.font = this.fontOf(cell.s)
      // 自动换行显式开启时取最长的行（与渲染口径一致）；默认单行测量
      const wrap = cell.s?.wrap === true
      const text = wrap
        ? this.layoutLines(info.text, Math.max(8, 600)).lines.map((l) => l.text).sort((a, b) => b.length - a.length)[0] ?? info.text
        : info.text
      const w = g.measureText(text).width + CELL_PAD_X * 2 + 2
      if (w > max) max = w
      seen = true
    }
    g.restore()
    // 没内容 → 保持原宽（Excel 双击空列也是保持/回默认宽）
    return seen ? Math.round(Math.min(600, Math.max(24, max))) : Math.round(this.colWidth(c))
  }

  /** 双击行号分隔线 → 自适应行高（按该行内容换行后的行数） */
  autofitRow(r: number): number {
    const s = this.sheet
    const cols: number[] = []
    for (const key of Object.keys(s.cells)) {
      const [rs, cs] = key.split(':')
      if (Number(rs) === r) cols.push(Number(cs))
    }
    if (!cols.length) return BASE_ROW_HEIGHT
    return this.measureRowContent(r, cols)
  }

  private preparedOf(text: string): PreparedTextWithSegments {
    let p = CanvasGrid.cache.get(text)
    if (!p) {
      p = prepareWithSegments(text, GRID_FONT)
      CanvasGrid.cache.set(text, p)
      CanvasGrid.cacheOrder.push(text)
      if (CanvasGrid.cacheOrder.length > 4000) {
        CanvasGrid.cache.clear()
        CanvasGrid.cacheOrder = []
      }
    }
    return p
  }

  private layoutLines(text: string, width: number) {
    return layoutWithLines(this.preparedOf(text), Math.max(8, width), LINE_HEIGHT)
  }

  /** 单元格字体串（字号 / 粗体 / 斜体；缺省与 GRID_FONT 一致） */
  private fontOf(s?: { bold?: boolean; italic?: boolean; fontSize?: number }): string {
    const size = s?.fontSize ?? 13
    return `${s?.italic ? 'italic ' : ''}${s?.bold ? '700 ' : ''}${size}px "Segoe UI", system-ui, sans-serif`
  }

  /** 行高：随字号放大（大字号用固定 18 会叠行） */
  private lineHeightOf(s?: { fontSize?: number }): number {
    return Math.max(LINE_HEIGHT, Math.round((s?.fontSize ?? 13) * 1.4))
  }

  /** 单元格文本行数（自动换行关闭 → 恒 1 行，与 Excel 一致） */
  private lineCountOf(r: number, c: number, width: number): number {
    const info = this.host.getCell(r, c)
    if (!info.text) return 0
    if (this.sheet.cells[cellKey(r, c)]?.s?.wrap !== true) return 1
    return this.layoutLines(info.text, width).lineCount
  }

  /**
   * 文本溢出跨度（px）：从本格右侧起收集「无内容且不属于合并」的邻格宽度；
   * 遇到有内容（值/公式）、合并覆盖或表尾即停。隐藏列（宽 0）自然跳过。
   * 只有样式没有内容的格不拦截 —— 与 Excel 一致（格式不挡溢出）。
   */
  private overflowSpan(r: number, c: number): number {
    const s = this.sheet
    let w = 0
    const last = Math.min(s.cols - 1, c + 64)
    for (let c2 = c + 1; c2 <= last; c2++) {
      const cell = s.cells[cellKey(r, c2)]
      if (cell && (cell.v !== undefined || cell.f !== undefined)) break
      if (this.host.coveredBy(r, c2)) break
      w += this.colWidth(c2)
    }
    return w
  }

  colWidth(c: number): number {
    return this.sheet.colWidths?.[String(c)] ?? BASE_COL_WIDTH
  }

  get totalWidth(): number {
    return this.colX[this.sheet.cols]!
  }

  get totalHeight(): number {
    return this.rowY[this.sheet.rows]!
  }

  /** 冻结列带宽度（0 = 未冻结）：滚动定位时要把它让开 */
  get frozenWidth(): number {
    return this.freezeW
  }

  /** 冻结行带高度（0 = 未冻结） */
  get frozenHeight(): number {
    return this.freezeH
  }

  /**
   * canvas 是滚动容器内的绝对定位节点 → 会随内容一起滚走。
   * 每次滚动 / 重绘都把它钉回滚动视口左上（与 paint 内的 -scroll 偏移配套）。
   */
  private syncOffset(): void {
    // 逻辑偏移 → CSS px（滚动容器的坐标系不随缩放变化）
    this.canvas.style.left = `${Math.round(this.scrollX * this.zoom)}px`
    this.canvas.style.top = `${Math.round(this.scrollY * this.zoom)}px`
  }

  /** 设置缩放（1 = 100%）；会重算视口逻辑尺寸并整屏重绘 */
  setZoom(zoom: number): void {
    const next = Math.max(0.25, Math.min(4, zoom))
    if (Math.abs(next - this.zoom) < 1e-6) return
    this.zoom = next
    this.relayout()
    this.resize()
  }

  resize(): void {
    const dpr = window.devicePixelRatio || 1
    const cw = this.scrollEl.clientWidth
    const ch = this.scrollEl.clientHeight
    // 视口"逻辑尺寸" = CSS 尺寸 ÷ 缩放（画得更少 = 看得更大）
    this.viewW = cw / this.zoom
    this.viewH = ch / this.zoom
    this.canvas.width = Math.max(1, Math.round(cw * dpr))
    this.canvas.height = Math.max(1, Math.round(ch * dpr))
    this.canvas.style.width = `${cw}px`
    this.canvas.style.height = `${ch}px`
    this.paint()
  }

  /**
   * 命中测试。冻结区内的点按「钉住」坐标换算（不叠加滚动量），
   * 否则点在冻结行上会命中滚到它下面的那一行。
   */
  hitTest(clientX: number, clientY: number): HitCell | null {
    const rect = this.canvas.getBoundingClientRect()
    // CSS px → 逻辑 px（缩放后同一屏位置对应更大的逻辑坐标跨度）
    const vx = (clientX - rect.left) / this.zoom
    const vy = (clientY - rect.top) / this.zoom
    const x = vx <= HEAD_COL_W + this.freezeW ? vx : vx + this.scrollX
    const y = vy <= BASE_ROW_HEIGHT + this.freezeH ? vy : vy + this.scrollY
    const s = this.sheet
    if (vx < HEAD_COL_W && vy < BASE_ROW_HEIGHT) return { r: 0, c: 0, zone: 'corner' }
    if (vy < BASE_ROW_HEIGHT) {
      const c = this.colAt(x)
      if (c === null) return null
      // 列宽拖拽：边界两侧各 RESIZE_HIT（只认右边界的话，落在边界右侧 4px
      // 会算成下一列，热区实际只有一半，很难抓到）
      if (Math.abs(x - this.colX[c + 1]!) <= RESIZE_HIT) return { r: 0, c, zone: 'colresize' }
      if (c > 0 && Math.abs(x - this.colX[c]!) <= RESIZE_HIT) return { r: 0, c: c - 1, zone: 'colresize' }
      // 筛选漏斗在列标右侧（必须在 colresize 之后判：贴边拖动优先于点漏斗）
      if (this.filterBtnAt(c, x - this.colX[c]!, this.colWidth(c))) return { r: 0, c, zone: 'filter' }
      return { r: 0, c, zone: 'colhead' }
    }
    if (vx < HEAD_COL_W) {
      const r = this.rowAt(y)
      if (r === null) return null
      if (Math.abs(y - this.rowY[r + 1]!) <= RESIZE_HIT) return { r, c: 0, zone: 'rowresize' }
      if (r > 0 && Math.abs(y - this.rowY[r]!) <= RESIZE_HIT) return { r: r - 1, c: 0, zone: 'rowresize' }
      return { r, c: 0, zone: 'rowhead' }
    }
    const c = this.colAt(x)
    const r = this.rowAt(y)
    if (r === null || c === null) return null
    // 填充柄在主选区的**右下角顶点**上 —— 该点按坐标算属于下一行下一列，
    // 所以必须用视口坐标对顶点做命中，不能等命中到 sel 的右下角格子
    // （否则柄永远被下一格抢走，拖拽填充形同不存在）
    const sel = this.host.getSelection()
    // 填充柄同样按视口坐标（冻结区内的柄不能被滚动带走）
    const hp = this.cellViewportRect(sel.r2, sel.c2)
    const hx = hp.x + hp.w
    const hy = hp.y + hp.h
    if (Math.abs(vx - hx) <= FILL_HIT && Math.abs(vy - hy) <= FILL_HIT) {
      return { r: sel.r2, c: sel.c2, zone: 'fill' }
    }
    return { r: Math.min(r, s.rows - 1), c: Math.min(c, s.cols - 1), zone: 'cell' }
  }

  /** 列头筛选漏斗的命中（几何与绘制共用；不在筛选区内的列没有按钮） */
  private filterBtnAt(c: number, offsetX: number, colW: number): boolean {
    if (colW < FILTER_BTN_MIN_COL) return false
    if (!this.host.getFilterState?.()?.inRange.has(c)) return false
    return offsetX >= colW - FILTER_BTN_PAD - FILTER_BTN_W && offsetX <= colW - FILTER_BTN_PAD
  }

  /** 漏斗路径（cx / cy 为中心；纯路径绘制，不依赖图标字体） */
  private funnelPath(g: CanvasRenderingContext2D, cx: number, cy: number): void {
    const y1 = cy - 4
    g.beginPath()
    g.moveTo(cx - 4.5, y1)
    g.lineTo(cx + 4.5, y1)
    g.lineTo(cx + 1.5, y1 + 4)
    g.lineTo(cx + 1.5, y1 + 6.5)
    g.lineTo(cx - 1.5, y1 + 8)
    g.lineTo(cx - 1.5, y1 + 4)
    g.closePath()
    g.fill()
  }

  private colAt(x: number): number | null {
    if (x < HEAD_COL_W) return null
    let lo = 0
    let hi = this.sheet.cols
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (this.colX[mid + 1]! <= x) lo = mid + 1
      else hi = mid
    }
    return lo < this.sheet.cols ? lo : null
  }

  private rowAt(y: number): number | null {
    if (y < BASE_ROW_HEIGHT) return null
    let lo = 0
    let hi = this.sheet.rows
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (this.rowY[mid + 1]! <= y) lo = mid + 1
      else hi = mid
    }
    return lo < this.sheet.rows ? lo : null
  }

  /** 内容坐标下的单元格矩形（含合并跨度） */
  cellRect(r: number, c: number): { x: number; y: number; w: number; h: number } {
    const span = this.host.mergeSpan(r, c)
    const w = span && span.cs > 1 ? this.colX[c + span.cs]! - this.colX[c]! : this.colWidth(c)
    const h = span && span.rs > 1 ? this.rowY[r + span.rs]! - this.rowY[r]! : this.rowH[r]!
    return { x: this.colX[c]!, y: this.rowY[r]!, w, h }
  }

  /**
   * 单元格在**视口内**的矩形（canvas 内逻辑坐标）——冻结窗格感知。
   *
   * 冻结行/列是钉住的（不减滚动量），滚动区才减；同时给出 visible：
   * 被行号列 / 列标 / 冻结带遮住或已滚出视口时为 false。
   * 选区、填充柄命中、编辑覆盖层定位三处必须共用这一个口径，
   * 否则冻结窗格内的单元格会出现"画布钉住、覆盖层跟着滚走"的错位。
   */
  cellViewportRect(r: number, c: number): ViewportCellRect {
    const rect = this.cellRect(r, c)
    const frozenRow = r < this.freezeRows
    const frozenCol = c < this.freezeCols
    const x = frozenCol ? rect.x : rect.x - this.scrollX
    const y = frozenRow ? rect.y : rect.y - this.scrollY
    // 可视区左/上边界：非冻结部分还要让开冻结带（冻结带绘制在主区之上）
    const x0 = HEAD_COL_W + (frozenCol ? 0 : this.freezeW)
    const y0 = BASE_ROW_HEIGHT + (frozenRow ? 0 : this.freezeH)
    const visible = x + rect.w > x0 && y + rect.h > y0 && x < this.viewW && y < this.viewH
    return { x, y, w: rect.w, h: rect.h, visible }
  }

  private themeColors(): PaintCtx['C'] {
    const css = getComputedStyle(document.documentElement)
    const pick = (name: string, fallback: string): string =>
      css.getPropertyValue(name).trim() || fallback
    return {
      line: pick('--md-sys-color-outline-variant', '#ddd'),
      head: pick('--md-sys-color-surface-container', '#f0f0f0'),
      headText: pick('--md-sys-color-on-surface', '#111'),
      text: pick('--md-sys-color-on-surface', '#111'),
      surface: pick('--scloud-office-canvas', '#fff'),
      primary: pick('--md-sys-color-primary', '#2c53f1'),
      error: pick('--md-sys-color-error', '#c00'),
      frozen: pick('--md-sys-color-outline', '#79747e'),
    }
  }

  /** 单个格子：底 / 文本 / 网格线（px,py 为 canvas 内坐标） */
  private paintCell(r: number, c: number, px: number, py: number, p: PaintCtx): void {
    const g = this.ctx
    if (this.host.coveredBy(r, c)) return
    const cell = this.sheet.cells[cellKey(r, c)]
    const rect = this.cellRect(r, c)
    // 隐藏行列（尺寸 0）：底/文本/网格线都不画 —— 负宽高的 strokeRect 仍会留下 1px 竖线
    if (rect.w <= 0 || rect.h <= 0) return
    g.fillStyle = cell?.s?.bg ?? p.C.surface
    g.fillRect(px, py, rect.w, rect.h)
    if (!p.editing || p.editing.r !== r || p.editing.c !== c) {
      const info = this.host.getCell(r, c)
      if (info.text) {
        // 文本裁剪到本格（合并区/行高不够时不越界画到下方格子）
        g.save()
        g.beginPath()
        g.rect(px, py, rect.w, rect.h)
        g.clip()
        g.font = this.fontOf(cell?.s)
        // 对齐与缩进决定"内容盒"：缩进从对齐方向的边缘推进来（左对齐从左、右对齐从右），
        // 换行宽度也按内容盒算，否则缩进后换行位置与显示位置对不上
        const align = cell?.s?.align ?? 'left'
        const indentPx = Math.max(0, cell?.s?.indent ?? 0) * INDENT_UNIT
        const boxLeft = px + CELL_PAD_X + (align === 'right' ? 0 : indentPx)
        const boxRight = px + rect.w - CELL_PAD_X - (align === 'right' ? indentPx : 0)
        const boxW = Math.max(0, boxRight - boxLeft)
        // 换行：显式开启（wrap === true，工具栏「自动换行」/导入样式）才列内换行；
        // 默认（未设置 / false）= Excel 默认行为 —— 单行显示，超宽溢出到右侧空邻格
        const wrapOn = cell?.s?.wrap === true
        const wrapped = wrapOn ? this.layoutLines(info.text, boxW) : null
        const lines = wrapped && wrapped.lineCount > 1 ? wrapped.lines.map((l) => l.text) : [info.text]
        const lh = this.lineHeightOf(cell?.s)
        const visible = wrapOn ? Math.max(1, Math.floor((rect.h - 4) / lh)) : 1
        const color = info.isError
          ? p.C.error
          : cell?.s?.color ?? (info.isFormula ? p.C.primary : p.C.text)
        g.fillStyle = color
        const shown = lines.slice(0, visible)
        // 垂直对齐：Excel 默认 bottom；top/middle 按样式
        const valign = cell?.s?.valign ?? 'bottom'
        const startY =
          valign === 'top'
            ? py + lh / 2 + 2
            : valign === 'middle'
              ? py + rect.h / 2 - (shown.length * lh) / 2 + lh / 2
              : py + rect.h - (shown.length * lh) + lh / 2 - 2
        shown.forEach((ln, i) => {
          const lw = g.measureText(ln).width
          const y = startY + i * lh
          // 两端对齐（justify）：多行时除末行外撑满（Excel 同此）；单行也撑，
          // 否则"两端对齐"在单行单元格上看着毫无反应。
          // 分散对齐（distributed）：每一行都撑满，含末行 / 单行。
          const stretch =
            (align === 'justify' && (shown.length === 1 || i < shown.length - 1)) ||
            align === 'distributed'
          if (stretch && lw > 0 && lw < boxW) {
            drawJustifiedText(g, ln, boxLeft, boxW, y)
            // 下划线：canvas 无 text-decoration，手画一条底线（撑满内容宽）
            if (cell?.s?.underline) g.fillRect(boxLeft, y + 6, boxW, 1)
            return
          }
          const tx =
            align === 'right'
              ? boxRight - lw
              : align === 'center'
                ? boxLeft + (boxW - lw) / 2
                : boxLeft
          // —— 溢出显示（Excel 默认行为）：默认单行、左对齐、文本超宽时跨右侧
          // 「无内容且不属于合并」的邻格显示。延后到本帧末尾统一绘制（逐格绘制时
          // 邻格后画的底色会盖掉溢出部分）；右对齐（数字）与换行格不溢出。
          if (!wrapOn && shown.length === 1 && align === 'left' && lw > boxW && boxW > 0) {
            const span = this.overflowSpan(r, c)
            let overRight = px + rect.w + span
            // 冻结列上的单元格：溢出不得越过冻结窗格边界
            if (c < this.freezeCols) overRight = Math.min(overRight, HEAD_COL_W + this.freezeW)
            const overW = overRight - (px + rect.w)
            if (overW > 0) {
              p.overflows.push({
                text: ln,
                x: boxLeft,
                y,
                clipX: px,
                clipY: py,
                clipW: rect.w + overW,
                clipH: rect.h,
                color,
                font: g.font,
                underline: !!cell?.s?.underline,
              })
              return
            }
          }
          g.fillText(ln, tx, y)
          // 下划线：canvas 无 text-decoration，手画一条底线
          if (cell?.s?.underline) {
            g.fillRect(tx, y + 6, lw, 1)
          }
        })
        g.font = GRID_FONT
        g.restore()
      }
    }
    g.strokeStyle = p.C.line
    // hairline：恒 1 物理像素，偏移半线宽对齐像素边界（单线条 L 形）
    g.lineWidth = p.hairline
    const hl = p.hairline / 2
    // 单线条网格：每格只画「右边线 + 下边线」（L 形）。
    // 若每格画完整矩形边框，相邻两格的「右边线 + 左边线」会在分隔处并排成
    // 2 物理像素的双线，使内部网格线比边界线粗一倍；只画右/下则每条共享边
    // 恰好描一次。内容区的最左/最上边界由 paint 末尾的表头边界线补齐。
    g.beginPath()
    g.moveTo(px + rect.w - hl, py)
    g.lineTo(px + rect.w - hl, py + rect.h)
    g.moveTo(px, py + rect.h - hl)
    g.lineTo(px + rect.w, py + rect.h - hl)
    g.stroke()
  }

  /**
   * 单个格子：边框（独立 pass）。
   *
   * 边框居中在单元格边界（线宽一半在内、一半在外）。若与背景同遍绘制，越界到
   * 相邻格的半条线会被「后绘制」的相邻格 fillRect 覆盖，导致 right/bottom 只剩
   * 半条、top/left 完整 —— 四边粗细长短不一。因此边框单独成一遍，放在所有
   * 背景 / 网格线之后绘制，越界部分盖在已画完的相邻格上，四边一致。
   */
  private paintCellBorder(r: number, c: number, px: number, py: number, p: PaintCtx): void {
    const g = this.ctx
    if (this.host.coveredBy(r, c)) return
    const cell = this.sheet.cells[cellKey(r, c)]
    const rect = this.cellRect(r, c)
    if (rect.w <= 0 || rect.h <= 0) return
    const border = cell?.s?.border
    if (!border) return
    const spec = BORDER_SPEC[border.style ?? 'thin']
    // 线宽用物理像素（hairline 倍数），不随 devicePixelRatio / zoom 放大变粗
    const lw = spec.w * p.hairline
    g.strokeStyle = border.color ?? p.C.headText
    g.lineWidth = lw
    g.setLineDash(spec.dash ?? [])
    g.beginPath()
    if (border.top) {
      g.moveTo(px, py)
      g.lineTo(px + rect.w, py)
    }
    if (border.bottom) {
      g.moveTo(px, py + rect.h)
      g.lineTo(px + rect.w, py + rect.h)
    }
    if (border.left) {
      g.moveTo(px, py)
      g.lineTo(px, py + rect.h)
    }
    if (border.right) {
      g.moveTo(px + rect.w, py)
      g.lineTo(px + rect.w, py + rect.h)
    }
    g.stroke()
    // 双线：边界内侧再画一条，间距 2 物理像素
    if (spec.double) {
      const gap = 2 * p.hairline
      g.beginPath()
      if (border.top) {
        g.moveTo(px, py + gap)
        g.lineTo(px + rect.w, py + gap)
      }
      if (border.bottom) {
        g.moveTo(px, py + rect.h - gap)
        g.lineTo(px + rect.w, py + rect.h - gap)
      }
      if (border.left) {
        g.moveTo(px + gap, py)
        g.lineTo(px + gap, py + rect.h)
      }
      if (border.right) {
        g.moveTo(px + rect.w - gap, py)
        g.lineTo(px + rect.w - gap, py + rect.h)
      }
      g.stroke()
    }
    g.setLineDash([])
  }

  paint(): void {
    const g = this.ctx
    const s = this.sheet
    this.syncOffset()
    // dpr × zoom：一次变换同时覆盖高清屏与缩放（矢量重绘，文字不糊）
    const scale = (window.devicePixelRatio || 1) * this.zoom
    g.setTransform(scale, 0, 0, scale, 0, 0)
    g.clearRect(0, 0, this.viewW, this.viewH)
    g.font = GRID_FONT
    g.textBaseline = 'middle'
    g.textAlign = 'left'

    const C = this.themeColors()
    const p: PaintCtx = {
      C,
      sel: this.host.getSelection(),
      editing: this.host.getEditingCell(),
      hairline: 1 / scale,
      overflows: [],
    }

    const c0 = Math.max(0, this.upperBound(this.colX, this.scrollX) - 1)
    const c1 = Math.min(s.cols - 1, this.upperBound(this.colX, this.scrollX + this.viewW))
    const r0 = Math.max(0, this.upperBound(this.rowY, this.scrollY) - 1)
    const r1 = Math.min(s.rows - 1, this.upperBound(this.rowY, this.scrollY + this.viewH))
    const fr = this.freezeRows
    const fc = this.freezeCols

    // ---- 主区（冻结行 / 列留给各自的冻结层绘制） ----
    for (let r = r0; r <= r1; r++) {
      if (r < fr) continue
      for (let c = c0; c <= c1; c++) {
        if (c < fc) continue
        this.paintCell(r, c, this.colX[c]! - this.scrollX, this.rowY[r]! - this.scrollY, p)
      }
    }

    // ---- 冻结行带（横向跟随滚动，纵向钉在表头下方） ----
    if (fr > 0) {
      g.save()
      g.beginPath()
      g.rect(HEAD_COL_W + this.freezeW, BASE_ROW_HEIGHT, Math.max(0, this.viewW - HEAD_COL_W - this.freezeW), this.freezeH)
      g.clip()
      for (let r = 0; r < fr; r++) {
        for (let c = c0; c <= c1; c++) {
          if (c < fc) continue
          this.paintCell(r, c, this.colX[c]! - this.scrollX, this.rowY[r]!, p)
        }
      }
      g.restore()
    }
    // ---- 冻结列带（纵向跟随滚动，横向钉在行号右侧） ----
    if (fc > 0) {
      g.save()
      g.beginPath()
      g.rect(HEAD_COL_W, BASE_ROW_HEIGHT + this.freezeH, this.freezeW, Math.max(0, this.viewH - BASE_ROW_HEIGHT - this.freezeH))
      g.clip()
      for (let c = 0; c < fc; c++) {
        for (let r = r0; r <= r1; r++) {
          if (r < fr) continue
          this.paintCell(r, c, this.colX[c]!, this.rowY[r]! - this.scrollY, p)
        }
      }
      g.restore()
    }
    // ---- 左上角交叠区（横纵都不滚动） ----
    if (fr > 0 && fc > 0) {
      g.save()
      g.beginPath()
      g.rect(HEAD_COL_W, BASE_ROW_HEIGHT, this.freezeW, this.freezeH)
      g.clip()
      for (let r = 0; r < fr; r++) {
        for (let c = 0; c < fc; c++) this.paintCell(r, c, this.colX[c]!, this.rowY[r]!, p)
      }
      g.restore()
    }

    // ---- 边框 pass：在所有背景 / 网格线之后统一绘制，居中边框的越界部分盖在
    // 已画完的相邻格上（不被相邻格 fillRect 覆盖），保证四边粗细长短一致 ----
    for (let r = r0; r <= r1; r++) {
      if (r < fr) continue
      for (let c = c0; c <= c1; c++) {
        if (c < fc) continue
        this.paintCellBorder(r, c, this.colX[c]! - this.scrollX, this.rowY[r]! - this.scrollY, p)
      }
    }
    if (fr > 0) {
      g.save()
      g.beginPath()
      g.rect(HEAD_COL_W + this.freezeW, BASE_ROW_HEIGHT, Math.max(0, this.viewW - HEAD_COL_W - this.freezeW), this.freezeH)
      g.clip()
      for (let r = 0; r < fr; r++) {
        for (let c = c0; c <= c1; c++) {
          if (c < fc) continue
          this.paintCellBorder(r, c, this.colX[c]! - this.scrollX, this.rowY[r]!, p)
        }
      }
      g.restore()
    }
    if (fc > 0) {
      g.save()
      g.beginPath()
      g.rect(HEAD_COL_W, BASE_ROW_HEIGHT + this.freezeH, this.freezeW, Math.max(0, this.viewH - BASE_ROW_HEIGHT - this.freezeH))
      g.clip()
      for (let c = 0; c < fc; c++) {
        for (let r = r0; r <= r1; r++) {
          if (r < fr) continue
          this.paintCellBorder(r, c, this.colX[c]!, this.rowY[r]! - this.scrollY, p)
        }
      }
      g.restore()
    }
    if (fr > 0 && fc > 0) {
      g.save()
      g.beginPath()
      g.rect(HEAD_COL_W, BASE_ROW_HEIGHT, this.freezeW, this.freezeH)
      g.clip()
      for (let r = 0; r < fr; r++) {
        for (let c = 0; c < fc; c++) this.paintCellBorder(r, c, this.colX[c]!, this.rowY[r]!, p)
      }
      g.restore()
    }

    // ---- 溢出文本 pass：在所有背景 / 网格线 / 边框之后统一绘制 ——
    // 逐格绘制时右侧邻格后画的底色会把溢出部分盖掉，所以收集到本帧末尾补画；
    // 画在选区半透明填充之下（Excel 同观感）。 ----
    for (const o of p.overflows) {
      g.save()
      g.beginPath()
      g.rect(o.clipX, o.clipY, o.clipW, o.clipH)
      g.clip()
      g.font = o.font
      g.fillStyle = o.color
      g.fillText(o.text, o.x, o.y)
      if (o.underline) g.fillRect(o.x, o.y + 6, g.measureText(o.text).width, 1)
      g.restore()
    }
    if (p.overflows.length) g.font = GRID_FONT

    // ---- 选区（Ctrl 加选的附加选区先画，主选区带填充柄最后画） ----
    const sel = p.sel
    const drawSel = (r: GridRect, primary: boolean): void => {
      // 合并区整块高亮（Excel 行为）：把选区扩展到合并跨度
      const span = this.host.mergeSpan(r.r1, r.c1)
      const area: GridRect = span
        ? { r1: r.r1, c1: r.c1, r2: r.r1 + span.rs - 1, c2: r.c1 + span.cs - 1 }
        : r
      // 用视口坐标：冻结窗格内的选区不能被滚动带走
      const p1 = this.cellViewportRect(area.r1, area.c1)
      const p2 = this.cellViewportRect(area.r2, area.c2)
      const x = p1.x
      const y = p1.y
      const w = p2.x + p2.w - p1.x
      const h = p2.y + p2.h - p1.y
      g.fillStyle = withAlpha(C.primary, 0.07)
      g.fillRect(x, y, w, h)
      g.strokeStyle = C.primary
      g.lineWidth = 1
      g.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1)
      if (primary) {
        // 填充柄：右下角可拖拽（命中见 hitTest 的 fill 区）
        g.fillStyle = C.surface
        g.fillRect(x + w - 3, y + h - 3, 6, 6)
        g.strokeRect(x + w - 3.5, y + h - 3.5, 7, 7)
      }
    }
    for (const ex of this.host.getExtraSelections?.() ?? []) drawSel(ex, false)
    drawSel(sel, true)

    // ---- 远端协作者选区/编辑高亮（不含自己；名字标签在表头之后绘制，置于最上层） ----
    for (const rp of this.host.getRemotePresence?.() ?? []) {
      // 合并区整块高亮：把远端选区扩展到合并跨度（与本地选区口径一致）
      const span = this.host.mergeSpan(rp.sel.r1, rp.sel.c1)
      const area: GridRect = span
        ? { r1: rp.sel.r1, c1: rp.sel.c1, r2: rp.sel.r1 + span.rs - 1, c2: rp.sel.c1 + span.cs - 1 }
        : rp.sel
      const p1 = this.cellViewportRect(area.r1, area.c1)
      const p2 = this.cellViewportRect(area.r2, area.c2)
      const x = p1.x
      const y = p1.y
      const w = p2.x + p2.w - p1.x
      const h = p2.y + p2.h - p1.y
      // 完全在视野外（含被表头/冻结带遮住）跳过
      if (x + w <= HEAD_COL_W + this.freezeW || y + h <= BASE_ROW_HEIGHT + this.freezeH) continue
      if (x >= this.viewW || y >= this.viewH) continue
      g.globalAlpha = 0.1
      g.fillStyle = rp.color
      g.fillRect(x, y, w, h)
      g.globalAlpha = 1
      g.strokeStyle = rp.color
      g.lineWidth = 1.5
      g.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1)
    }

    // ---- 表头带（sticky：列头钉顶、行号钉左） ----
    g.fillStyle = C.head
    g.fillRect(0, 0, this.viewW, BASE_ROW_HEIGHT)
    g.fillRect(0, 0, HEAD_COL_W, this.viewH)
    g.font = '500 12px "Segoe UI", system-ui, sans-serif'
    g.textAlign = 'center'

    /** 列标：freeze 区钉住，其余跟随滚动 */
    const drawColLabels = (from: number, to: number, clipX0: number, clipX1: number): void => {
      g.save()
      g.beginPath()
      g.rect(clipX0, 0, Math.max(0, clipX1 - clipX0), BASE_ROW_HEIGHT)
      g.clip()
      // 每帧只取一次筛选状态（宿主可能现算 Set，别放在循环里）
      const fs = this.host.getFilterState?.() ?? null
      for (let c = from; c <= to; c++) {
        const w = this.colWidth(c)
        // 隐藏列：不画列标也不画分隔线（否则标签会叠在相邻列上）
        if (w <= 0) continue
        const x = c < fc ? this.colX[c]! : this.colX[c]! - this.scrollX
        if (x + w < HEAD_COL_W) continue
        const on = c >= sel.c1 && c <= sel.c2
        // 有筛选按钮的列：标签左移让位，避免与漏斗叠在一起
        const hasBtn = !!fs?.inRange.has(c) && w >= FILTER_BTN_MIN_COL
        g.fillStyle = on ? C.primary : C.headText
        g.fillText(colLabel(c), hasBtn ? x + (w - FILTER_BTN_W - FILTER_BTN_PAD) / 2 : x + w / 2, BASE_ROW_HEIGHT / 2)
        if (hasBtn && fs) {
          const active = fs.active.has(c)
          g.fillStyle = active ? C.primary : C.headText
          g.globalAlpha = active ? 1 : 0.4
          this.funnelPath(g, x + w - FILTER_BTN_PAD - FILTER_BTN_W / 2, BASE_ROW_HEIGHT / 2)
          g.globalAlpha = 1
          g.fillStyle = on ? C.primary : C.headText
        }
        g.strokeStyle = C.line
        g.lineWidth = p.hairline
        g.beginPath()
        g.moveTo(x + w - p.hairline / 2, 0)
        g.lineTo(x + w - p.hairline / 2, BASE_ROW_HEIGHT)
        g.stroke()
      }
      g.restore()
    }
    /** 行号：同上（钉住的画在后面，覆盖跟随滚动的部分） */
    const drawRowLabels = (from: number, to: number, clipY0: number, clipY1: number): void => {
      g.save()
      g.beginPath()
      g.rect(0, clipY0, HEAD_COL_W, Math.max(0, clipY1 - clipY0))
      g.clip()
      for (let r = from; r <= to; r++) {
        const h = this.rowH[r]!
        // 隐藏行：同上（不画行号也不画分隔线）
        if (h <= 0) continue
        const y = r < fr ? this.rowY[r]! : this.rowY[r]! - this.scrollY
        if (y + h < BASE_ROW_HEIGHT) continue
        const on = r >= sel.r1 && r <= sel.r2
        g.fillStyle = on ? C.primary : C.headText
        g.fillText(String(r + 1), HEAD_COL_W / 2, y + h / 2)
        g.strokeStyle = C.line
        g.lineWidth = p.hairline
        g.beginPath()
        g.moveTo(0, y + h - p.hairline / 2)
        g.lineTo(HEAD_COL_W, y + h - p.hairline / 2)
        g.stroke()
      }
      g.restore()
    }
    // 冻结列 / 行的表头单独一批（钉住），其余跟随滚动
    drawColLabels(Math.max(c0, fc), c1, HEAD_COL_W + this.freezeW, this.viewW)
    drawRowLabels(Math.max(r0, fr), r1, BASE_ROW_HEIGHT + this.freezeH, this.viewH)
    if (fc > 0) drawColLabels(0, fc - 1, HEAD_COL_W, HEAD_COL_W + this.freezeW)
    if (fr > 0) drawRowLabels(0, fr - 1, BASE_ROW_HEIGHT, BASE_ROW_HEIGHT + this.freezeH)

    // corner + 表头边界
    g.fillStyle = C.head
    g.fillRect(0, 0, HEAD_COL_W, BASE_ROW_HEIGHT)
    g.strokeStyle = C.line
    g.lineWidth = p.hairline
    g.beginPath()
    g.moveTo(0, BASE_ROW_HEIGHT + p.hairline / 2)
    g.lineTo(this.viewW, BASE_ROW_HEIGHT + p.hairline / 2)
    g.moveTo(HEAD_COL_W + p.hairline / 2, 0)
    g.lineTo(HEAD_COL_W + p.hairline / 2, this.viewH)
    g.stroke()

    // 冻结窗格分隔线（比网格线重一档，视觉上区分固定区）
    g.strokeStyle = C.frozen
    g.lineWidth = 1
    g.beginPath()
    if (fr > 0) {
      g.moveTo(0, BASE_ROW_HEIGHT + this.freezeH + 0.5)
      g.lineTo(this.viewW, BASE_ROW_HEIGHT + this.freezeH + 0.5)
    }
    if (fc > 0) {
      g.moveTo(HEAD_COL_W + this.freezeW + 0.5, 0)
      g.lineTo(HEAD_COL_W + this.freezeW + 0.5, this.viewH)
    }
    g.stroke()

    // ---- 远端「正在编辑」的名字标签（置于最上层，表头之后绘制） ----
    g.font = '500 11px "Segoe UI", system-ui, sans-serif'
    g.textBaseline = 'middle'
    g.textAlign = 'left'
    for (const rp of this.host.getRemotePresence?.() ?? []) {
      if (!rp.editing) continue
      const vp = this.cellViewportRect(rp.r, rp.c)
      // 编辑格被表头/冻结带完全遮住时不画标签
      if (vp.x + vp.w <= HEAD_COL_W + this.freezeW || vp.y + vp.h <= BASE_ROW_HEIGHT + this.freezeH) continue
      if (vp.x >= this.viewW || vp.y >= this.viewH) continue
      const label = rp.name || '匿名'
      const padX = 5
      const badgeH = 16
      const tw = g.measureText(label).width
      const bw = tw + padX * 2
      // 标签钉在编辑格左上角（跟随滚动 / 冻结窗格）
      const bx = vp.x
      const by = vp.y
      g.fillStyle = rp.color
      g.fillRect(bx, by, bw, badgeH)
      g.fillStyle = '#fff'
      g.fillText(label, bx + padX, by + badgeH / 2 + 0.5)
    }

    g.textAlign = 'left'
    g.font = GRID_FONT
  }

  /** 前缀和上界二分：最后一个 prefix <= v 的下标 */
  private upperBound(prefix: number[], v: number): number {
    let lo = 0
    let hi = prefix.length - 1
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (prefix[mid]! <= v) lo = mid
      else hi = mid - 1
    }
    return lo
  }
}
