/**
 * Material Web Components 类型声明。
 *
 * 由于 pnpm 严格 node_modules 模式，lit 的传递依赖
 * (@lit/reactive-element, lit-element, lit-html) 未被 hoist，
 * 导致 LitElement 无法正确继承 HTMLElement 类型。
 *
 * 此文件将所有 md-* 自定义元素标签映射到 HTMLElement，
 * 使 document.createElement('md-*') 返回的类型包含 DOM 方法。
 * 与 @material/web 自身的 HTMLElementTagNameMap 声明合并后，
 * 返回类型为 MdXxx & HTMLElement，保留组件属性 + DOM 方法。
 */

interface HTMLElementTagNameMap {
  // Buttons
  'md-filled-button': HTMLElement
  'md-filled-tonal-button': HTMLElement
  'md-outlined-button': HTMLElement
  'md-text-button': HTMLElement
  'md-elevated-button': HTMLElement
  'md-icon-button': HTMLElement

  // Text fields
  'md-outlined-text-field': HTMLElement & { value: string; select(): void; focus(): void }
  'md-filled-text-field': HTMLElement & { value: string; select(): void; focus(): void }

  // Dialog
  'md-dialog': HTMLElement & {
    show(): void
    close(returnValue?: string): void
    open: boolean
    returnValue: string
  }

  // Checkbox / Radio
  'md-checkbox': HTMLElement
  'md-radio': HTMLElement

  // Select
  'md-outlined-select': HTMLElement & { value: string }
  'md-select-option': HTMLElement

  // Menu
  'md-menu': HTMLElement & {
    anchorElement: HTMLElement | null
    open: boolean
    show(): void
    close(): void
  }
  'md-menu-item': HTMLElement
  'md-sub-menu': HTMLElement

  // List
  'md-list': HTMLElement
  'md-list-item': HTMLElement

  // Divider / Switch / Slider
  'md-divider': HTMLElement
  'md-switch': HTMLElement & { selected: boolean }
  'md-slider': HTMLElement & { value: number }

  // Chips
  'md-assist-chip': HTMLElement
  'md-chip': HTMLElement
  'md-filter-chip': HTMLElement
  'md-input-chip': HTMLElement
  'md-suggestion-chip': HTMLElement

  // Progress
  'md-circular-progress': HTMLElement
  'md-linear-progress': HTMLElement & { value: number; indeterminate: boolean }

  // FAB
  'md-fab': HTMLElement
}

// ============================================================================
// 组件类型别名(全局) — 供 HTMLElement 变量收窄,替代 `as any`
// ============================================================================
//
// 用法示例:
//   const field = document.createElement('md-outlined-text-field')
//   ;(field as MdTextField).value = 'x'
//
// 与上面的标签映射配合使用:createElement('md-xxx') 已返回带属性的交叉类型,
// 别名用于变量声明为 HTMLElement 时(如 makeField() 辅助函数的返回值)做收窄。

/** md-outlined-text-field / md-filled-text-field */
type MdTextField = HTMLElement & { value: string; select(): void; focus(): void }
/** md-outlined-select */
type MdSelect = HTMLElement & { value: string }
/** md-switch */
type MdSwitch = HTMLElement & { selected: boolean }
/** md-slider */
type MdSlider = HTMLElement & { value: number; disabled: boolean; min: number; max: number; step: number }
/** md-checkbox / md-radio */
type MdSwitchable = HTMLElement & { selected: boolean; checked: boolean }
