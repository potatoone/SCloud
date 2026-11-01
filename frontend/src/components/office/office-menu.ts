/**
 * Office 三件套（swd / sxl / spt）工具栏的菜单与选择器。
 *
 * 浮层统一走项目的定位菜单 `ContextMenu`（components/file/context-menu.ts）：
 * 锚定在按钮下方、视口自动夹取、点击外部 / Esc 关闭、↑↓ 键盘导航、出入场动画、
 * 全局互斥都已具备 —— 这里只负责"菜单里装什么"和"预览怎么还原"，不再自己写浮层。
 * （同类用法见 date-picker：custom 注入内容 + containerRole。）
 *
 * 背景：早期实现里凡是「多值」的功能都被做成了单按钮 —— 对齐是点一下在
 * left/center/right 之间循环、底色是点一下换下一个色、插入表格直接塞一个 3×3。
 * 按下之前既看不到可选值、也看不到按下之后是什么效果。本模块统一成
 * 「菜单选择 + 悬停预览」：
 *
 * - openOfficeMenu：行式菜单（图标 / 色块 / 当前项打勾 / 示例预览 / 悬停实时预览）
 * - openColorMenu：色板（主题色 + 标准色 + 最近使用 + 自定义取色器）
 * - openFontSizeGrid：字号网格（4 列平铺，当前值打勾）
 * - openBorderMenu：边框面板（位置 + 线型 + 颜色）
 * - openTableGrid：插入表格网格选择器（悬停高亮并提示 N × M）
 * - createMenuButton：带下拉箭头的工具栏按钮
 *
 * 悬停预览（效果预期）的契约：鼠标悬停或键盘聚焦到某项时，先 revertPreview() 还原到
 * 打开菜单前的状态，再应用该项效果；移出菜单、关闭菜单同样还原；点击是「先还原再 apply」
 * —— 否则落地的是那条未进撤销栈的预览事务，且撤销快照会拍到预览后的状态，
 * Ctrl+Z 就回不到打开菜单前了。
 * 调用方负责保证 preview 不进撤销栈、不算脏；协作模式下不给 preview（只给菜单）。
 */
import { Hct, TonalPalette, argbFromHex, hexFromArgb } from '@material/material-color-utilities'
import { createIcon, setIcon } from '@/components/md'
import { markToolbarPriority, type ToolbarPriority } from '@/components/editor-toolbar'
import { ContextMenu } from '@/components/file/context-menu'
import { t } from '@/stores/i18n-store'
import type { SxlBorderStyle } from '@/lib/office/sheet-model'
import { DEFAULT_SEED } from '@/lib/theme'

// ============================================================
// 行式菜单
// ============================================================

export interface OfficeMenuItem {
  /** 菜单项文案 */
  label: string
  /** 前置图标（remixicon 名，如 ri-align-left） */
  icon?: string
  /** 右侧次要说明（如单位） */
  hint?: string
  /** 前置色块：#RRGGBB 或 null（无填充 / 自动）；undefined = 不显示色块 */
  swatch?: string | null
  /** 是否为当前生效值（右侧打勾） */
  checked?: boolean
  disabled?: boolean
  /** 危险项（删除类）：红色呈现 */
  danger?: boolean
  /** 本项之前插入一条分隔线 */
  separatorBefore?: boolean
  /** 悬停 / 键盘聚焦时实时预览（不落库、不进撤销栈，由 revertPreview 还原） */
  preview?: () => void
  /** 点击执行 */
  run?: () => void
}

export interface OfficeMenuOptions {
  /** 预览还原：切换预览项 / 移出菜单 / 关闭菜单时调用 */
  revertPreview?: () => void
}

/**
 * 色块（菜单项前置 / 色板格子共用）。
 * color = null 表示"自动 / 无颜色"：放图标而不是画斜线 —— 14px 的小方块里
 * 画斜线在小尺寸下像"缺图占位"，图标语义更准。
 */
function colorChip(color: string | null, className = 'scloud-office-chip'): HTMLElement {
  const chip = document.createElement('span')
  chip.className = className
  if (color) chip.style.background = color
  else {
    chip.classList.add('is-none')
    chip.appendChild(createIcon('ri-forbid-line'))
  }
  return chip
}

/** 打开行式菜单（锚定在 anchor 下方） */
export function openOfficeMenu(
  anchor: HTMLElement,
  items: OfficeMenuItem[],
  opts: OfficeMenuOptions = {},
): void {
  if (!items.length) return
  const menu = new ContextMenu()
  /**
   * 已落地标记：点选某项后**不能再还原**。
   *
   * 关菜单会给浮层加 `.ctx-menu-exiting`（内含 `pointer-events: none`），
   * 浏览器随即对仍停在原处的指针补发一次 `mouseleave` —— 若此时还执行
   * revertPreview，刚应用的值会被当场抵消，表现为「选完没反应，
   * 得再点一次工具按钮主区（它不走还原）才生效」。
   */
  let committed = false
  const revertPreview = (): void => opts.revertPreview?.()
  const revert = (): void => {
    if (committed) return
    revertPreview()
  }
  for (const [idx, item] of items.entries()) {
    if (item.separatorBefore && idx > 0) menu.separator()
    menu.item({
      icon: item.icon,
      label: item.label,
      // 当前项用右侧对勾图标标记（左侧图标槽只有 14px，塞不下图标 + 勾选）
      shortcutIcon: item.checked ? 'ri-check-line' : undefined,
      // 示例预览始终显示（含当前项，与对勾并存）
      shortcut: item.hint,
      prefix: item.swatch === undefined ? undefined : colorChip(item.swatch),
      disabled: item.disabled,
      danger: item.danger,
      onHover: item.preview,
      onClick: item.run
        ? () => {
            // 先还原悬停预览（保证撤销快照是打开菜单前的状态），再落地
            committed = true
            revertPreview()
            item.run?.()
          }
        : undefined,
    })
  }
  // 点击某项时 ContextMenu 会先跑 onClick（内部已还原过）再关，此处不能再还原
  menu.onClose((reason) => {
    if (reason !== 'click-item') revert()
  })
  menu.showBelow(anchor)
  menu.element.addEventListener('mouseleave', revert)
}

// ============================================================
// 工具栏下拉按钮
// ============================================================

export interface MenuButtonOptions {
  icon: string
  title: string
  /**
   * 文本主区（WPS 数字格式那种）：主区显示当前值文案而不是图标，按钮宽度随文字走。
   * 配合 setLabel 更新（如「常规 / 百分比 / 货币」）。
   */
  label?: string
  /** 每次打开时构建菜单项 —— 保证打勾的是当前生效值 */
  items?: () => OfficeMenuItem[]
  /** 自定义浮层（色板 / 网格选择器等不是行式菜单的场景）；给了它则忽略 items */
  open?: (anchor: HTMLElement) => void
  revertPreview?: () => void
  size?: number
  iconSize?: number
  /** 附加类名 */
  extraClass?: string
  /**
   * 工具栏收纳优先级（仅放在格式区时有效）：0 永不收 … 3 最先收。
   * 档位由 installToolbarAutoFit 按可用宽度实测，见 components/editor-toolbar.ts
   */
  priority?: ToolbarPriority
  /**
   * 拆分按钮：主区（图标）点一下**直接应用上次选择**（WPS / Office 直觉），
   * 右侧小箭头才展开菜单重选。不提供则主区退化为"开菜单"，兼容纯导航型菜单（如插入）。
   * 配合 remember() 使用：每次从菜单选定后调用 remember(value) 记下，之后点主区走 onApply(lastValue)。
   */
  onApply?: (lastValue: unknown) => void
  /** 首次记忆值（如当前单元格的对齐 / 颜色），让主区在没手动选过时也有效 */
  initialValue?: unknown
  /** 记新值时回调：用于让按钮反映当前选择（刷新图标 / 色条 / 标题） */
  onRemember?: (value: unknown) => void
}

export interface OfficeMenuButton {
  /** 按钮元素（直接挂到工具栏） */
  el: HTMLElement
  /** 切换图标，用于反映当前生效项 */
  setIcon(icon: string): void
  /**
   * 用自绘元素替换主区图标（如边框按钮的迷你网格预览，直观反映"上次设置"）。
   * 之后若再调 setIcon(name)，会自动换回字体图标。
   */
  setIconNode(node: Element): void
  /**
   * 图标染色：反映**上次选择的颜色**（主区点一下会应用的那个），null 恢复默认图标色。
   * 不去映射当前选中单元格 / 文字的颜色 —— 那是选区的状态，不是按钮将要应用的颜色。
   */
  setAccent(color: string | null): void
  /** 更新文本主区文案（创建时给了 label 的按钮用；也会把按钮切到文本主区样式） */
  setLabel(text: string): void
  /** 记录"上次选择"，供主区 onApply 直接应用；并触发 onRemember 让按钮更新反映 */
  remember(value: unknown): void
}

/** rgb → 感知亮度（0-255） */
const luminanceOf = (r: number, g: number, b: number): number => 0.299 * r + 0.587 * g + 0.114 * b

/** 解析颜色的感知亮度（0-255）；非 rgb/hex 写法返回 null（按"可染"处理） */
function colorLuminance(color: string): number | null {
  const c = color.trim()
  if (c.startsWith('#')) {
    const hex = c.slice(1)
    const full = hex.length === 3 ? [...hex].map((ch) => ch + ch).join('') : hex
    if (!/^[0-9a-f]{6}$/i.test(full)) return null
    const n = parseInt(full, 16)
    return luminanceOf((n >> 16) & 255, (n >> 8) & 255, n & 255)
  }
  const m = c.match(/^rgba?\(([^)]+)\)$/i)
  if (!m) return null
  const parts = m[1].split(/[,/\s]+/).filter(Boolean).map(Number)
  if (parts.length < 3 || parts.slice(0, 3).some(Number.isNaN)) return null
  return luminanceOf(parts[0], parts[1], parts[2])
}

/**
 * 该颜色染到图标上是否"几乎隐形"：浅色主题上的浅色（白 / 浅黄 / 浅灰）、
 * 深色主题上的深色（纯黑 / 深蓝）。
 *
 * 这类颜色**照旧染上去**（图标色必须等于选中的颜色，不能悄悄换色），
 * 只是额外加一圈对比描边把字形从工具栏底色里托出来，见 setAccent。
 */
function needsContrastRing(color: string): boolean {
  const l = colorLuminance(color)
  if (l === null) return false
  const dark = document.documentElement.classList.contains('dark')
  return dark ? l < 48 : l > 176
}

/**
 * 拆分式工具栏下拉按钮（WPS / Office 式）：
 * - 左侧**主区**点一下 = 直接应用"上次选择"（不必每次都开菜单）
 * - 右侧**小箭头**点一下 = 展开下拉菜单重选
 * 两者是独立的点击区（CSS 里主区 + caret 分隔），所以按钮比纯图标按钮宽一截。
 */
export function createMenuButton(opts: MenuButtonOptions): OfficeMenuButton {
  const el = document.createElement('button')
  el.type = 'button'
  el.className = 'x-icon-btn scloud-office-menu-btn'
  if (opts.extraClass) el.classList.add(opts.extraClass)
  if (opts.priority !== undefined) markToolbarPriority(el, opts.priority)
  el.style.setProperty('--xib-size', `${opts.size ?? 28}px`)
  el.style.setProperty('--xib-icon-size', `${opts.iconSize ?? 16}px`)
  el.title = opts.title
  el.setAttribute('aria-label', opts.title)
  el.setAttribute('aria-haspopup', 'true')

  const icon = createIcon(opts.icon)
  // 图标盒：既装字体图标，也装自绘节点（边框预览），二者可随时互换
  const iconBox = document.createElement('span')
  iconBox.className = 'scloud-office-menu-iconbox'
  iconBox.appendChild(icon)
  const main = document.createElement('span')
  main.className = 'scloud-office-menu-main'
  main.appendChild(iconBox)
  // 文本主区（如数字格式的「常规」）：给了 label 就用文字替图标，宽度随文字走
  const labelEl = document.createElement('span')
  labelEl.className = 'scloud-office-menu-label'
  if (opts.label !== undefined) {
    labelEl.textContent = opts.label
    el.classList.add('scloud-office-menu-btn--text')
  }
  main.appendChild(labelEl)

  const caretBtn = document.createElement('span')
  caretBtn.className = 'scloud-office-menu-caret'
  caretBtn.appendChild(createIcon('ri-arrow-down-s-line'))

  el.append(main, caretBtn)

  const openMenu = (): void => {
    if (opts.open) {
      opts.open(el)
      return
    }
    openOfficeMenu(el, opts.items?.() ?? [], { revertPreview: opts.revertPreview })
  }

  // 主区：整按钮的 click（main 点击会冒泡到这里）—— 有 onApply 就直接应用上次选择，
  // 否则退化为开菜单（纯导航菜单）。箭头区在下面 stopPropagation，只开菜单。
  el.addEventListener('mousedown', (e) => e.preventDefault())
  el.addEventListener('click', () => {
    if (opts.onApply) opts.onApply(lastValue)
    else openMenu()
  })
  caretBtn.addEventListener('click', (e) => {
    e.stopPropagation()
    openMenu()
  })

  let lastValue: unknown = opts.initialValue
  return {
    el,
    setIcon: (name: string) => {
      setIcon(icon, name)
      // 当前图标若是自绘节点 → 换回字体图标
      if (iconBox.firstChild !== icon) iconBox.replaceChildren(icon)
    },
    setIconNode: (node: Element) => {
      iconBox.replaceChildren(node)
    },
    setLabel: (text: string) => {
      labelEl.textContent = text
      el.classList.add('scloud-office-menu-btn--text')
    },
    setAccent: (color: string | null) => {
      // 图标染色 = 上次选择的颜色（每个颜色都染，绝不悄悄改色）；
      // 染在图标盒上，字体图标与自绘节点（currentColor）都被覆盖
      iconBox.style.color = color ?? ''
      // 浅色（白 / 浅黄）在浅底上隐形：加一圈描边把字形托出来，颜色本身不变
      const ring = color && needsContrastRing(color)
      iconBox.style.setProperty(
        '-webkit-text-stroke',
        ring ? '0.1px var(--md-sys-color-outline-variant)' : '',
      )
    },
    remember: (value: unknown) => {
      lastValue = value
      opts.onRemember?.(value)
    },
  }
}

// ============================================================
// 颜色选择器
// ============================================================

/** M3 tone 台阶（由浅到深），排列与 Office 色板一致 */
const THEME_TONES = [95, 90, 80, 70, 60, 50, 40, 30, 20, 10]

/**
 * 主题色阶：从**当前实际生效**的主题主色现算，而不是写死一组色值。
 * 主题是由种子色动态生成的（预设 / 自定义 / 壁纸取色都会改），硬编码的色板
 * 会和用户实际看到、实际应用出来的颜色对不上。
 * 取 CSS 变量而非 store：那是最终生效值，主题一换色板即跟着换。
 */
function themeColorRamp(): string[] {
  const primary = getComputedStyle(document.documentElement)
    .getPropertyValue('--md-sys-color-primary')
    .trim()
  const base = /^#[0-9A-Fa-f]{6}$/.test(primary) ? primary : DEFAULT_SEED
  const palette = TonalPalette.fromHct(Hct.fromInt(argbFromHex(base)))
  return THEME_TONES.map((tone) => hexFromArgb(palette.tone(tone)))
}
/** 标准色（Office 经典配色） */
const STANDARD_COLORS = [
  '#C00000',
  '#FF0000',
  '#FFC000',
  '#FFFF00',
  '#92D050',
  '#00B050',
  '#00B0F0',
  '#0070C0',
  '#002060',
  '#7030A0',
]

const RECENT_COLORS_KEY = 'scloud.office.recentColors'
const RECENT_COLORS_MAX = 10

function readRecentColors(): string[] {
  try {
    const raw = localStorage.getItem(RECENT_COLORS_KEY)
    if (!raw) return []
    const list: unknown = JSON.parse(raw)
    if (!Array.isArray(list)) return []
    return list.filter((c): c is string => typeof c === 'string').slice(0, RECENT_COLORS_MAX)
  } catch {
    return []
  }
}

function pushRecentColor(color: string): void {
  try {
    const hex = color.toUpperCase()
    const next = [hex, ...readRecentColors().filter((c) => c.toUpperCase() !== hex)].slice(
      0,
      RECENT_COLORS_MAX,
    )
    localStorage.setItem(RECENT_COLORS_KEY, JSON.stringify(next))
  } catch {
    // localStorage 不可用（隐私模式 / 配额）：最近使用退化为不记录，不影响取色
  }
}

/**
 * 一键换色行（右键菜单内嵌）：[无颜色] + 最近用色 + 主题色（取较深较饱和的档位）。
 * 点一下即应用，不必再开色板；悬停实时预览。用于右键菜单，减少"换色"的操作步骤。
 */
export function quickColorRow(opts: {
  onPick: (color: string | null) => void
  onHover?: (color: string | null) => void
  onLeave?: () => void
}): HTMLElement {
  const recent = readRecentColors().slice(0, 4)
  // 主题色：THEME_TONES = [95,90,80,70,60,50,40,30,20,10]，slice(4) 取较深/饱和的 6 档
  const theme = themeColorRamp().slice(4, 10)
  const colors: (string | null)[] = [null, ...recent, ...theme]
  const row = document.createElement('div')
  row.className = 'scloud-office-quickcolors'
  row.addEventListener('mouseleave', () => opts.onLeave?.())
  for (const c of colors) {
    const chip = document.createElement('button')
    chip.type = 'button'
    chip.className = 'scloud-office-quickcolor'
    if (c) {
      chip.style.background = c
      chip.title = c
    } else {
      chip.classList.add('is-none')
      chip.appendChild(createIcon('ri-forbid-line'))
      chip.title = t('office.menuColorNone')
    }
    chip.addEventListener('mouseenter', () => opts.onHover?.(c))
    chip.addEventListener('click', (e) => {
      e.stopPropagation()
      opts.onPick(c)
    })
    row.appendChild(chip)
  }
  return row
}

export interface ColorMenuOptions {
  /** 当前颜色；undefined / null = 自动（无填充） */
  current?: string | null
  /** 确定选择：null = 清除为自动 */
  onPick: (color: string | null) => void
  onPreview?: (color: string | null) => void
  revertPreview?: () => void
  /** 是否显示「自动」项（默认显示） */
  allowNone?: boolean
  /** 「自动」项文案（默认按 office.menuColorAuto） */
  noneLabel?: string
}

/** 一组色块（5 列网格） */
function buildSwatchGrid(
  colors: string[],
  current: string | null,
  onHover: (color: string) => void,
  onPick: (color: string) => void,
): HTMLElement {
  const grid = document.createElement('div')
  grid.className = 'scloud-office-swatches'
  for (const color of colors) {
    const sw = document.createElement('button')
    sw.type = 'button'
    sw.className = 'scloud-office-swatch'
    sw.style.background = color
    sw.title = color
    if (current && color.toUpperCase() === current.toUpperCase()) sw.classList.add('is-checked')
    sw.addEventListener('mouseenter', () => onHover(color))
    sw.addEventListener('click', () => onPick(color))
    grid.appendChild(sw)
  }
  return grid
}

/** 色板菜单：主题色 / 标准色 / 最近使用 / 自定义，悬停即预览 */
export function openColorMenu(anchor: HTMLElement, opts: ColorMenuOptions): void {
  const current = opts.current ?? null
  const revert = (): void => opts.revertPreview?.()
  /** 悬停：先还原上一个预览，再应用当前项 */
  const hover = (color: string | null): void => {
    revert()
    opts.onPreview?.(color)
  }
  // 自定义内容走完 onClick 后是自己关菜单的，用 committed 区分"已落地 / 已取消"
  let committed = false
  const menu = new ContextMenu()
  const close = (): void => {
    committed = true
    menu.close('programmatic')
  }
  /** 选定：同样先还原预览（保证撤销快照是打开菜单前的状态），再落地 */
  const pick = (color: string | null): void => {
    revert()
    if (color) pushRecentColor(color)
    opts.onPick(color)
    close()
  }

  // 自定义面板整体注入（--custom 去掉了容器内边距，由 .scloud-office-colormenu 补回）
  const panel = document.createElement('div')
  panel.className = 'scloud-office-colormenu'
  const groupLabel = (text: string): HTMLElement => {
    const el = document.createElement('div')
    el.className = 'ctx-menu-group-label'
    el.textContent = text
    return el
  }
  const separator = (): HTMLElement => {
    const el = document.createElement('div')
    el.className = 'ctx-menu-separator'
    return el
  }

  if (opts.allowNone !== false) {
    const row = document.createElement('div')
    row.className = 'ctx-menu-item'
    row.appendChild(colorChip(null))
    const label = document.createElement('span')
    label.className = 'ctx-menu-label'
    label.textContent = opts.noneLabel ?? t('office.menuColorAuto')
    row.appendChild(label)
    if (!current) {
      const mark = document.createElement('span')
      mark.className = 'ctx-menu-shortcut'
      mark.appendChild(createIcon('ri-check-line'))
      row.appendChild(mark)
    }
    row.addEventListener('mouseenter', () => hover(null))
    row.addEventListener('click', () => pick(null))
    panel.append(row, separator())
  }

  panel.append(
    groupLabel(t('office.menuColorTheme')),
    buildSwatchGrid(themeColorRamp(), current, hover, pick),
    groupLabel(t('office.menuColorStandard')),
    buildSwatchGrid(STANDARD_COLORS, current, hover, pick),
  )
  const recent = readRecentColors()
  if (recent.length) {
    panel.append(
      groupLabel(t('office.menuColorRecent')),
      buildSwatchGrid(recent, current, hover, pick),
    )
  }

  const custom = document.createElement('div')
  custom.className = 'ctx-menu-item'
  const icon = document.createElement('span')
  icon.className = 'ctx-menu-icon'
  icon.appendChild(createIcon('ri-palette-line'))
  custom.appendChild(icon)
  const customLabel = document.createElement('span')
  customLabel.className = 'ctx-menu-label'
  customLabel.textContent = t('office.menuColorCustom')
  custom.appendChild(customLabel)
  custom.addEventListener('click', () => {
    // 先关色板，再打开自研取色面板（锚定在按钮下方，不再用离屏原生 input）
    committed = true
    menu.close('programmatic')
    openCustomColorPicker(anchor, {
      current,
      onPreview: opts.onPreview,
      onPick: opts.onPick,
      revertPreview: opts.revertPreview,
    })
  })
  panel.append(separator(), custom)

  menu.custom(panel)
  // 装的是自定义面板而非菜单：容器不承担 menu 语义
  menu.containerRole('dialog')
  menu.onClose(() => {
    if (!committed) revert()
  })
  menu.showBelow(anchor)
  // 同样要挡 committed：退场动画的 pointer-events:none 会补发 mouseleave
  menu.element.addEventListener('mouseleave', () => {
    if (!committed) revert()
  })
}

// ============================================================
// 自定义取色器（HSV 取色区 + 色相条 + 十六进制输入）
// ============================================================

/** #RRGGBB / #RGB → RGB（0–255） */
function hexToRgb(hex: string): { r: number; g: number; b: number } {
  const raw = hex.replace('#', '')
  const full = raw.length === 3 ? [...raw].map((c) => c + c).join('') : raw
  return {
    r: parseInt(full.slice(0, 2), 16) || 0,
    g: parseInt(full.slice(2, 4), 16) || 0,
    b: parseInt(full.slice(4, 6), 16) || 0,
  }
}

/** RGB（0–255）→ #RRGGBB */
function rgbToHex(r: number, g: number, b: number): string {
  const hex = (n: number): string => Math.round(n).toString(16).padStart(2, '0').toUpperCase()
  return `#${hex(r)}${hex(g)}${hex(b)}`
}

/** RGB（0–255）→ HSV（h∈[0,360)、s/v∈[0,1]） */
function rgbToHsv(r: number, g: number, b: number): { h: number; s: number; v: number } {
  const nr = r / 255
  const ng = g / 255
  const nb = b / 255
  const max = Math.max(nr, ng, nb)
  const min = Math.min(nr, ng, nb)
  const d = max - min
  let h = 0
  if (d !== 0) {
    if (max === nr) h = 60 * (((ng - nb) / d) % 6)
    else if (max === ng) h = 60 * ((nb - nr) / d + 2)
    else h = 60 * ((nr - ng) / d + 4)
  }
  if (h < 0) h += 360
  return { h, s: max === 0 ? 0 : d / max, v: max }
}

/** HSV → RGB（0–255） */
function hsvToRgb(h: number, s: number, v: number): { r: number; g: number; b: number } {
  const c = v * s
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1))
  const m = v - c
  let r = 0
  let g = 0
  let b = 0
  if (h < 60) { r = c; g = x }
  else if (h < 120) { r = x; g = c }
  else if (h < 180) { g = c; b = x }
  else if (h < 240) { g = x; b = c }
  else if (h < 300) { r = x; b = c }
  else { r = c; b = x }
  return { r: (r + m) * 255, g: (g + m) * 255, b: (b + m) * 255 }
}

function hexToHsv(hex: string): { h: number; s: number; v: number } {
  const { r, g, b } = hexToRgb(hex)
  return rgbToHsv(r, g, b)
}

function hsvToHex(h: number, s: number, v: number): string {
  const { r, g, b } = hsvToRgb(h, s, v)
  return rgbToHex(r, g, b)
}

interface CustomColorPickerOptions {
  /** 当前颜色；null = 尚未设置（以主题种子色起步） */
  current: string | null
  onPreview?: (color: string) => void
  onPick: (color: string) => void
  revertPreview?: () => void
}

/**
 * 自研取色面板：取代原生 input[type=color]（其离屏触发在部分浏览器会把取色弹窗
 * 顶到屏幕左上角）。复用 ContextMenu 的 showBelow —— 锚定在按钮下方、视口自动夹取。
 */
function openCustomColorPicker(anchor: HTMLElement, opts: CustomColorPickerOptions): void {
  let hsv = hexToHsv(opts.current ?? DEFAULT_SEED)

  const menu = new ContextMenu()
  menu.containerRole('dialog')

  // ---- 取色区（饱和度 × 明度） ----
  const sv = document.createElement('div')
  sv.className = 'scloud-colorpick-sv'
  const svThumb = document.createElement('div')
  svThumb.className = 'scloud-colorpick-thumb'
  sv.appendChild(svThumb)

  // ---- 色相条 ----
  const hue = document.createElement('div')
  hue.className = 'scloud-colorpick-hue'
  const hueThumb = document.createElement('div')
  hueThumb.className = 'scloud-colorpick-thumb'
  hue.appendChild(hueThumb)

  // ---- 预览 + 十六进制输入 + 确定 ----
  const preview = document.createElement('div')
  preview.className = 'scloud-colorpick-preview'
  const hexInput = document.createElement('input')
  hexInput.className = 'scloud-colorpick-hex'
  hexInput.spellcheck = false
  hexInput.maxLength = 7
  hexInput.placeholder = 'HEX'
  const confirmBtn = document.createElement('md-icon-button')
  confirmBtn.setAttribute('aria-label', t('common.confirm'))
  confirmBtn.title = t('common.confirm')
  confirmBtn.appendChild(createIcon('check'))

  const row = document.createElement('div')
  row.className = 'scloud-colorpick-row'
  row.append(preview, hexInput, confirmBtn)

  const panel = document.createElement('div')
  panel.className = 'scloud-colorpick'
  panel.append(sv, hue, row)
  menu.custom(panel)

  let committed = false
  /** 是否正在 hex 输入框中打字（打字期间不回写，避免打断输入） */
  let editingHex = false
  /** 提交：以当前有效颜色落地并关闭（后续 onClose 不再还原） */
  const commit = (): void => {
    committed = true
    opts.onPick(hsvToHex(hsv.h, hsv.s, hsv.v))
    menu.close('programmatic')
  }

  /** 按当前 hsv 刷新面板；previewToCell 时同步预览到单元格 */
  const sync = (previewToCell: boolean): void => {
    const hex = hsvToHex(hsv.h, hsv.s, hsv.v)
    // 取色区背景 = 纯色相 + 白→透明（横）+ 透明→黑（纵）
    sv.style.background =
      `linear-gradient(to top, #000, rgba(0,0,0,0)), linear-gradient(to right, #fff, hsl(${hsv.h}, 100%, 50%))`
    svThumb.style.left = `${hsv.s * 100}%`
    svThumb.style.top = `${(1 - hsv.v) * 100}%`
    hueThumb.style.left = `${(hsv.h / 360) * 100}%`
    preview.style.background = hex
    if (!editingHex) hexInput.value = hex
    if (previewToCell) opts.onPreview?.(hex)
  }

  /** 指针拖拽：按下即拾取并捕获，拖动连续更新 */
  const bindDrag = (el: HTMLElement, set: (fx: number, fy: number) => void): void => {
    const apply = (e: PointerEvent): void => {
      const rect = el.getBoundingClientRect()
      const fx = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width))
      const fy = Math.min(1, Math.max(0, (e.clientY - rect.top) / rect.height))
      set(fx, fy)
      sync(true)
    }
    el.addEventListener('pointerdown', (e) => {
      e.preventDefault()
      el.setPointerCapture(e.pointerId)
      apply(e)
    })
    el.addEventListener('pointermove', (e) => {
      if (el.hasPointerCapture(e.pointerId)) apply(e)
    })
  }
  bindDrag(sv, (fx, fy) => {
    hsv.s = fx
    hsv.v = 1 - fy
  })
  bindDrag(hue, (fx) => {
    hsv.h = fx * 360
  })

  hexInput.addEventListener('input', () => {
    editingHex = true
    const v = hexInput.value.trim()
    if (/^#?[0-9a-fA-F]{6}$/.test(v)) {
      hsv = hexToHsv(v.startsWith('#') ? v : `#${v}`)
      sync(true)
    }
    editingHex = false
  })
  hexInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault()
      commit()
      return
    }
    // 除 Esc（交给 ContextMenu 关闭）外，阻断编辑器全局快捷键
    if (e.key !== 'Escape') e.stopPropagation()
  })
  confirmBtn.addEventListener('click', commit)

  // 关闭且未提交 → 还原预览
  menu.onClose(() => {
    if (!committed) opts.revertPreview?.()
  })
  menu.showBelow(anchor)

  sync(false)
  hexInput.focus()
  hexInput.select()
}

// ============================================================
// 边框设置面板（线型 + 颜色 + 位置）
// ============================================================

/** 边框位置操作类型（与 ctx.applyBorder 对齐） */
export type BorderApplyKind =
  | 'none'
  | 'all'
  | 'outside'
  | 'thickBox'
  | 'top'
  | 'bottom'
  | 'left'
  | 'right'

/**
 * 迷你网格预览（WPS 式）：2×2 小网格，把当前操作会画出的边**加粗**显示，
 * 其余边以浅色参考线带出 —— 不用真应用到选区就能看出"点下去画哪些线"。
 */
export function borderPreviewSvg(kind: BorderApplyKind): SVGSVGElement {
  const NS = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(NS, 'svg')
  svg.setAttribute('viewBox', '0 0 16 16')
  svg.setAttribute('width', '16')
  svg.setAttribute('height', '16')
  svg.classList.add('scloud-office-border-preview')
  const seg = (
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    strong: boolean,
    wide = false,
  ): void => {
    const l = document.createElementNS(NS, 'line')
    l.setAttribute('x1', String(x1))
    l.setAttribute('y1', String(y1))
    l.setAttribute('x2', String(x2))
    l.setAttribute('y2', String(y2))
    l.setAttribute('stroke', 'currentColor')
    l.setAttribute('stroke-width', wide ? '2.6' : strong ? '1.6' : '1')
    if (!strong) l.setAttribute('opacity', '0.3')
    svg.appendChild(l)
  }
  const top = (s = false, w = false): void => seg(2, 2.5, 14, 2.5, s, w)
  const bottom = (s = false, w = false): void => seg(2, 13.5, 14, 13.5, s, w)
  const left = (s = false, w = false): void => seg(2, 2.5, 2, 13.5, s, w)
  const right = (s = false, w = false): void => seg(14, 2.5, 14, 13.5, s, w)
  const innerV = (s = true): void => seg(8, 2.5, 8, 13.5, s)
  const innerH = (s = true): void => seg(2, 8, 14, 8, s)

  if (kind === 'none') {
    // 无边框：虚线空盒，表示"这里没有线"
    const r = document.createElementNS(NS, 'rect')
    r.setAttribute('x', '2')
    r.setAttribute('y', '2.5')
    r.setAttribute('width', '12')
    r.setAttribute('height', '11')
    r.setAttribute('fill', 'none')
    r.setAttribute('stroke', 'currentColor')
    r.setAttribute('stroke-width', '1')
    r.setAttribute('stroke-dasharray', '3 2')
    r.setAttribute('opacity', '0.45')
    svg.appendChild(r)
    return svg
  }
  if (kind === 'all') {
    top(true)
    bottom(true)
    left(true)
    right(true)
    innerV()
    innerH()
    return svg
  }
  if (kind === 'outside') {
    // 外侧框线：外圈加粗，内部只是浅色参考线
    top(true)
    bottom(true)
    left(true)
    right(true)
    innerV(false)
    innerH(false)
    return svg
  }
  if (kind === 'thickBox') {
    // 粗匣框线：外圈加粗且更宽
    top(true, true)
    bottom(true, true)
    left(true, true)
    right(true, true)
    innerV(false)
    innerH(false)
    return svg
  }
  // 单边：该边加粗，其余浅色参考线
  top(kind === 'top', false)
  bottom(kind === 'bottom', false)
  left(kind === 'left', false)
  right(kind === 'right', false)
  innerV()
  innerH()
  return svg
}

/** 边框线型：顺序即面板展示顺序 */
const BORDER_STYLES: { style: SxlBorderStyle; labelKey: string }[] = [
  { style: 'thin', labelKey: 'office.borderThin' },
  { style: 'medium', labelKey: 'office.borderMedium' },
  { style: 'thick', labelKey: 'office.borderThick' },
  { style: 'dashed', labelKey: 'office.borderDashed' },
  { style: 'dotted', labelKey: 'office.borderDotted' },
  { style: 'double', labelKey: 'office.borderDouble' },
]

/** 线型 → 预览线的 CSS border-top */
const BORDER_LINE_SPEC: Record<SxlBorderStyle, string> = {
  thin: '1px solid',
  medium: '2px solid',
  thick: '3px solid',
  dashed: '1px dashed',
  dotted: '1px dotted',
  double: '3px double',
}

export interface BorderMenuOptions {
  /** 当前线型 */
  style?: SxlBorderStyle
  /** 当前颜色（null = 默认黑） */
  color?: string | null
  /** 线型 / 颜色选完即刻套用的边框位置（缺省 all） */
  kind?: BorderApplyKind
  onPickStyle: (style: SxlBorderStyle) => void
  onPickColor: (color: string | null) => void
  onApply: (kind: BorderApplyKind) => void
  /** 悬停位置项 / 线型 / 颜色时在选区上实时预览（不进撤销栈） */
  onPreview?: (kind: BorderApplyKind, style: SxlBorderStyle, color: string | null) => void
  /** 移出面板或关闭菜单且未提交时还原预览 */
  revertPreview?: () => void
}

/**
 * 边框面板：位置操作 + 线型 + 颜色，**每一项点下去都直接套用到选区并关闭面板**。
 *
 * 线型 / 颜色不再只是"改面板内的高亮、等再点一次位置或工具按钮才生效"——那会让
 * 用户以为选项没反应。它们按 `kind`（上次套用的位置，缺省"所有边框"）立即应用，
 * 效果等同于"选完样式再点一次工具按钮主区"，但省掉那一次点击。
 */
export function openBorderMenu(anchor: HTMLElement, opts: BorderMenuOptions): void {
  const menu = new ContextMenu()
  // 线型 / 颜色选完立刻套用的位置（上次套用的位置，缺省"所有边框"）
  const kind: BorderApplyKind = opts.kind ?? 'all'
  /** 面板内的当前线型 / 颜色：悬停预览要按"悬停项 + 当前另两项"试套 */
  let curStyle: SxlBorderStyle = opts.style ?? 'thin'
  let curColor: string | null = opts.color ?? null
  /** 已提交（点过任一项）→ 关闭菜单时不再还原 */
  let committed = false
  /** 当前是否有未还原的预览 */
  let previewing = false

  /**
   * 悬停预览：先还原上一次预览（回到打开菜单时的状态），再按"悬停项 + 当前线型/颜色"试套。
   * 每次还原后再拍快照，所以预览互不叠加（比如先悬停"上框线"再悬停"所有框线"不会残留上框线）。
   */
  const preview = (k: BorderApplyKind, style: SxlBorderStyle, color: string | null): void => {
    if (!opts.onPreview) return
    if (previewing) opts.revertPreview?.()
    previewing = true
    opts.onPreview(k, style, color)
  }

  /** 还原预览（无预览时为 no-op） */
  const revert = (): void => {
    if (!previewing) return
    previewing = false
    opts.revertPreview?.()
  }

  const panel = document.createElement('div')
  panel.className = 'scloud-office-bordermenu'
  // 移出面板即还原：菜单还开着，但选区恢复原状
  panel.addEventListener('mouseleave', revert)

  const sep = (): HTMLElement => {
    const el = document.createElement('div')
    el.className = 'ctx-menu-separator'
    return el
  }
  const groupLabel = (text: string): HTMLElement => {
    const el = document.createElement('div')
    el.className = 'ctx-menu-group-label'
    el.textContent = text
    return el
  }

  // 位置操作：迷你网格预览 + 点击应用 + 关闭（顺序与 WPS 一致）
  const applyItem = (pic: SVGSVGElement, label: string, k: BorderApplyKind): HTMLElement => {
    const row = document.createElement('div')
    row.className = 'ctx-menu-item'
    // 标记位置类型：便于样式/测试按语义定位（不再靠脆弱的下标）
    row.dataset.kind = k
    const ic = document.createElement('span')
    ic.className = 'ctx-menu-icon'
    ic.appendChild(pic)
    const lab = document.createElement('span')
    lab.className = 'ctx-menu-label'
    lab.textContent = label
    row.append(ic, lab)
    // 悬停即在选区上试套（配当前线型/颜色），移出面板还原
    row.addEventListener('mouseenter', () => preview(k, curStyle, curColor))
    row.addEventListener('click', () => {
      committed = true
      menu.close('programmatic')
      opts.onApply(k)
    })
    return row
  }
  panel.append(
    applyItem(borderPreviewSvg('none'), t('office.sheetBorderNone'), 'none'),
    applyItem(borderPreviewSvg('all'), t('office.sheetBorderAll'), 'all'),
    applyItem(borderPreviewSvg('outside'), t('office.sheetBorderOutside'), 'outside'),
    applyItem(borderPreviewSvg('thickBox'), t('office.sheetBorderThick'), 'thickBox'),
    sep(),
    applyItem(borderPreviewSvg('bottom'), t('office.sheetBorderBottom'), 'bottom'),
    applyItem(borderPreviewSvg('top'), t('office.sheetBorderTop'), 'top'),
    applyItem(borderPreviewSvg('left'), t('office.sheetBorderLeft'), 'left'),
    applyItem(borderPreviewSvg('right'), t('office.sheetBorderRight'), 'right'),
    sep(),
    groupLabel(t('office.borderStyleGroup')),
  )

  // 线型：点击设置 + 更新高亮（不关闭面板）
  const styleRow = document.createElement('div')
  styleRow.className = 'scloud-office-border-styles'
  const styleBtns: { el: HTMLElement; style: SxlBorderStyle }[] = []
  for (const { style, labelKey } of BORDER_STYLES) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'scloud-office-border-style'
    if (opts.style === style) btn.classList.add('is-on')
    btn.title = t(labelKey)
    const line = document.createElement('span')
    line.className = 'scloud-office-borderline'
    line.style.borderTop = `${BORDER_LINE_SPEC[style]} currentColor`
    btn.appendChild(line)
    // 悬停试套：线型也能"看一眼再点"
    btn.addEventListener('mouseenter', () => preview(kind, style, curColor))
    btn.addEventListener('click', () => {
      curStyle = style
      committed = true
      opts.onPickStyle(style)
      for (const b of styleBtns) b.el.classList.toggle('is-on', b.style === style)
      // 直接套用到选区并关闭：不必再点位置项 / 工具按钮主区
      opts.onApply(kind)
      menu.close('programmatic')
    })
    styleRow.appendChild(btn)
    styleBtns.push({ el: btn, style })
  }
  panel.append(styleRow, sep(), groupLabel(t('office.borderColorGroup')))

  // 颜色：无颜色（默认黑）+ 主题色 + 标准色；点击套用 + 更新高亮 + 关闭面板
  const colorGrid = document.createElement('div')
  colorGrid.className = 'scloud-office-swatches'
  const swatches: { el: HTMLElement; color: string | null }[] = []
  const current = opts.color ?? null
  const addSwatch = (color: string | null, title: string): void => {
    const sw = document.createElement('button')
    sw.type = 'button'
    sw.className = 'scloud-office-swatch'
    if (color) sw.style.background = color
    else {
      // 与 .scloud-office-chip.is-none 同一表现：无颜色用图标而不是空块
      sw.classList.add('is-none')
      sw.appendChild(createIcon('ri-forbid-line'))
    }
    sw.title = title
    const isOn = current === null ? color === null : color !== null && current.toUpperCase() === color.toUpperCase()
    if (isOn) sw.classList.add('is-checked')
    // 悬停试套：颜色也能"看一眼再点"
    sw.addEventListener('mouseenter', () => preview(kind, curStyle, color))
    sw.addEventListener('click', () => {
      curColor = color
      committed = true
      opts.onPickColor(color)
      for (const s of swatches) {
        const on = color === null ? s.color === null : s.color !== null && color.toUpperCase() === s.color.toUpperCase()
        s.el.classList.toggle('is-checked', on)
      }
      // 同线型：直接套用到选区并关闭，不必再点位置项 / 工具按钮主区
      opts.onApply(kind)
      menu.close('programmatic')
    })
    colorGrid.appendChild(sw)
    swatches.push({ el: sw, color })
  }
  addSwatch(null, t('office.menuColorNone'))
  for (const c of themeColorRamp()) addSwatch(c, c)
  for (const c of STANDARD_COLORS) addSwatch(c, c)
  panel.append(colorGrid)

  // 关闭且未提交（点了任一项）→ 还原预览；点了则保留真实应用的结果
  menu.onClose(() => {
    if (!committed) revert()
  })

  menu.custom(panel)
  menu.containerRole('dialog')
  menu.showBelow(anchor)
}

// ============================================================
// 对齐方式（横向 + 纵向的网格菜单）
// ============================================================

/**
 * 对齐 / 缩进补丁。
 * - justify（两端对齐）、distributed（分散对齐）
 * - indent：缩进级别（0/1/2…；方向随对齐：左对齐从左缩、右对齐从右缩）
 */
export interface AlignPatch {
  align?: 'left' | 'center' | 'right' | 'justify' | 'distributed'
  valign?: 'top' | 'middle' | 'bottom'
  indent?: number
}

/** 缩进级别上限（再大就把内容挤没了） */
export const ALIGN_MAX_INDENT = 10

export interface AlignGridOptions {
  /** 当前横向对齐（打勾） */
  align?: AlignPatch['align']
  /** 当前纵向对齐（打勾） */
  valign?: AlignPatch['valign']
  /** 当前缩进级别（决定"增加/减少缩进"点下去的落点与禁用态） */
  indent?: number
  /** 点击：只带被改的字段，其余保持调用方记着的值 */
  onPick: (patch: AlignPatch) => void
  /** 悬停预览（不进撤销栈） */
  onPreview?: (patch: AlignPatch) => void
  /** 移出面板 / 关闭菜单且未提交时还原 */
  revertPreview?: () => void
}

/**
 * 对齐方式网格菜单（WPS 式）：一个工具按钮 + 一张小网格，横向 4 项、纵向 3 项一屏可选。
 *
 * 比原来的行式菜单多出「两端对齐」与整条纵向轴；两轴独立成组、各自打勾，
 * 点任一项只改一条轴（另一轴沿用当前值），所以不会出现"改横向把纵向重置了"。
 */
export function openAlignGrid(anchor: HTMLElement, opts: AlignGridOptions): void {
  const menu = new ContextMenu()
  let committed = false
  const revert = (): void => {
    if (!committed) opts.revertPreview?.()
  }

  const panel = document.createElement('div')
  panel.className = 'scloud-office-alignmenu'

  const groupLabel = (text: string): HTMLElement => {
    const el = document.createElement('div')
    el.className = 'ctx-menu-group-label'
    el.textContent = text
    return el
  }

  const mkGroup = (
    label: string,
    axis: 'align' | 'valign',
    cur: string,
    cells: { value: string; icon: string; title: string }[],
  ): void => {
    panel.appendChild(groupLabel(label))
    const grid = document.createElement('div')
    grid.className = 'scloud-office-aligngrid'
    for (const { value, icon, title } of cells) {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'scloud-office-aligncell'
      btn.title = title
      btn.setAttribute('aria-label', title)
      btn.dataset.value = value
      btn.appendChild(createIcon(icon))
      if (cur === value) btn.classList.add('is-checked')
      btn.addEventListener('mouseenter', () => opts.onPreview?.({ [axis]: value } as AlignPatch))
      btn.addEventListener('click', () => {
        committed = true
        opts.onPick({ [axis]: value } as AlignPatch)
        menu.close('programmatic')
      })
      grid.appendChild(btn)
    }
    panel.appendChild(grid)
  }

  mkGroup(t('office.alignGroupHorizontal'), 'align', opts.align ?? 'left', [
    { value: 'left', icon: 'ri-align-left', title: t('office.alignLeft') },
    { value: 'center', icon: 'ri-align-center', title: t('office.alignCenter') },
    { value: 'right', icon: 'ri-align-right', title: t('office.alignRight') },
    { value: 'justify', icon: 'ri-align-justify', title: t('office.alignJustify') },
    // remixicon 没有"分散对齐"专用图标，横向双向箭头表达"向两侧撑开"
    { value: 'distributed', icon: 'ri-expand-horizontal-line', title: t('office.alignDistributed') },
  ])
  mkGroup(t('office.alignGroupVertical'), 'valign', opts.valign ?? 'bottom', [
    { value: 'top', icon: 'ri-align-top', title: t('office.alignTop') },
    { value: 'middle', icon: 'ri-align-vertically', title: t('office.alignMiddle') },
    { value: 'bottom', icon: 'ri-align-bottom', title: t('office.alignBottom') },
  ])

  // 缩进：级别增减（方向随对齐，画布那边按 align 决定从左还是从右推进来）
  const indent = Math.max(0, opts.indent ?? 0)
  panel.appendChild(groupLabel(t('office.alignGroupIndent')))
  const indentGrid = document.createElement('div')
  indentGrid.className = 'scloud-office-aligngrid'
  const mkIndentBtn = (delta: -1 | 1, icon: string, title: string): void => {
    const next = Math.min(ALIGN_MAX_INDENT, Math.max(0, indent + delta))
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'scloud-office-aligncell'
    btn.title = title
    btn.setAttribute('aria-label', title)
    btn.appendChild(createIcon(icon))
    // 已经到头：禁用而不是"点了没反应"
    if (next === indent) btn.setAttribute('disabled', '')
    btn.addEventListener('mouseenter', () => opts.onPreview?.({ indent: next }))
    btn.addEventListener('click', () => {
      if (next === indent) return
      committed = true
      opts.onPick({ indent: next })
      menu.close('programmatic')
    })
    indentGrid.appendChild(btn)
  }
  mkIndentBtn(-1, 'ri-indent-decrease', t('office.indentDecrease'))
  mkIndentBtn(1, 'ri-indent-increase', t('office.indentIncrease'))
  panel.appendChild(indentGrid)

  menu.onClose(() => revert())
  menu.element.addEventListener('mouseleave', revert)
  menu.custom(panel)
  menu.containerRole('dialog')
  menu.showBelow(anchor)
}

// ============================================================
// 字号选择
// ============================================================

/** 字号档位（pt） */
export const OFFICE_FONT_SIZES = [8, 9, 10, 11, 12, 14, 16, 18, 20, 22, 24, 28, 32, 36, 48, 72]

export interface FontSizeGridOptions {
  /** 档位（一律按 4 列平铺）；缺省 OFFICE_FONT_SIZES */
  sizes?: number[]
  /** 当前字号（打勾）；null / undefined = 默认字号 */
  current?: number | null
  /** 底部「默认字号」项文案；不传则不显示该项 */
  defaultLabel?: string
  onPick: (size: number | null) => void
  onPreview?: (size: number | null) => void
  revertPreview?: () => void
}

/**
 * 字号网格菜单（WPS 式，4 列平铺）。
 *
 * 字号档位多、每项内容极短（就一个两位数），竖排行式菜单又高又窄、还要滚动；
 * 网格化后十余档一屏尽收，横向也更省工具栏下方的空间。
 * 悬停预览 / 点击应用的契约与行式菜单一致（见本文件顶部说明）。
 */
export function openFontSizeGrid(anchor: HTMLElement, opts: FontSizeGridOptions): void {
  const sizes = opts.sizes ?? OFFICE_FONT_SIZES
  const menu = new ContextMenu()
  // 同行式菜单：落地后不再还原（退场动画的 pointer-events:none 会补发 mouseleave）
  let committed = false
  const revert = (): void => {
    if (committed) return
    opts.revertPreview?.()
  }
  const panel = document.createElement('div')
  panel.className = 'scloud-office-sizegrid-panel'

  const grid = document.createElement('div')
  grid.className = 'scloud-office-sizegrid'
  const cells: { el: HTMLButtonElement; size: number }[] = []
  for (const size of sizes) {
    const cell = document.createElement('button')
    cell.type = 'button'
    cell.className = 'scloud-office-sizegrid-cell'
    cell.textContent = String(size)
    cell.title = String(size)
    cell.addEventListener('mouseenter', () => opts.onPreview?.(size))
    cell.addEventListener('click', () => {
      committed = true
      opts.onPick(size)
      menu.close('programmatic')
    })
    grid.appendChild(cell)
    cells.push({ el: cell, size })
  }
  panel.appendChild(grid)

  let defBtn: HTMLButtonElement | null = null
  if (opts.defaultLabel) {
    defBtn = document.createElement('button')
    defBtn.type = 'button'
    defBtn.className = 'scloud-office-sizegrid-cell scloud-office-sizegrid-default'
    defBtn.textContent = opts.defaultLabel
    defBtn.addEventListener('mouseenter', () => opts.onPreview?.(null))
    defBtn.addEventListener('click', () => {
      committed = true
      opts.onPick(null)
      menu.close('programmatic')
    })
    panel.appendChild(defBtn)
  }

  for (const c of cells) c.el.classList.toggle('is-checked', c.size === opts.current)
  defBtn?.classList.toggle('is-checked', opts.current == null)

  menu.custom(panel)
  menu.containerRole('dialog')
  menu.showBelow(anchor)
  // 点击项已提交（以 programmatic 关闭）→ 不再还原；其它关闭方式与移出菜单都要还原
  menu.onClose((reason) => {
    if (reason !== 'programmatic') revert()
  })
  menu.element.addEventListener('mouseleave', revert)
}

// ============================================================
// 插入表格网格选择器
// ============================================================

export interface TableGridOptions {
  rows?: number
  cols?: number
  onPick: (rows: number, cols: number) => void
  /** 悬停提示（默认 "{rows} × {cols} 表格"） */
  label?: (rows: number, cols: number) => string
}

/** 插入表格的网格选择器：悬停高亮 N×M 并给出尺寸提示，点击才插入 */
export function openTableGrid(anchor: HTMLElement, opts: TableGridOptions): void {
  const rows = opts.rows ?? 8
  const cols = opts.cols ?? 10
  const panel = document.createElement('div')
  panel.className = 'scloud-office-tablegrid'

  const grid = document.createElement('div')
  grid.className = 'scloud-office-grid'
  grid.style.gridTemplateColumns = `repeat(${cols}, 18px)`
  const hint = document.createElement('div')
  hint.className = 'scloud-office-grid-hint'

  let cur = { r: 0, c: 0 }
  const cells: HTMLElement[] = []
  const paint = (): void => {
    for (let r = 1; r <= rows; r++) {
      for (let c = 1; c <= cols; c++) {
        const cell = cells[(r - 1) * cols + (c - 1)]
        if (cell) cell.classList.toggle('is-on', r <= cur.r && c <= cur.c)
      }
    }
    hint.textContent =
      cur.r > 0
        ? (opts.label?.(cur.r, cur.c) ?? t('office.menuTableLabel', { rows: cur.r, cols: cur.c }))
        : t('office.menuTableHint')
  }
  const menu = new ContextMenu()
  for (let r = 1; r <= rows; r++) {
    for (let c = 1; c <= cols; c++) {
      const cell = document.createElement('button')
      cell.type = 'button'
      cell.className = 'scloud-office-grid-cell'
      cell.title = t('office.menuTableLabel', { rows: r, cols: c })
      cell.addEventListener('mouseenter', () => {
        cur = { r, c }
        paint()
      })
      cell.addEventListener('click', () => {
        menu.close('programmatic')
        opts.onPick(r, c)
      })
      grid.appendChild(cell)
      cells.push(cell)
    }
  }
  paint()
  panel.append(grid, hint)

  menu.custom(panel)
  menu.containerRole('dialog')
  menu.showBelow(anchor)
}
