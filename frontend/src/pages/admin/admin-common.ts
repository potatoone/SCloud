/**
 * 管理后台 — 骨架工厂与通用辅助
 *
 * 【为什么这些工厂必须用】
 * 右侧 12 个子页面此前各拼各的 DOM：列表载体 4 种、分区标题 3 种、开关标签 4 种、
 * 进度条 4 种，间距一半靠元素 margin、一半靠容器 gap —— 结果是每页的尺寸与节奏
 * 都不一样，改一处样式要翻十几个文件。本文件把这些结构收成唯一实现。
 *
 * 约定（与 _admin.css 顶部注释一致）：
 * - 页面根用 adminPage()，它负责页面内所有区块的间距，区块自身不写 margin；
 * - 区块用 createSectionCard()，内容直接 append 进去，不需要包装层；
 * - 列表用 adminList() + adminRow()，字段用 adminField()，开关用 adminSwitch()；
 * - 需要新样式时优先加修饰符，不要新起一个平行 class。
 */
import { createIcon } from '@/components/md'
import { router } from '@/core/router'
import { windowManager } from '@/components/window-manager'
import { t } from '@/stores/i18n-store'
import { adminPagination } from './admin-widgets'

// ============================================================
// 骨架工厂
// ============================================================

/**
 * 创建页面根容器。
 *
 * 每个子页面 render 函数的第一个动作都应该是 `const page = adminPage()`，
 * 后续所有区块 append 到 page 上。页面内的纵向间距全部由 page 的 gap 提供，
 * 因此任何区块都不需要（也不应该）自己写 margin。
 */
export function adminPage(): HTMLElement {
  const page = document.createElement('div')
  page.className = 'admin-page'
  return page
}

export interface SectionOptions {
  /** 区块标题（省略则不渲染头部，得到一个无标题的卡片容器） */
  title?: string
  /** 标题左侧图标名（Remix 映射名，见 components/md.ts 的 ICON_MAP） */
  icon?: string
  /** 标题下方的说明文字 */
  desc?: string
  /** 图标配色主题，默认 primary */
  tone?: 'primary' | 'accent' | 'neutral' | 'danger'
}

/**
 * 创建区块卡片（可选带图标标题）。
 *
 * 返回的卡片本身是纵向 flex，子元素之间固定 12px —— 内容直接 append 即可，
 * 不要再套一层 div，也不要给子元素加 margin。
 */
export function createSectionCard(
  title?: string,
  icon?: string,
  desc?: string,
  tone: SectionOptions['tone'] = 'primary',
): HTMLElement {
  const card = document.createElement('div')
  card.className = 'admin-section'

  if (title) {
    const head = document.createElement('div')
    head.className = 'admin-section__head'

    if (icon) {
      const iconWrap = document.createElement('div')
      iconWrap.className = `admin-section__icon admin-section__icon--${tone}`
      iconWrap.appendChild(createIcon(icon))
      head.appendChild(iconWrap)
    }

    const titles = document.createElement('div')
    titles.className = 'admin-section__titles'

    const titleEl = document.createElement('div')
    titleEl.className = 'admin-section__title'
    titleEl.textContent = title
    titles.appendChild(titleEl)

    if (desc) {
      const descEl = document.createElement('div')
      descEl.className = 'admin-section__desc'
      descEl.textContent = desc
      titles.appendChild(descEl)
    }

    head.appendChild(titles)
    card.appendChild(head)
  }

  return card
}

/** 创建工具栏（页面级与卡内同一实现，间距由父容器 gap 提供） */
export function adminToolbar(): HTMLElement {
  const row = document.createElement('div')
  row.className = 'admin-toolbar'
  return row
}

/**
 * 在工具栏上开辟「列表元信息」槽位（总数 / 分页），返回该槽位供调用方 append。
 *
 * 为什么不留在列表下方：列表已经是「占满剩余高度 + 内部滚动」的容器，分页与总数
 * 再单独占一行就永远钉在内容区最底部 —— 视线要从筛选条件跳到页面最下边，列表底部
 * 也永远差一块。收进工具栏后，筛选与翻页在同一视线内，列表能一路铺到内容区底部。
 *
 * 槽位由 CSS 用 margin-left:auto 贴到工具栏当前行右端；一行放不下时换行，换行后仍靠右。
 */
export function adminToolbarMeta(toolbar: HTMLElement): HTMLElement {
  const meta = document.createElement('div')
  meta.className = 'admin-toolbar__meta'
  toolbar.appendChild(meta)
  return meta
}

/**
 * 给可滚动列表挂"底部还有内容"渐隐提示。
 *
 * 全局隐藏了滚动条（_base.css），长列表未滚到底时没有任何视觉线索。
 * 实现：内容未滚到底时给容器挂 has-more-below 类，由 _admin.css 的
 * mask-image 把容器底部 ~36px 渐隐（mask 相对边框盒定位、不随内容滚动）；
 * 滚到底或内容不足一屏时摘掉类恢复完整行。
 *
 * 是否"在底部"只能由 JS 判定，纯 CSS 做不到。监听三种变化源：
 *  - scroll（用户滚动）
 *  - 子树增删（初始填充 / 筛选 / 分页换数据）
 *  - 容器尺寸变化（窗口缩放、侧栏折叠）
 */
export function attachBottomFadeHint(el: HTMLElement): void {
  const EPSILON = 1
  const update = (): void => {
    const scrollable = el.scrollHeight > el.clientHeight + EPSILON
    const atBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - EPSILON
    el.classList.toggle('has-more-below', scrollable && !atBottom)
  }
  el.addEventListener('scroll', update, { passive: true })
  new MutationObserver(update).observe(el, { childList: true, subtree: true })
  new ResizeObserver(update).observe(el)
  // 工厂返回时行内容通常还没填充，推迟一帧做首次判定
  requestAnimationFrame(update)
}

/** 创建列表容器（行间距固定 8px，不要再传 gap） */
export function adminList(): HTMLElement {
  const list = document.createElement('div')
  list.className = 'admin-list'
  attachBottomFadeHint(list)
  return list
}

/** 创建列表行卡片（内容纵向居中）。数据表行请用 adminDataRow()。 */
export function adminRow(): HTMLElement {
  const row = document.createElement('div')
  row.className = 'admin-row'
  return row
}

// ============================================================
// 数据表 —— 列对齐的密集列表
// ============================================================

/**
 * 创建表格式列表容器（单一表面 + 行间细线）。
 *
 * 与 adminList() 的分工：
 *  - adminList() 是"一行一张卡片 + 8px 间隙"，适合各行内容异构、需要各自
 *    成块的场景（存储后端、守护进程）；
 *  - adminDataTable() 是"一个容器 + N 条细线"，适合字段同构的数据表
 *    （用户、安全日志）——省掉 N 个边框与 N-1 个间隙，且列能对齐。
 * 两者都是纵向容器，行分别用 adminRow() / adminDataRow() 生成。
 */
export function adminDataTable(): HTMLElement {
  const table = document.createElement('div')
  table.className = 'admin-list admin-list--table'
  attachBottomFadeHint(table)
  return table
}

/**
 * 创建列头行。
 *
 * @param colsClass 列模板类名，**必须与数据行传的完全一致**，否则列宽对不上。
 * @param labels    与数据行的单元格顺序一一对应；空串表示该列不需要标题
 *                  （如操作列、日志的状态点列）。
 */
export function adminColHead(colsClass: string, labels: string[]): HTMLElement {
  const head = document.createElement('div')
  head.className = `admin-colhead ${colsClass}`
  for (const label of labels) {
    const cell = document.createElement('span')
    cell.textContent = label
    head.appendChild(cell)
  }
  return head
}

/**
 * 创建数据行（列对齐）。
 *
 * cells 的顺序必须与列头的 labels 顺序一致 —— 这里不做校验，因为列宽由
 * CSS grid 分配，错位是静默的（数据会出现在错误的列下）。新增列时同步改两处。
 */
export function adminDataRow(colsClass: string, cells: HTMLElement[]): HTMLElement {
  const row = document.createElement('div')
  row.className = `admin-row admin-row--cols ${colsClass}`
  for (const cell of cells) row.appendChild(cell)
  return row
}

/** 创建数据单元格：默认单行 + 省略号（省略号是列对齐的前提） */
export function adminCell(opts: {
  /** 纯文本内容。与 nodes 二选一 */
  text?: string
  /** 需要放入标签/进度条等元素时用 nodes */
  nodes?: Node[]
  /** muted 用于次要信息列（邮箱、时间、IP）。主体加粗请用 adminCellPair */
  tone?: 'default' | 'muted'
  /** 数字列：右对齐 + 等宽数字 */
  num?: boolean
  /** 操作列：内容贴右 */
  end?: boolean
  /** 悬浮提示。值可能被省略号截断时用它给出完整内容 */
  title?: string
}): HTMLElement {
  const cell = document.createElement('div')
  const mods: string[] = []
  if (opts.tone === 'muted') mods.push('admin-cell--muted')
  if (opts.num) mods.push('admin-cell--num')
  if (opts.end) mods.push('admin-cell--end')
  cell.className = mods.length > 0 ? `admin-cell ${mods.join(' ')}` : 'admin-cell'
  if (opts.title) cell.title = opts.title
  if (opts.nodes) {
    for (const node of opts.nodes) cell.appendChild(node)
  } else {
    cell.textContent = opts.text ?? ''
  }
  return cell
}

/**
 * 创建"主体 + 弱化后缀"单元格（如 昵称 + @用户名）。
 * 两段在同一行内，整体仍受单元格的单行省略约束。
 */
export function adminCellPair(main: string, sub?: string, title?: string): HTMLElement {
  const cell = document.createElement('div')
  cell.className = 'admin-cell'
  if (title) cell.title = title

  const mainEl = document.createElement('span')
  mainEl.className = 'admin-cell__main'
  mainEl.textContent = main
  cell.appendChild(mainEl)

  if (sub) {
    const subEl = document.createElement('span')
    subEl.className = 'admin-cell__sub'
    subEl.textContent = sub
    cell.appendChild(subEl)
  }
  return cell
}

/** 创建表单字段：标签 + 控件 + 可选提示。控件会被拉伸到整列宽度。 */
export function adminField(opts: {
  label?: string
  control: HTMLElement
  hint?: string
}): HTMLElement {
  const field = document.createElement('div')
  field.className = 'admin-field'

  if (opts.label) {
    const label = document.createElement('div')
    label.className = 'admin-field__label'
    label.textContent = opts.label
    field.appendChild(label)
  }

  field.appendChild(opts.control)

  if (opts.hint) {
    const hint = document.createElement('div')
    hint.className = 'admin-field__hint'
    hint.textContent = opts.hint
    field.appendChild(hint)
  }

  return field
}

/**
 * 创建开关行（自绘实现，见 admin-widgets.ts）。
 *
 * 返回值里的 input 是真实 <input type=checkbox>，调用方读选中态用 `.checked`
 * （等价于旧 md-switch 的 `.selected`）。label 一并返回，便于切换时改写文案。
 */
export { adminSwitch } from './admin-widgets'

/** 创建键值行（左标签右数值） */
export function adminKV(label: string, value: string): HTMLElement {
  const row = document.createElement('div')
  row.className = 'admin-kv'

  const k = document.createElement('span')
  k.className = 'admin-kv__label'
  k.textContent = label
  row.appendChild(k)

  const v = document.createElement('span')
  v.className = 'admin-kv__value'
  v.textContent = value
  row.appendChild(v)

  return row
}

/**
 * 数值指示器的色调。对应 CSS 的 .admin-tone--*，条形与环形共用同一套，
 * 保证同一个数值在两种形态下颜色一致。
 */
export type AdminTone = 'primary' | 'accent' | 'danger'

/**
 * 创建进度条。
 * @param widthPct 填充百分比（0-100）
 * @param tone     色调，默认 primary
 * @param short    固定宽度（排行榜场景），避免长条抢视觉
 */
export function adminProgress(
  widthPct: number,
  tone: AdminTone = 'primary',
  short = false,
): HTMLElement {
  const bar = document.createElement('div')
  bar.className = `admin-progress admin-tone--${tone}${short ? ' admin-progress--short' : ''}`

  const fill = document.createElement('div')
  fill.className = 'admin-progress__fill'
  // 保留 1 位小数：百分比来自除法，不定长小数会让 style 属性里出现
  // "12.345678901234%" 这类噪声值，也让 DOM 快照难以比对。
  const clamped = Math.max(0, Math.min(100, widthPct))
  fill.style.width = `${Math.round(clamped * 10) / 10}%`
  bar.appendChild(fill)

  return bar
}

/** 创建语义标签 */
export function adminChip(
  text: string,
  tone: 'neutral' | 'primary' | 'accent' | 'danger' = 'neutral',
): HTMLElement {
  const chip = document.createElement('span')
  chip.className = tone === 'neutral' ? 'admin-chip' : `admin-chip admin-chip--${tone}`
  chip.textContent = text
  return chip
}

/** 创建状态点 */
export function adminDot(tone: 'success' | 'danger' | 'neutral'): HTMLElement {
  const dot = document.createElement('span')
  dot.className = `admin-dot admin-dot--${tone}`
  return dot
}

/** 创建对话框内容容器 */
export function adminDialogBody(scroll = false): HTMLElement {
  const body = document.createElement('div')
  body.className = scroll ? 'admin-dialog__body admin-dialog__body--scroll' : 'admin-dialog__body'
  return body
}

/** 创建对话框底部按钮行（右对齐，取消在左、确认在右） */
export function adminDialogFoot(...buttons: HTMLElement[]): HTMLElement {
  const foot = document.createElement('div')
  foot.className = 'admin-dialog__foot'
  for (const b of buttons) foot.appendChild(b)
  return foot
}

/** 创建标准按钮（自绘实现，见 admin-widgets.ts） */
export { adminButton } from './admin-widgets'

/**
 * 创建二选一的模式按钮组（自绘实现，见 admin-widgets.ts）。
 * 用显式 --active 修饰符表达选中态。
 */
export { adminModeGroup } from './admin-widgets'

/** 创建多行只读信息块（每行一条，虚线分隔） */
export function adminKVBlock(lines: string[]): HTMLElement {
  const block = document.createElement('div')
  block.className = 'admin-kv-block'
  for (const line of lines) {
    const div = document.createElement('div')
    div.textContent = line
    block.appendChild(div)
  }
  return block
}

// ============================================================
// 辅助函数
// ============================================================

/** 刷新当前页面（强制重新渲染，绕过 navigate 的同路径去重） */
export function refreshPage(): void {
  // 窗口内渲染的页面（管理后台默认在桌面窗口中打开）与当前路由无关：
  // router.reload() 会执行桌面页的 cleanup（windowManager.unmount()），
  // 把包括当前 admin 窗口在内的所有窗口一并卸载。因此窗口内优先只重渲染该窗口内容；
  // 不在窗口内（如直接访问 /admin）时回退路由级重载。
  const ownerId = windowManager.activeWindowId()
  if (ownerId && windowManager.rerender(ownerId)) return
  router.reload()
}

/**
 * 读取开关/复选框类控件的真实选中状态。
 *
 * 自绘开关的 input 是真实 <input type=checkbox>，读 `.checked`；这里兼容旧代码
 * 里可能残留的 `.selected` 读法。
 *
 * 新代码优先用 adminSwitch()，它把读写都收在工厂内部；本函数留给既有调用点与
 * 需要自定义排布的场景。
 */
export function getSwitchValue(el: HTMLElement): boolean {
  const input = el as HTMLInputElement
  return input.checked === true || (input as unknown as { selected?: boolean }).selected === true
}

/** 安全渲染可能为 null 的统计数据 */
export function safeData<T>(data: T | null | undefined, fallback: T): T {
  return data ?? fallback
}

/**
 * 读取文本输入控件的当前值（已 trim）。
 *
 * md-outlined-text-field 是自定义元素，TS 的 HTMLElement 上没有 `value`，
 * 各页此前一律写 `(field as any).value` —— 既散落又多处触发 no-explicit-any。
 * 这里把这一处唯一的类型断言收口，调用点只关心"拿到字符串"。
 */
export function adminTextFieldValue(el: HTMLElement): string {
  return ((el as unknown as { value?: string }).value || '').trim()
}

/**
 * 把下拉框的原始字符串收窄到允许取值集合。
 *
 * md-outlined-select 的 value 是 string —— DOM 不受 TS 约束，可能是空串、
 * 也可能是选项里根本没有的值（例如选项列表随语言或权限变化后残留的旧值）。
 * 直接 `as` 成联合类型等于对编译器和读代码的人同时撒谎；这里改为校验，
 * 意外值降级为 `''`（不筛选），并在请求层被丢弃、不会发给后端。
 */
export function narrowSelectValue<T extends string>(
  raw: string,
  allowed: readonly T[],
): T | '' {
  return (allowed as readonly string[]).includes(raw) ? (raw as T) : ''
}

/**
 * 设置项的标签与提示。
 *
 * 优先取前端 i18n（`setting.<KEY>` / `setting.<KEY>.hint`），未覆盖时回落到
 * 后端 schema 的 desc。**中英两套文案必须在前端**：schema 的 desc 只有中文，
 * 英文界面下用不了它。
 *
 * 回落策略刻意分两种，而不是让 hint 单独回落 desc：
 *   - 整项未翻译 → desc 直接充当标签。desc 本身就是"名称 + 格式说明"的整句
 *     （如"扫描器运行间隔(Go duration 格式,如 1h/6h/24h)"），同时当标签和提示
 *     会把同一句话显示两遍；
 *   - 已翻译 → 提示只在有 hint 键时给出，缺就不给。
 *
 * 判据是 `t(key) === key`：i18n 在键不存在时返回键名本身（见 i18n-store）。
 * 返回 label 兜底到 key，保证新增设置项不会渲染成空白。
 */
export function settingText(key: string, desc?: string): { label: string; hint?: string } {
  const labelKey = `setting.${key}`
  const label = t(labelKey)
  if (label === labelKey) {
    return { label: desc || key }
  }
  const hintKey = `${labelKey}.hint`
  const hint = t(hintKey)
  return { label, hint: hint === hintKey ? undefined : hint }
}

/**
 * 分页组件 — 自绘实现见 admin-widgets.ts（此前用 ui.ts 的 md-text-button 版）。
 * 此处以 createPagination 名称 re-export，保持既有 admin 页面的 import 不变。
 */
export { adminPagination as createPagination }
