/**
 * Context Menu Types — 右键菜单类型定义。
 */
import type { ContextMenu } from './context-menu'

/** 菜单项配置 */
export interface ContextMenuItemOptions {
  icon?: string
  label: string
  shortcut?: string
  /** 右侧标记图标（Remix Icon 名，如当前项的对勾）；与 shortcut 文本可同时显示 */
  shortcutIcon?: string
  onClick?: () => void
  disabled?: boolean
  enabled?: () => boolean
  danger?: boolean
  hidden?: boolean
  checked?: boolean
  prefix?: HTMLElement | string
  /**
   * 悬停 / 键盘聚焦到该项时触发（Office 工具栏的对齐、颜色等实时预览用）。
   * 只负责"临时应用"——还原由调用方在 onClose 里做，本组件不承诺回滚。
   */
  onHover?: () => void
}

/** 子菜单配置 */
export interface SubmenuOptions {
  icon?: string
  label: string
  shortcut?: string
  disabled?: boolean
  hidden?: boolean
  items: (menu: ContextMenu) => ContextMenu
}

/** 分组标题配置 */
export interface GroupLabelOptions {
  title: string
  hidden?: boolean
}

/** 菜单关闭原因 */
export type CloseReason = 'click-item' | 'click-outside' | 'esc' | 'programmatic'

/** 菜单关闭回调 */
export type CloseCallback = (reason: CloseReason) => void

/** Win11 风格命令按钮行（commandRow）的动作定义 */
export interface ContextMenuCommand {
  icon: string
  label: string
  shortcut?: string
  onClick?: () => void
  enabled?: () => boolean
  disabled?: boolean
  danger?: boolean
  hidden?: boolean
}
