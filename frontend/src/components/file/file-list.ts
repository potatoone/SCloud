/**
 * 文件列表 — Explorer 风格
 *
 * 两种视图：
 * - list（详细信息）：可排序的列头（名称 / 修改日期 / 类型 / 大小）+ 数据行
 * - grid（大图标）：网格布局，图标 + 名称
 *
 * 交互：
 * - 单击选中 / Ctrl+Click 多选 / Shift+Click 范围选
 * - 双击打开（目录进入 / 文件编辑器 / 音频播放）
 * - 右键上下文菜单
 * - 空白拖拽框选（rubber band）
 * - 键盘导航（↑↓←→ / Enter / Delete / F2 / Ctrl+A/C/X/V）
 *
 * 路径始终从 fileState.currentPath 读取，保证导航后操作的是新路径。
 * 返回 handle 对象，外部通过 handle.reload() 刷新列表，无需替换容器。
 */
import '@/components/md'
import { getNodeForElement } from '@/lib/dom-node-map'
import { fileState } from '@/stores/file-store'
import { ui } from '@/stores/ui-store'
import { filesApi } from '@/lib/api/files'
import { createEmptyState, createLoading } from '@/components/ui'
import { t } from '@/stores/i18n-store'

import type { FileListOptions, FileListHandle, ListState } from './file-list-types'
import { listPageSize, updateSelectionStyle, createPagination, handleFileOpen } from './file-list-types'
import { renderDetails, renderGrid } from './file-list-views'
import { showFileBlankContextMenu } from './file-list-menu'
import {
  handleDeleteSelected, handleSelectAll, handleCopy, handleCut,
  handlePaste, handleRenameSingle, handleKeyboardNav, enableDragSelect,
} from './file-list-keyboard'
import { enableContainerDrop } from './file-drag-move'

// Re-export types for backward compatibility
export type { FileListOptions, FileListHandle } from './file-list-types'

export function createFileList(opts: FileListOptions = {}): FileListHandle {
  const state: ListState = { page: 1, keyboardFocusIndex: -1 }

  const container = document.createElement('div')
  container.className = 'file-list-container explorer-file-list'
  container.tabIndex = 0

  // 框选监听只绑定一次（此前每次 loadFiles 都会重复绑定，导致监听器累积）
  enableDragSelect(container)

  const reload = (): void => {
    state.page = 1
    state.keyboardFocusIndex = -1
    container.innerHTML = ''
    container.appendChild(createLoading())
    loadFiles(container, opts, state, reload)
  }

  reload()

  // 多选拖拽移动 — 空白区域 drop（移到当前目录）
  enableContainerDrop(container, reload)

  // 空白处右键 — 新建/粘贴/刷新
  container.addEventListener('contextmenu', (e: MouseEvent) => {
    if ((e.target as HTMLElement).closest('[data-id]')) return
    e.preventDefault()
    showFileBlankContextMenu(e, opts, container)
  })

  // 键盘快捷键
  container.addEventListener('keydown', (e: KeyboardEvent) => {
    const tag = (e.target as HTMLElement).tagName
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (e.target as HTMLElement).isContentEditable) return

    const hasSelection = fileState.selectedIds.size > 0

    switch (e.key) {
      case 'Delete':
        e.preventDefault()
        if (hasSelection) handleDeleteSelected(container)
        break
      case 'a':
        if (e.ctrlKey || e.metaKey) { e.preventDefault(); handleSelectAll(container) }
        break
      case 'c':
        if (e.ctrlKey || e.metaKey) { e.preventDefault(); handleCopy(container) }
        break
      case 'x':
        if (e.ctrlKey || e.metaKey) { e.preventDefault(); handleCut(container) }
        break
      case 'v':
        if (e.ctrlKey || e.metaKey) { e.preventDefault(); handlePaste(container, reload) }
        break
      case 'F2':
        e.preventDefault()
        if (hasSelection && fileState.selectedIds.size === 1) handleRenameSingle(container, reload)
        break
      case 'Enter': {
        e.preventDefault()
        if (!hasSelection || fileState.selectedIds.size !== 1) return
        const selectedId = Array.from(fileState.selectedIds)[0]
        // 必须转义:ID 直接进入 CSS 属性选择器,未转义时含引号/方括号的 ID
        // 会让 querySelector 抛 SyntaxError,在 keydown 处理器里无人捕获。
        const el = container.querySelector('[data-id="' + CSS.escape(selectedId) + '"]') as HTMLElement
        const node = getNodeForElement(el)
        if (node) handleFileOpen(node)
        break
      }
      case 'Escape':
        e.preventDefault()
        fileState.clearSelection()
        updateSelectionStyle(container)
        break
      case 'ArrowUp':
      case 'ArrowDown':
      case 'ArrowLeft':
      case 'ArrowRight':
        handleKeyboardNav(e.key, container, state)
        break
    }
  })

  return { el: container, reload }
}

// ============================================================
// 加载文件
// ============================================================

// 模块级加载序号 — 同页面的所有文件列表实例共享，快速切目录时丢弃过期响应
let loadSeq = 0

async function loadFiles(container: HTMLElement, opts: FileListOptions, state: ListState, reload: () => void): Promise<void> {
  const seq = ++loadSeq
  try {
    const { sortBy, sortDir } = fileState
    const result = await filesApi.list({
      path: fileState.currentPath,
      page: state.page,
      pageSize: listPageSize,
      sort: sortBy,
      dir: sortDir,
      showHidden: ui.showHidden,
    })

    // 等待期间发生了新的加载请求 → 当前响应已过期，直接丢弃
    if (seq !== loadSeq) return

    container.innerHTML = ''

    if (result.items.length === 0) {
      container.appendChild(createEmptyState(t('fileList.thisFolderEmpty'), 'folder_open'))
      opts.onStatusUpdate?.(0, 0)
      container.dispatchEvent(new CustomEvent('scloud:files-loaded', { detail: { total: 0 }, bubbles: true }))
      return
    }

    if (ui.viewMode === 'grid') {
      renderGrid(container, result.items, opts)
    } else {
      renderDetails(container, result.items, opts, state, () => loadFiles(container, opts, state, reload))
    }

    opts.onStatusUpdate?.(result.total, 0)
    container.dispatchEvent(new CustomEvent('scloud:files-loaded', { detail: { total: result.total }, bubbles: true }))

    // 分页
    const totalPages = Math.ceil(result.total / listPageSize)
    if (totalPages > 1) {
      container.appendChild(createPagination(state.page, totalPages, (p) => {
        state.page = p
        loadFiles(container, opts, state, reload)
      }))
    }
  } catch (err) {
    if (seq !== loadSeq) return
    container.innerHTML = ''
    const msg = err instanceof Error ? err.message : t('fileList.loadFailed')
    container.appendChild(createEmptyState(msg, 'error_outline'))
  }
}
