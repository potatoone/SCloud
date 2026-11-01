/**
 * Context Menu Helpers — 文件操作右键菜单便捷工厂。
 */
import { showContextMenu } from './context-menu'
import type { ContextMenu, CloseReason } from './context-menu'
import type { ContextMenuItemOptions } from './context-menu-types'

export interface FileContextMenuAction {
  id: string
  icon: string
  label: string
  shortcut?: string
  danger?: boolean
  /** 返回 false 表示隐藏此项 */
  visible?: () => boolean
  /** 返回 false 表示禁用此项 */
  enabled?: () => boolean
  onClick: () => void
}

export interface FileContextMenuOptions {
  actions: FileContextMenuAction[]
  groups?: Array<{
    title?: string
    ids: string[]
  }>
  onClose?: (reason: CloseReason) => void
}

/**
 * 快速创建文件操作的右键菜单。
 *
 * @example
 * ```ts
 * showFileContextMenu(e, {
 *   actions: [
 *     { id: 'open', icon: 'open_in_new', label: '打开', onClick: () => {} },
 *     { id: 'download', icon: 'download', label: '下载', onClick: () => {} },
 *     { id: 'delete', icon: 'delete', label: '删除', danger: true, onClick: () => {} },
 *   ],
 * })
 * ```
 */
export function showFileContextMenu(e: MouseEvent, opts: FileContextMenuOptions): ContextMenu {
  return showContextMenu(e, (menu) => {
    let groupIdx = 0
    const addedIds = new Set<string>()

    for (const action of opts.actions) {
      if (action.visible && !action.visible()) continue

      // 分组标题逻辑
      if (opts.groups) {
        const group = opts.groups[groupIdx]
        if (group && !group.ids.includes(action.id)) {
          for (let i = groupIdx; i < opts.groups.length; i++) {
            if (opts.groups[i].ids.includes(action.id)) {
              if (i > groupIdx && opts.groups[i].title) {
                menu.groupLabel({ title: opts.groups[i].title! })
              }
              groupIdx = i
              break
            }
          }
        }
      }

      // 组间分隔线
      if (addedIds.size > 0 && opts.groups) {
        const prevGroupIdx = opts.groups.findIndex((g) =>
          g.ids.some((id) => addedIds.has(id))
        )
        const currGroupIdx = opts.groups.findIndex((g) => g.ids.includes(action.id))
        if (prevGroupIdx >= 0 && currGroupIdx >= 0 && currGroupIdx !== prevGroupIdx) {
          if (opts.groups[currGroupIdx].title) {
            menu.groupLabel({ title: opts.groups[currGroupIdx].title! })
          } else {
            menu.separator()
          }
        }
      }

      const disabled = action.enabled ? !action.enabled() : false

      const itemOpts: ContextMenuItemOptions = {
        icon: action.icon,
        label: action.label,
        shortcut: action.shortcut,
        danger: action.danger,
        disabled,
        onClick: action.onClick,
      }

      menu.item(itemOpts)
      addedIds.add(action.id)
    }

    if (opts.onClose) {
      menu.onClose(opts.onClose)
    }

    return menu
  })
}
