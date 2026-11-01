/**
 * 管理后台 — 自绘控件
 *
 * 大部分控件复用全局自绘控件库 components/widgets.ts（文件管理等页面共用），
 * 此处以 admin* 名称 re-export，保持既有管理页 import 不变。
 *
 * 开关例外：保留使用 Material Web 的 md-switch（视觉与全局一致、自带动画与
 * 无障碍），故 adminSwitch 在此单独用 md-switch 实现，并附带一个隐藏的真实
 * checkbox 镜像选中态，兼容既有调用点的 `.input.checked` 读法以及
 * getSwitchValue()（同时认 .checked / .selected）。
 */
import '@material/web/switch/switch.js'

export {
  xButton as adminButton,
  xTextField as adminTextField,
  xSelect as adminSelect,
  xModeGroup as adminModeGroup,
  xDialog as adminDialog,
  xConfirmDialog as adminConfirmDialog,
  xInputDialog as adminInputDialog,
  xLoading as adminLoading,
  xPagination as adminPagination,
} from '@/components/widgets'

export type { XButtonVariant as AdminButtonVariant } from '@/components/widgets'
export type { XTextFieldOptions as AdminTextFieldOptions, XTextField as AdminTextField } from '@/components/widgets'
export type { XSelectOptions as AdminSelectOptions, XSelect as AdminSelect } from '@/components/widgets'
export type { XDialog as AdminDialog } from '@/components/widgets'

export interface AdminSwitchResult {
  el: HTMLElement
  input: HTMLInputElement
  label: HTMLElement
}

/**
 * 创建开关（基于 md-switch）。
 *
 * 返回结构与自绘版一致：el 为包裹容器、label 为标签（可在切换时改写文案）、
 * input 为隐藏的真实 checkbox，选中态与 md-switch 双向同步。
 */
export function adminSwitch(opts: {
  label: string
  checked?: boolean
  hint?: string
  disabled?: boolean
  onChange?: (value: boolean) => void
}): AdminSwitchResult {
  const el = document.createElement('div')
  el.className = 'admin-switch'

  const mdSwitch = document.createElement('md-switch') as MdSwitch
  if (opts.checked) mdSwitch.selected = true
  if (opts.disabled) mdSwitch.setAttribute('disabled', '')
  mdSwitch.setAttribute('aria-label', opts.label)

  // 隐藏的真实 checkbox：镜像 md-switch 选中态，供 .input.checked / getSwitchValue() 读取
  const input = document.createElement('input')
  input.type = 'checkbox'
  input.className = 'admin-switch__input'
  input.checked = !!opts.checked
  input.disabled = !!opts.disabled
  input.style.cssText = 'position:absolute;opacity:0;width:0;height:0;margin:0;padding:0;pointer-events:none;'

  mdSwitch.addEventListener('change', () => {
    input.checked = mdSwitch.selected
    opts.onChange?.(mdSwitch.selected)
  })
  input.addEventListener('change', () => {
    mdSwitch.selected = input.checked
  })

  const label = document.createElement('span')
  label.className = 'admin-switch__label'
  label.textContent = opts.label
  // 点文字等价于点开关
  label.addEventListener('click', () => {
    if (mdSwitch.hasAttribute('disabled')) return
    mdSwitch.selected = !mdSwitch.selected
  })

  el.append(mdSwitch, label, input)

  if (opts.hint) {
    const hint = document.createElement('span')
    hint.className = 'admin-switch__hint'
    hint.textContent = opts.hint
    el.appendChild(hint)
  }

  return { el, input, label }
}
