/**
 * File List Views — 详细信息视图与网格视图渲染。
 *
 * 列宽与响应式断点全部由 CSS（容器查询）控制，窄容器自动隐藏次要列。
 */
import { createIcon } from '@/components/md'
import type { FileNode } from '@/types/file'
import { ROUTES, type SortKey } from '@/lib/constants'
import { encodePath } from '@/lib/path'
import { router } from '@/core/router'
import { fileState } from '@/stores/file-store'
import { createFileIcon } from '@/components/file/file-icon'
import { formatSize, formatDate } from '@/lib/utils'
import { t } from '@/stores/i18n-store'

import type { FileListOptions, ListState } from './file-list-types'
import { COLUMNS, updateSelectionStyle, handleFileOpen } from './file-list-types'
import { showFileRowContextMenu } from './file-list-menu'
import { enableRowDrag } from './file-drag-move'
import { setNodeForElement } from '@/lib/dom-node-map'

/** 渲染详细信息视图 */
export function renderDetails(
  container: HTMLElement, items: FileNode[], opts: FileListOptions,
  state: ListState, onSortChange: () => void,
): void {
  const header = document.createElement('div')
  header.className = 'explorer-list-header'

  for (const col of COLUMNS) {
    const colEl = document.createElement('div')
    colEl.className = `list-col-header ${col.cls}`

    if (col.sortable) {
      colEl.classList.add('sortable')
      const isActive = fileState.sortBy === col.key
      if (isActive) { colEl.classList.add('sorted'); colEl.dataset.dir = fileState.sortDir }
      colEl.addEventListener('click', () => {
        if (isActive) fileState.toggleSortDir()
        else fileState.setSortBy(col.key as SortKey)
        state.page = 1
        onSortChange()
      })

      const labelEl = document.createElement('span')
      labelEl.textContent = t(col.label)
      colEl.appendChild(labelEl)
      if (isActive) {
        const sortIcon = createIcon(fileState.sortDir === 'asc' ? 'arrow_upward' : 'arrow_downward')
        sortIcon.className = 'list-col-sort-icon'
        colEl.appendChild(sortIcon)
      }
    } else {
      colEl.textContent = t(col.label)
    }
    header.appendChild(colEl)
  }
  container.appendChild(header)

  const listBody = document.createElement('div')
  listBody.className = 'explorer-list-body'
  listBody.setAttribute('role', 'list')
  for (const node of items) listBody.appendChild(createDetailRow(node, opts, container))
  container.appendChild(listBody)
}

/**
 * 行语义与键盘可达性（详情行 / 网格项共用）。
 * - role=listitem：作为 role=list 容器的子项。
 * - tabindex=-1：支持方向键聚焦（handleKeyboardNav 会 focus 目标行），不进入 Tab 顺序。
 * - 获得焦点时同步选中态，保证键盘操作作用于可见焦点项。
 */
function applyRowSemantics(el: HTMLElement, node: FileNode, container: HTMLElement): void {
  el.dataset.id = String(node.id)
  el.setAttribute('role', 'listitem')
  el.tabIndex = -1
  setNodeForElement(el, node)
  el.addEventListener('focus', () => {
    if (!fileState.isSelected(node.id)) {
      fileState.select(node.id)
      updateSelectionStyle(container)
    }
  })
}

/** 创建详细行 */
function createDetailRow(node: FileNode, opts: FileListOptions, container: HTMLElement): HTMLElement {
  const row = document.createElement('div')
  row.className = 'explorer-list-row'
  applyRowSemantics(row, node, container)
  if (fileState.isSelected(node.id)) row.classList.add('active')

  const nameCol = document.createElement('div')
  nameCol.className = 'list-col-name'
  const iconWrapper = document.createElement('span')
  iconWrapper.className = 'list-col-icon'
  iconWrapper.appendChild(createFileIcon(node, 20))
  nameCol.appendChild(iconWrapper)
  const nameSpan = document.createElement('span')
  nameSpan.className = 'list-col-label'
  nameSpan.textContent = node.name
  nameSpan.title = node.name
  nameCol.appendChild(nameSpan)
  row.appendChild(nameCol)

  const dateCol = document.createElement('div')
  dateCol.className = 'list-col-date'
  dateCol.textContent = formatDate(node.updatedAt)
  row.appendChild(dateCol)

  const typeCol = document.createElement('div')
  typeCol.className = 'list-col-type'
  typeCol.textContent = node.type === 'dir' ? t('fileList.folder') : (node.ext ? t('fileList.fileWithType', { ext: node.ext.toUpperCase() }) : t('fileList.file'))
  row.appendChild(typeCol)

  const sizeCol = document.createElement('div')
  sizeCol.className = 'list-col-size'
  sizeCol.textContent = node.type === 'dir' ? '--' : formatSize(node.size)
  row.appendChild(sizeCol)

  attachRowEvents(row, node, opts, container)
  return row
}

/** 渲染网格视图 */
export function renderGrid(
  container: HTMLElement, items: FileNode[], opts: FileListOptions,
): void {
  const grid = document.createElement('div')
  grid.className = 'explorer-grid-view'
  grid.setAttribute('role', 'list')
  for (const node of items) grid.appendChild(createGridItem(node, opts, container))
  container.appendChild(grid)
}

/** 创建网格项 */
function createGridItem(node: FileNode, opts: FileListOptions, container: HTMLElement): HTMLElement {
  const item = document.createElement('div')
  item.className = 'explorer-grid-item'
  applyRowSemantics(item, node, container)
  item.title = node.name
  if (fileState.isSelected(node.id)) item.classList.add('active')

  const iconArea = document.createElement('div')
  iconArea.className = 'grid-icon-area'
  iconArea.appendChild(createFileIcon(node, 56))
  item.appendChild(iconArea)

  const nameArea = document.createElement('div')
  nameArea.className = 'grid-name-area'
  const nameSpan = document.createElement('span')
  nameSpan.className = 'grid-name-text'
  nameSpan.textContent = node.name
  nameArea.appendChild(nameSpan)
  const subSpan = document.createElement('span')
  subSpan.className = 'grid-name-sub'
  subSpan.textContent = node.type === 'dir' ? t('fileList.folder') : formatSize(node.size)
  nameArea.appendChild(subSpan)
  item.appendChild(nameArea)

  attachRowEvents(item, node, opts, container)
  return item
}

/** 行事件绑定（共用） */
function attachRowEvents(row: HTMLElement, node: FileNode, opts: FileListOptions, container: HTMLElement): void {
  // 多选拖拽移动
  enableRowDrag(row, node, container)

  row.addEventListener('click', (e) => {
    if (e.ctrlKey || e.metaKey) {
      fileState.toggleSelect(String(node.id))
    } else if (e.shiftKey && fileState.lastSelectedId) {
      const allIds = Array.from(container.querySelectorAll('[data-id]'))
        .map((el) => (el as HTMLElement).dataset.id || '')
      fileState.selectRange(fileState.lastSelectedId, String(node.id), allIds)
    } else {
      fileState.select(String(node.id))
    }
    updateSelectionStyle(container)
  })

  row.addEventListener('dblclick', () => {
    if (node.type === 'dir') router.navigate(`${ROUTES.files}${encodePath(node.path)}`)
    else handleFileOpen(node)
  })

  row.addEventListener('contextmenu', (e) => {
    e.preventDefault()
    if (!fileState.isSelected(node.id)) {
      fileState.select(node.id)
      updateSelectionStyle(container)
    }
    showFileRowContextMenu(e, node, opts, container)
  })
}
