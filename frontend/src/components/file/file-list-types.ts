/**
 * File List Types — 类型定义、列配置、辅助工具函数。
 */
import type { FileNode } from '@/types/file'
import { getNodeForElement } from '@/lib/dom-node-map'
import type { SortKey } from '@/lib/constants'
import { fileState } from '@/stores/file-store'
import { createPagination as createBasePagination, EXPLORER_PAGINATION_STYLE } from '@/components/ui'
import { t } from '@/stores/i18n-store'
import { openFileByType } from '@/lib/file-open'

export interface FileListOptions {
  onStatusUpdate?: (total: number, selected: number) => void
}

export interface FileListHandle {
  el: HTMLElement
  reload: () => void
}

export interface ListState {
  page: number
  keyboardFocusIndex: number
}

export const listPageSize = 100

interface ColumnDef {
  key: SortKey | 'type'
  label: string
  /** 列 class，宽度与响应式（窄容器隐藏列）由 CSS 控制 */
  cls: string
  sortable: boolean
}

export const COLUMNS: ColumnDef[] = [
  { key: 'name', label: 'file.name', cls: 'list-col-name', sortable: true },
  { key: 'time', label: 'file.modified', cls: 'list-col-date', sortable: true },
  { key: 'type', label: 'file.type', cls: 'list-col-type', sortable: false },
  { key: 'size', label: 'file.size', cls: 'list-col-size', sortable: true },
]

/** 更新选中样式 */
export function updateSelectionStyle(container: Element | null): void {
  if (!container) return
  let count = 0
  container.querySelectorAll('[data-id]').forEach((el) => {
    const id = (el as HTMLElement).dataset.id
    if (id && fileState.isSelected(id)) { el.classList.add('active'); count++ }
    else el.classList.remove('active')
  })
  container.dispatchEvent(new CustomEvent('scloud:selection-changed', { detail: { selected: count }, bubbles: true }))
}

/** 分页组件 — 统一实现见 components/ui.ts（此前与 admin-common 各有一份） */
export function createPagination(current: number, total: number, onPage: (p: number) => void): HTMLElement {
  return createBasePagination(current, total, onPage, EXPLORER_PAGINATION_STYLE, {
    prev: t('file.prevPage'),
    next: t('file.nextPage'),
  })
}

/** 获取选中节点（带 fallback） */
export function getSelectedNodes(container: HTMLElement, fallback: FileNode): FileNode[] {
  if (fileState.isSelected(fallback.id) && fileState.selectedIds.size >= 1) {
    const nodes: FileNode[] = []
    container.querySelectorAll('[data-id]').forEach((el) => {
      const id = (el as HTMLElement).dataset.id
      if (id && fileState.isSelected(id)) {
        const node = getNodeForElement(el as HTMLElement)
        if (node) nodes.push(node)
      }
    })
    return nodes.length > 0 ? nodes : [fallback]
  }
  return [fallback]
}

/** 从容器中获取所有选中节点 */
export function getSelectedNodesFromContainer(container: HTMLElement): FileNode[] {
  const ids = fileState.selectedIds
  const nodes: FileNode[] = []
  container.querySelectorAll('[data-id]').forEach((el) => {
    const id = (el as HTMLElement).dataset.id
    if (id && ids.has(id)) {
      // 节点数据经 WeakMap 关联（见 lib/dom-node-map），不能再读已废弃的 el._node：
      // 该属性已无任何写入点，读取恒为 undefined，会导致键盘 Delete/Ctrl+C/Ctrl+X 静默失效。
      const node = getNodeForElement(el as HTMLElement)
      if (node) nodes.push(node)
    }
  })
  return nodes
}

/** 打开文件（按资源类型分发，见 lib/file-open.ts） */
export function handleFileOpen(node: FileNode): void {
  openFileByType(node)
}
