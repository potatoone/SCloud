/**
 * Material Web 组件统一导入 + 辅助函数。
 *
 * 集中导入 @material/web 所有用到的组件（副作用注册自定义元素），
 * 并提供图标、按钮等工厂函数，避免各页面重复导入。
 *
 * 图标系统：Remix Icon (CSS class 模式)
 * - createIcon(name) 将旧 Material Icon 名称映射为 ri-xxx class
 * - 返回 <i class="scloud-icon ri-xxx">
 * - 字体由 remixicon.css 提供（main.ts 中全局导入）
 */
// ---- Buttons ----
import '@material/web/button/filled-button.js'
import '@material/web/button/filled-tonal-button.js'
import '@material/web/button/outlined-button.js'
import '@material/web/button/text-button.js'
import '@material/web/button/elevated-button.js'
// ---- Icon button ----
import '@material/web/iconbutton/icon-button.js'
import '@material/web/iconbutton/filled-icon-button.js'
// ---- Text fields ----
import '@material/web/textfield/outlined-text-field.js'
import '@material/web/textfield/filled-text-field.js'
// ---- Dialog ----
import '@material/web/dialog/dialog.js'
// ---- Checkbox / Radio ----
import '@material/web/checkbox/checkbox.js'
import '@material/web/radio/radio.js'
// ---- Select ----
import '@material/web/select/outlined-select.js'
import '@material/web/select/select-option.js'
// ---- Menu ----
import '@material/web/menu/menu.js'
import '@material/web/menu/menu-item.js'
import '@material/web/menu/sub-menu.js'
// ---- List ----
import '@material/web/list/list.js'
import '@material/web/list/list-item.js'
// ---- Divider / Switch / Slider ----
import '@material/web/divider/divider.js'
import '@material/web/switch/switch.js'
import '@material/web/slider/slider.js'
// ---- Chips ----
import '@material/web/chips/assist-chip.js'
// ---- Progress ----
import '@material/web/progress/circular-progress.js'
import '@material/web/progress/linear-progress.js'
// ---- FAB ----
import '@material/web/fab/fab.js'
// ---- Segmented button ----
import '@material/web/labs/segmentedbuttonset/outlined-segmented-button-set.js'
import '@material/web/labs/segmentedbutton/outlined-segmented-button.js'

// ============================================================
// 图标辅助 (Remix Icon)
// ============================================================

/**
 * Material Icon 名称 → Remix Icon class 映射表。
 * 保持旧 API 不变，内部转换为 Remix Icon。
 */
const ICON_MAP: Record<string, string> = {
  // 通用
  home: 'ri-home-5-line',
  drive: 'ri-hard-drive-2-line',
  delete_outline: 'ri-delete-bin-line',
  // 文件/文件夹
  folder: 'ri-folder-line',
  folder_open: 'ri-folder-open-line',
  folder_shared: 'ri-folder-shared-line',
  folder_zip: 'ri-folder-zip-line',
  folder_off: 'ri-folder-forbid-line',
  create_new_folder: 'ri-folder-add-line',
  // 文件类型
  image: 'ri-image-line',
  movie: 'ri-movie-line',
  music_note: 'ri-music-2-line',
  picture_as_pdf: 'ri-file-pdf-line',
  description: 'ri-file-text-line',
  draft: 'ri-draft-line',
  javascript: 'ri-javascript-line',
  data_object: 'ri-braces-line',
  html: 'ri-html5-line',
  css: 'ri-css3-line',
  article: 'ri-article-line',
  table_chart: 'ri-table-line',
  slideshow: 'ri-slideshow-line',
  insert_drive_file: 'ri-file-3-line',
  note_add: 'ri-file-add-line',
  // 导航
  apps: 'ri-apps-2-line',
  android: 'ri-android-line',
  search: 'ri-search-line',
  star: 'ri-star-line',
  star_border: 'ri-star-line',
  history: 'ri-history-line',
  delete: 'ri-delete-bin-line',
  delete_forever: 'ri-delete-bin-2-line',
  delete_sweep: 'ri-delete-bin-3-line',
  delete_bin_7: 'ri-delete-bin-7-line',
  share: 'ri-share-line',
  settings: 'ri-settings-line',
  desktop_windows: 'ri-computer-line',
  dashboard: 'ri-dashboard-3-line',
  blur_on: 'ri-contrast-2-line',
  view_agenda: 'ri-layout-grid-line',
  sort_by_alpha: 'ri-sort-alphabet-asc',
  // 云/存储
  cloud: 'ri-cloud-line',
  cloud_upload: 'ri-upload-cloud-2-line',
  cloud_done: 'ri-cloud-line',
  upload: 'ri-upload-line',
  download: 'ri-download-line',
  storage: 'ri-hard-drive-3-line',
  // 用户
  person: 'ri-user-line',
  person_add: 'ri-user-add-line',
  people: 'ri-team-line',
  group: 'ri-group-line',
  group_work: 'ri-group-line',
  logout: 'ri-logout-box-r-line',
  login: 'ri-login-box-line',
  // 箭头/方向
  expand_more: 'ri-arrow-down-s-line',
  arrow_drop_down: 'ri-arrow-down-s-line',
  chevron_right: 'ri-arrow-right-s-line',
  chevron_left: 'ri-arrow-left-s-line',
  arrow_back: 'ri-arrow-left-line',
  arrow_forward: 'ri-arrow-right-line',
  arrow_upward: 'ri-arrow-up-line',
  arrow_downward: 'ri-arrow-down-line',
  // 操作
  close: 'ri-close-line',
  close_large: 'ri-close-large-line',
  clear: 'ri-eraser-line',
  check: 'ri-check-line',
  check_box: 'ri-checkbox-line',
  check_box_outline_blank: 'ri-checkbox-blank-line',
  check_circle: 'ri-checkbox-circle-line',
  select_all: 'ri-checkbox-multiple-line',
  info: 'ri-information-line',
  lock: 'ri-lock-line',
  refresh: 'ri-refresh-line',
  sync: 'ri-refresh-line',
  sync_problem: 'ri-error-warning-line',
  error: 'ri-error-warning-line',
  warning: 'ri-alert-line',
  rule: 'ri-list-check-2',
  save: 'ri-save-line',
  restart_alt: 'ri-restart-line',
  block: 'ri-forbid-line',
  edit: 'ri-edit-line',
  edit_note: 'ri-quill-pen-line',
  send: 'ri-send-plane-line',
  add: 'ri-add-line',
  add_circle: 'ri-add-circle-line',
  cancel: 'ri-close-circle-line',
  restore: 'ri-arrow-go-back-line',
  drive_file_rename_outline: 'ri-edit-line',
  // 媒体播放
  pause: 'ri-pause-fill',
  pause_circle: 'ri-pause-circle-line',
  play_arrow: 'ri-play-fill',
  skip_previous: 'ri-skip-back-fill',
  skip_next: 'ri-skip-forward-fill',
  volume_up: 'ri-volume-up-line',
  volume_down: 'ri-volume-down-line',
  volume_off: 'ri-volume-mute-line',
  playlist_remove: 'ri-close-line',
  music_off: 'ri-disc-line',
  graphic_eq: 'ri-pulse-line',
  repeat: 'ri-repeat-line',
  repeat_one: 'ri-repeat-one-line',
  format_list_numbered: 'ri-list-ordered',
  shuffle: 'ri-shuffle-line',
  // 剪贴板/编辑
  content_cut: 'ri-scissors-cut-line',
  content_copy: 'ri-file-copy-line',
  content_paste: 'ri-clipboard-line',
  // 视图/排序
  sort: 'ri-sort-desc',
  view_list: 'ri-list-check',
  grid_view: 'ri-grid-line',
  // 主题/外观
  light_mode: 'ri-sun-line',
  dark_mode: 'ri-moon-line',
  fullscreen: 'ri-fullscreen-line',
  language: 'ri-translate-2',
  widgets: 'ri-layout-grid-line',
  palette: 'ri-palette-line',
  wallpaper: 'ri-image-2-line',
  // 窗口控制
  remove: 'ri-subtract-line',
  crop_square: 'ri-square-line',
  window: 'ri-window-line',
  // 地点/日历/时间
  location_on: 'ri-map-pin-line',
  calendar_month: 'ri-calendar-2-line',
  calendar_today: 'ri-calendar-line',
  event: 'ri-calendar-event-line',
  event_note: 'ri-calendar-todo-line',
  schedule: 'ri-time-line',
  notifications: 'ri-notification-3-line',
  newspaper: 'ri-newspaper-line',
  // 天气
  wb_sunny: 'ri-sun-line',
  partly_cloudy_day: 'ri-sun-cloudy-line',
  partly_cloudy_night: 'ri-moon-cloudy-line',
  rainy: 'ri-rainy-line',
  thunderstorm: 'ri-thunderstorms-line',
  ac_unit: 'ri-snowy-line',
  foggy: 'ri-foggy-line',
  water_drop: 'ri-water-percent-line',
  air: 'ri-windy-line',
  surgical_mask: 'ri-surgical-mask-line',
  navigation: 'ri-navigation-fill',
  more_horiz: 'ri-more-fill',
  // 管理/系统
  key: 'ri-key-line',
  mail: 'ri-mail-line',
  // 收件箱（「共享给我」等导航项）
  inbox: 'ri-inbox-line',
  security: 'ri-shield-line',
  memory: 'ri-cpu-line',
  monitor_heart: 'ri-heart-pulse-line',
  trending_up: 'ri-line-chart-line',
  // OAuth 预设
  code: 'ri-code-line',
  public: 'ri-global-line',
  merge: 'ri-git-merge-line',
  business: 'ri-building-line',
  flight: 'ri-flight-takeoff-line',
}

/** 将旧 Material Icon 名称映射为 Remix Icon class，未知名称原样返回 */
function toRemixIcon(name: string): string {
  return ICON_MAP[name] || name
}

/** 生成 <i class="scloud-icon ri-xxx"> HTML 字符串（用于 innerHTML 拼接） */
export function iconHTML(name: string, slot?: string): string {
  const cls = toRemixIcon(name)
  const slotAttr = slot ? ` slot="${slot}"` : ''
  return `<i class="scloud-icon ${cls}"${slotAttr}></i>`
}

/** 创建图标元素 <i class="scloud-icon ri-xxx"> */
export function createIcon(name: string): HTMLElement {
  const icon = document.createElement('i')
  icon.className = `scloud-icon ${toRemixIcon(name)}`
  return icon
}

/** 更新已有图标元素的 class（用于动态切换图标） */
export function setIcon(el: HTMLElement, name: string): void {
  el.className = `scloud-icon ${toRemixIcon(name)}`
}

/** 获取图标名称对应的 Remix Icon class */
export function iconClass(name: string): string {
  return toRemixIcon(name)
}

// ============================================================
// 按钮辅助
// ============================================================

export type ButtonVariant = 'filled' | 'tonal' | 'text' | 'outlined' | 'elevated'

/** variant → 标签名 */
const BUTTON_TAG: Record<ButtonVariant, string> = {
  filled: 'md-filled-button',
  tonal: 'md-filled-tonal-button',
  text: 'md-text-button',
  outlined: 'md-outlined-button',
  elevated: 'md-elevated-button',
}

/**
 * 创建按钮。
 * @param variant  按钮样式
 * @param label    文本标签
 * @param iconName 可选图标名称（放在 icon slot）
 */
export function createButton(variant: ButtonVariant, label?: string, iconName?: string): HTMLElement {
  const btn = document.createElement(BUTTON_TAG[variant])
  if (iconName) {
    btn.appendChild(createIcon(iconName))
    ;(btn.lastChild as HTMLElement).slot = 'icon'
  }
  if (label) btn.append(label)
  return btn
}

/**
 * 创建图标按钮 (md-icon-button)。
 * @param iconName 图标名称
 * @param label    aria-label
 */
export function createIconButton(iconName: string, label?: string): HTMLElement {
  const btn = document.createElement('md-icon-button')
  if (label) btn.setAttribute('aria-label', label)
  btn.appendChild(createIcon(iconName))
  return btn
}

// ============================================================
// 其他工厂
// ============================================================

/** 创建圆形进度指示器（不确定模式） */
export function createCircularProgress(indeterminate = true): HTMLElement {
  const el = document.createElement('md-circular-progress')
  if (indeterminate) el.setAttribute('indeterminate', '')
  return el
}

/** 创建线性进度指示器 */
export function createLinearProgress(value = 0): HTMLElement {
  const el = document.createElement('md-linear-progress')
  el.setAttribute('value', String(value))
  return el
}

/** 创建分割线 */
export function createDivider(): HTMLElement {
  return document.createElement('md-divider')
}

/** 文本字段选项 */
export interface TextFieldOptions {
  label?: string
  value?: string
  placeholder?: string
  type?: string
  disabled?: boolean
  readOnly?: boolean
  autocomplete?: string
}

/**
 * 文本字段元素（md-outlined-text-field）。
 * 根元素即 md 组件本身，`.value` / `.disabled` / `.readOnly` 原生可用 ——
 * 调用方不需要写 `(field as any).value`。
 */
export interface TextField extends HTMLElement {
  value: string
  disabled: boolean
  readOnly: boolean
}

/** 创建文本字段 (md-outlined-text-field) */
export function createTextField(opts: TextFieldOptions): TextField {
  const el = document.createElement('md-outlined-text-field')
  if (opts.label) el.setAttribute('label', opts.label)
  if (opts.value !== undefined) el.setAttribute('value', opts.value)
  if (opts.placeholder) el.setAttribute('placeholder', opts.placeholder)
  if (opts.type) el.setAttribute('type', opts.type)
  if (opts.disabled) el.setAttribute('disabled', '')
  if (opts.readOnly) el.setAttribute('readonly', '')
  if (opts.autocomplete) el.setAttribute('autocomplete', opts.autocomplete)
  scheduleFieldLabelChip(el)
  scheduleFieldInputStyle(el)
  return el as unknown as TextField
}

// ============================================================
// 文本框内部样式补丁（自动填充高亮 / Edge 明文按钮）
//
// 浏览器自动填充画在内部 <input> 上，外部样式表选不中（<input> 在字段自己的
// shadowRoot 里，被 slot 进内层 md-outlined-field），只能逐实例注入。
// ============================================================

/** 注入样式的 <style> 标记（同一实例只注入一次） */
const FIELD_INPUT_STYLE_ATTR = 'data-scloud-field-input'

/**
 * 注入文本框 shadowRoot 的规则：
 * 1) 自动填充高亮 —— Chrome 会给 input 画一块实色底（浅蓝 / 浅黄）并强制改写文字
 *    色。它本质上是元素自己的 background-color，所以让它**消失**而不是盖上去：
 *    - `background-clip: text`：把背景（含浏览器的填充底色）裁剪到字形范围；
 *    - 不透明的 `-webkit-text-fill-color`：字形压在这块底色之上，肉眼完全看不到。
 *    两者配合后色块在视觉上消失，字段保持原本的底色（透明也行），
 *    不需要再给输入框补一层自己的底色来遮挡。
 *    注意：`-webkit-text-fill-color` 必须是**不透明**色 —— 带 alpha 会让裁剪后的
 *    填充色从文字里透出来。
 *    超长 transition 顺带干掉 Chrome 在聚焦时闪一下的黄底。
 * 2) 隐藏 Edge 给密码框自动加的「显示密码」眼睛按钮（::-ms-reveal）。
 */
const FIELD_INPUT_CSS =
  'input::-ms-reveal,input::-ms-clear{display:none !important}' +
  'input:-webkit-autofill,' +
  'input:-webkit-autofill:hover,' +
  'input:-webkit-autofill:focus{' +
  '-webkit-background-clip:text;' +
  'background-clip:text;' +
  'background-color:transparent !important;' +
  '-webkit-text-fill-color:var(--md-outlined-text-field-input-text-color,' +
  'var(--md-filled-text-field-input-text-color,' +
  'var(--md-outlined-field-content-color,CanvasText))) !important;' +
  'caret-color:var(--md-outlined-text-field-caret-color,' +
  'var(--md-filled-text-field-caret-color,' +
  'var(--md-outlined-field-content-color,CanvasText)));' +
  'transition:background-color 600000s 0s}'

/**
 * 等字段的 shadowRoot 懒创建完成（Lit 在 connected / 首次 update 时才 attachShadow）
 * 后注入上面的规则；已注入过则跳过。
 */
export function scheduleFieldInputStyle(field: HTMLElement): void {
  let tries = 0
  const inject = (): void => {
    const root = field.shadowRoot
    if (!root) return
    if (!root.querySelector('style[' + FIELD_INPUT_STYLE_ATTR + ']')) {
      const style = document.createElement('style')
      style.setAttribute(FIELD_INPUT_STYLE_ATTR, '')
      style.textContent = FIELD_INPUT_CSS
      root.appendChild(style)
    }
  }
  const tick = (): void => {
    if (field.shadowRoot) {
      inject()
      return
    }
    if (tries++ < 30) requestAnimationFrame(tick)
  }
  tick()
}

/** 字段类已打过补丁的标记（挂在原型上，非枚举） */
const FIELD_PATCHED = Symbol('scloud.fieldPatched')

/** 需要内部样式补丁的文本框标签 */
const FIELD_TAGS = ['md-outlined-text-field', 'md-filled-text-field'] as const

/**
 * 给两种文本框统一挂上内部样式补丁。
 *
 * 字段在各页面都是直接 document.createElement 建的（十来处），逐处调用
 * scheduleFieldInputStyle 必然漏改 —— 这里改为在 connectedCallback 上包一层：
 * 无论谁创建、何时入树，每个实例都会被打补丁，且不改动 Material Web 自身逻辑
 * （先调用原实现）。原型上打标记，重复安装（含多次 import）只生效一次。
 */
function installFieldInputStylePatch(): void {
  for (const name of FIELD_TAGS) {
    const ctor = customElements.get(name) as (CustomElementConstructor & { prototype: HTMLElement }) | undefined
    const proto = ctor?.prototype as unknown as (Record<symbol, unknown> & { connectedCallback?: () => void }) | undefined
    if (!proto || FIELD_PATCHED in proto) continue
    const original = proto.connectedCallback
    Object.defineProperty(proto, FIELD_PATCHED, { value: true })
    proto.connectedCallback = function (this: HTMLElement): void {
      original?.call(this)
      scheduleFieldInputStyle(this)
    }
  }
  // 模块加载前就已入树的实例（若有）补一次。
  // 无 document 时不补（Node 下的协作协议测试会 import 到本模块）：这里只是
  // "给已存在的实例补一次"，没有 DOM 时本就无事可做，不该让 import 直接抛错。
  if (typeof document === 'undefined') return
  for (const el of document.querySelectorAll<HTMLElement>(FIELD_TAGS.join(','))) {
    scheduleFieldInputStyle(el)
  }
}

installFieldInputStylePatch()

/**
 * 压薄下拉选项行（实际注入，需 shadowRoot 已存在）。
 *
 * md-select-option 内部是 labs <md-item>，它在自身 `:host` 写死了 `min-height:56px;
 * padding:12px 16px`，且 labs item 不暴露任何 `--md-item-*` token（material-web 源码
 * 注释亦如此说明），所以全局 `--md-menu-item-*` 对下拉项无效。只能在 option 的 shadow
 * 内用 `!important` 覆盖 —— importance 优先于任意 tree/特异性，稳定生效。
 */
function compactOptionRow(option: HTMLElement): void {
  const root = option.shadowRoot
  if (!root || root.querySelector('style[data-scloud-option]')) return
  const style = document.createElement('style')
  style.setAttribute('data-scloud-option', '')
  style.textContent =
    'md-item{min-height:32px !important;padding:6px 16px !important;font-size:13px !important}'
  root.appendChild(style)
}

/**
 * 等 option 首次渲染完成后再注入压薄样式。
 *
 * 关键：Lit 的 shadowRoot 是**懒创建**的 —— 只有在元素 connected/首次 update 时才
 * `attachShadow`。所以 createElement 之后立刻访问 `option.shadowRoot` 仍是 null，
 * 直接注入会被静默丢弃（这正是"选项厚度没变"的原因）。用 updateComplete 等首帧。
 */
function scheduleCompactOptionRow(option: HTMLElement): void {
  const apply = (): void => compactOptionRow(option)
  const ready = (option as unknown as { updateComplete?: Promise<unknown> }).updateComplete
  if (ready && typeof ready.then === 'function') void ready.then(apply)
  else requestAnimationFrame(apply)
}

/**
 * 给 material 字段（md-*-text-field / md-*-select）注入「浮动标签圆角片」样式。
 *
 * 浮动标签（.label.floating）不在字段自身的 shadow 里 —— text-field 与 select
 * 都内嵌 md-outlined-field / md-filled-field 渲染标签，它位于**内层 field 的
 * shadow**，外部样式表无法选中，只能注入。注入的规则全部由可继承的自定义
 * 属性驱动且默认 no-op（none/0），因此对任何页面注入都无害；要不要显示
 * 标签片由外层样式表决定（如 .admin-content 设 --scloud-field-label-*）。
 *
 * 时机：要连穿两层懒创建的 shadowRoot（外层字段 → 内层 field），用 rAF 轮询
 * 到内层 shadow 出现为止；字段总是随工厂同步入树，几帧内必然就绪。
 */
export function scheduleFieldLabelChip(field: HTMLElement): void {
  let tries = 0
  const tick = (): void => {
    const inner = field.shadowRoot?.querySelector('md-outlined-field, md-filled-field')
    const root = inner?.shadowRoot
    if (root) {
      if (!root.querySelector('style[data-scloud-field-label]')) {
        const style = document.createElement('style')
        style.setAttribute('data-scloud-field-label', '')
        style.textContent =
          '.label.floating{background:var(--scloud-field-label-bg,none);' +
          'border-radius:var(--scloud-field-label-radius,0);' +
          'padding:var(--scloud-field-label-pad,0);' +
          'transition:background-color .15s var(--admin-ease)}'
        root.appendChild(style)
      }
      return
    }
    if (tries++ < 30) requestAnimationFrame(tick)
  }
  requestAnimationFrame(tick)
}

/**
 * 创建下拉选择器（md-outlined-select + md-select-option 列表）。
 *
 * 此前 6 处各自手拼一遍：createElement → setAttribute('label') →
 * 循环建 option → 手工造一个 div 当 headline 槽。行数不多但完全同构，
 * 且每处都可能漏掉下面这个坑。
 *
 * 选项文案必须放进 `slot="headline"`：md-select-option 的显示文本取自
 * headline 槽（内部用它计算 display-text），放进默认槽会导致选中后
 * 字段里显示空白、下拉项正常 —— 看起来像"选择没生效"。
 */
export function createSelect(opts: {
  label?: string
  options: { value: string; label: string }[]
  value?: string
}): HTMLElement & { value: string } {
  const select = document.createElement('md-outlined-select') as HTMLElement & { value: string }
  if (opts.label) select.setAttribute('label', opts.label)

  for (const opt of opts.options) {
    const option = document.createElement('md-select-option')
    option.setAttribute('value', opt.value)
    const headline = document.createElement('div')
    headline.slot = 'headline'
    headline.textContent = opt.label
    option.appendChild(headline)
    scheduleCompactOptionRow(option)
    select.appendChild(option)
  }

  select.value = opts.value ?? ''
  scheduleFieldLabelChip(select)
  return select
}

/** 创建 Chip (md-assist-chip) */
export function createChip(text: string): HTMLElement {
  const chip = document.createElement('md-assist-chip')
  chip.textContent = text
  return chip
}

// ============================================================
// 紧凑图标按钮（文件管理器专用）
// ============================================================

/**
 * 创建紧凑方形图标按钮（原生 button，尺寸完全可控、图标绝对居中）。
 * 用于文件管理器导航栏 / 工具栏等需要紧凑一致图标的场景。
 */
export function createCompactIconBtn(iconName: string, title?: string, size = 28, iconSize = 15): HTMLElement {
  const btn = document.createElement('button')
  btn.className = 'x-icon-btn'
  btn.type = 'button'
  btn.style.setProperty('--xib-size', size + 'px')
  btn.style.setProperty('--xib-icon-size', iconSize + 'px')
  if (title) {
    btn.title = title
    btn.setAttribute('aria-label', title)
  }
  btn.appendChild(createIcon(iconName))
  return btn
}

/** 切换紧凑图标按钮的图标 */
export function setCompactIcon(btn: HTMLElement, iconName: string): void {
  const icon = btn.querySelector('.scloud-icon') as HTMLElement | null
  if (icon) setIcon(icon, iconName)
}
