/**
 * 全局自绘控件库
 *
 * 不再使用 Material Web（md-*）组件：它们的默认尺寸（56px 输入框、40px 按钮、
 * 52px 开关等）与应用整体不协调，且要靠几十行 --md-* token 去硬拉尺寸，脆弱又
 * 难维护。这里用普通 HTML 元素 + 自绘 CSS（样式在 _admin.css 的"自绘控件"段，
 * class 以 .admin-* 命名，属历史原因）重建同语义控件。命名沿用项目 x- 前缀
 * 传统（x-btn / x-icon-btn），表示"自绘而非组件库"。
 *
/**
 * 输入框 / 下拉框返回的根元素代理了 `.value`（get/set），
 * 读法直接 `field.value` —— 类型已声明，**不再需要 `(field as any).value`**；
 * 开关返回 `{ el, input, label }`，`input` 是真实的 <input type=checkbox>，
 * 读选中态用 `.checked`（等价于旧 md-switch 的 `.selected`）；
 * 下拉框选中后在根元素上派发 `change` 事件，旧 `addEventListener('change')` 可用。
 */
import { createIcon, createCompactIconBtn, createTextField, createSelect, type TextField, type TextFieldOptions } from '@/components/md'
import { t } from '@/stores/i18n-store'

export type XButtonVariant = 'filled' | 'tonal' | 'text' | 'outlined'

// ============================================================
// 按钮
// ============================================================

/** 创建自绘按钮（普通 <button>，替代 md-*-button） */
export function xButton(
  variant: XButtonVariant,
  label?: string,
  iconName?: string,
): HTMLButtonElement {
  const btn = document.createElement('button')
  btn.type = 'button'
  btn.className = `admin-btn admin-btn--${variant}`
  if (iconName) btn.appendChild(createIcon(iconName))
  if (label) {
    const span = document.createElement('span')
    span.textContent = label
    btn.appendChild(span)
  }
  return btn
}

// ============================================================
// 输入框（浮动标签）
// ============================================================

export type XTextFieldOptions = TextFieldOptions

export type XTextField = TextField

/** 创建输入框（md-outlined-text-field，原生浮动标签 + 缺口）。根元素即 md 组件，.value 原生可用。 */
export function xTextField(opts: XTextFieldOptions): XTextField {
  return createTextField(opts)
}

// ============================================================
// 下拉框（自绘浮层）
// ============================================================

export interface XSelectOptions {
  label?: string
  options: { value: string; label: string }[]
  value?: string
  disabled?: boolean
}

export interface XSelect extends HTMLElement {
  value: string
  disabled: boolean
}

/** 创建下拉框（md-outlined-select + md-select-option）。根元素即 md 组件，.value 原生可用，选中派发 change。 */
export function xSelect(opts: XSelectOptions): XSelect {
  const el = createSelect(opts) as unknown as XSelect
  if (opts.disabled) el.setAttribute('disabled', '')
  return el
}

// ============================================================
// 开关
// ============================================================

export interface XSwitchResult {
  el: HTMLElement
  /** 真实 <input type=checkbox>，读选中态用 .checked */
  input: HTMLInputElement
  label: HTMLElement
}

/** 创建自绘开关（替代 md-switch）。 */
export function xSwitch(opts: {
  label: string
  checked?: boolean
  hint?: string
  disabled?: boolean
  onChange?: (value: boolean) => void
}): XSwitchResult {
  const row = document.createElement('div')
  row.className = 'admin-switch'

  const track = document.createElement('label')
  track.className = 'admin-switch__track'

  const input = document.createElement('input')
  input.type = 'checkbox'
  input.className = 'admin-switch__input'
  if (opts.checked) input.checked = true
  if (opts.disabled) input.disabled = true
  track.appendChild(input)

  const thumb = document.createElement('span')
  thumb.className = 'admin-switch__thumb'
  thumb.setAttribute('aria-hidden', 'true')
  track.appendChild(thumb)
  row.appendChild(track)

  const label = document.createElement('span')
  label.className = 'admin-switch__label'
  label.textContent = opts.label
  // 点文字等价于点开关
  label.addEventListener('click', () => {
    if (input.disabled) return
    input.checked = !input.checked
    opts.onChange?.(input.checked)
  })
  row.appendChild(label)

  if (opts.hint) {
    const hint = document.createElement('span')
    hint.className = 'admin-switch__hint'
    hint.textContent = opts.hint
    row.appendChild(hint)
  }

  if (opts.onChange) {
    input.addEventListener('change', () => opts.onChange?.(input.checked))
  }

  return { el: row, input, label }
}

// ============================================================
// 二选一模式按钮组
// ============================================================

export function xModeGroup<T extends string>(opts: {
  options: { value: T; label: string; icon?: string }[]
  value: T
  onChange: (value: T) => void
}): HTMLElement {
  const group = document.createElement('div')
  group.className = 'admin-mode-group'

  const buttons = new Map<T, HTMLElement>()

  const setActive = (value: T): void => {
    for (const [v, btn] of buttons) {
      btn.classList.toggle('admin-mode-group__btn--active', v === value)
      btn.setAttribute('aria-pressed', v === value ? 'true' : 'false')
    }
  }

  for (const opt of opts.options) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'admin-mode-group__btn'
    if (opt.icon) btn.appendChild(createIcon(opt.icon))
    const span = document.createElement('span')
    span.textContent = opt.label
    btn.appendChild(span)
    btn.addEventListener('click', () => {
      setActive(opt.value)
      opts.onChange(opt.value)
    })
    buttons.set(opt.value, btn)
    group.appendChild(btn)
  }

  setActive(opts.value)
  return group
}

// ============================================================
// 对话框
// ============================================================

export interface XDialog {
  el: HTMLElement
  show(): void
  close(returnValue?: string): void
  open: boolean
  returnValue: string
}

/**
 * 创建对话框（md-dialog，还原原生 Material 弹窗样式）。
 * 结构用 md-dialog 的命名槽：标题 → headline，内容 → content，按钮行 → actions。
 * 返回对象与旧自绘版兼容：el 即 <md-dialog>，show/close/open/returnValue 透传。
 */
export function xDialog(opts: {
  title?: string | HTMLElement
  content: HTMLElement
  actions: HTMLElement
}): XDialog {
  const el = document.createElement('md-dialog')

  if (opts.title) {
    const head = document.createElement('div')
    head.slot = 'headline'
    if (typeof opts.title === 'string') head.textContent = opts.title
    else head.appendChild(opts.title)
    el.appendChild(head)
  }

  opts.content.slot = 'content'
  el.appendChild(opts.content)

  opts.actions.slot = 'actions'
  el.appendChild(opts.actions)

  const dialog: XDialog = {
    el: el as unknown as HTMLElement,
    open: false,
    returnValue: '',
    show(): void {
      if (!el.isConnected) document.body.appendChild(el)
      dialog.open = true
      el.show()
    },
    close(returnValue = ''): void {
      dialog.returnValue = returnValue
      dialog.open = false
      el.close(returnValue)
    },
  }

  // 关闭后从 DOM 移除，避免堆积隐藏的 md-dialog
  el.addEventListener('closed', () => el.remove())

  return dialog
}

/** 确认对话框（md-dialog 版） */
export function xConfirmDialog(opts: {
  title?: string
  content?: string
  confirmText?: string
  cancelText?: string
  danger?: boolean
}): Promise<boolean> {
  return new Promise((resolve) => {
    const body = document.createElement('div')
    body.className = 'admin-dialog__body admin-dialog__text'
    body.textContent = opts.content || ''

    const actions = document.createElement('div')
    actions.className = 'admin-dialog__foot'

    const cancelBtn = xButton('text', opts.cancelText || t('common.cancel'))
    cancelBtn.addEventListener('click', () => dialog.close('cancel'))

    const confirmBtn = xButton('filled', opts.confirmText || t('common.confirm'))
    if (opts.danger) confirmBtn.classList.add('admin-btn--danger')
    confirmBtn.addEventListener('click', () => dialog.close('confirm'))

    actions.append(cancelBtn, confirmBtn)

    const dialog = xDialog({ title: opts.title, content: body, actions })
    dialog.show()
    dialog.el.addEventListener('closed', () => resolve(dialog.returnValue === 'confirm'))
  })
}

/** 输入对话框（md-dialog 版） */
export function xInputDialog(opts: {
  title?: string
  label?: string
  value?: string
  placeholder?: string
  type?: string
  confirmText?: string
  cancelText?: string
}): Promise<string | null> {
  return new Promise((resolve) => {
    const field = xTextField({
      label: opts.label,
      value: opts.value,
      placeholder: opts.placeholder,
      type: opts.type,
    })
    const body = document.createElement('div')
    body.className = 'admin-dialog__body admin-dialog__text'
    body.appendChild(field)

    const actions = document.createElement('div')
    actions.className = 'admin-dialog__foot'
    const cancelBtn = xButton('text', opts.cancelText || t('common.cancel'))
    const confirmBtn = xButton('filled', opts.confirmText || t('common.confirm'))

    cancelBtn.addEventListener('click', () => dialog.close('cancel'))
    confirmBtn.addEventListener('click', () => dialog.close('confirm'))

    actions.append(cancelBtn, confirmBtn)

    const dialog = xDialog({ title: opts.title, content: body, actions })
    dialog.show()

    // md 字段的内部 input 在 shadow DOM，querySelector 取不到；直接聚焦字段本身，
    // 内部 keydown 会以 composed 事件冒泡到宿主，这里监听宿主即可捕获 Enter
    requestAnimationFrame(() => (field as HTMLElement).focus())
    field.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') dialog.close('confirm')
    })

    dialog.el.addEventListener('closed', () => {
      resolve(dialog.returnValue === 'confirm' ? (field.value || '') : null)
    })
  })
}

// ============================================================
// 加载 / 分页
// ============================================================

/** 创建自绘加载指示器（替代 md-circular-progress） */
export function xLoading(): HTMLElement {
  const wrap = document.createElement('div')
  wrap.className = 'loading-center'
  const spinner = document.createElement('div')
  spinner.className = 'admin-spinner'
  wrap.appendChild(spinner)
  return wrap
}

/**
 * 创建自绘分页（替代 md-text-button 版 createPagination）。
 *
 * 上下页用圆形图标箭头（.x-icon-btn--round，与打印预览 .spp-btn 同款圆形语言），
 * 不再用「上一页 / 下一页」文字按钮 —— 文字版宽度大，在管理后台与筛选条件同排时
 * 容易把「分页 + 总数」挤到单独一行；箭头版收窄一半以上，可并入工具栏行尾。
 * 原文案转为 aria-label / title 保留可访问性。
 */
export function xPagination(
  current: number,
  total: number,
  onPage: (p: number) => void,
  labels: { prev: string; next: string } = { prev: t('admin.prevPage'), next: t('admin.nextPage') },
): HTMLElement {
  const wrapper = document.createElement('div')
  wrapper.className = 'admin-pagination'

  const prevBtn = createCompactIconBtn('chevron_left', labels.prev, 30, 16)
  prevBtn.classList.add('x-icon-btn--round')
  ;(prevBtn as HTMLButtonElement).disabled = current <= 1
  prevBtn.classList.toggle('disabled', current <= 1)
  prevBtn.addEventListener('click', () => { if (current > 1) onPage(current - 1) })
  wrapper.appendChild(prevBtn)

  const info = document.createElement('span')
  info.className = 'admin-pagination__info'
  info.textContent = `${current} / ${total}`
  wrapper.appendChild(info)

  const nextBtn = createCompactIconBtn('chevron_right', labels.next, 30, 16)
  nextBtn.classList.add('x-icon-btn--round')
  ;(nextBtn as HTMLButtonElement).disabled = current >= total
  nextBtn.classList.toggle('disabled', current >= total)
  nextBtn.addEventListener('click', () => { if (current < total) onPage(current + 1) })
  wrapper.appendChild(nextBtn)

  return wrapper
}
