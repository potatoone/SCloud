/**
 * File Drag Move — 多选拖拽移动文件。
 *
 * 基于 HTML5 Drag & Drop API：
 * - dragstart：在文件行上发起拖拽，写入选中的路径列表
 * - dragover：阻止默认行为以允许 drop，高亮目标目录
 * - dragleave：移除高亮
 * - drop：调用 filesApi.move 批量移动
 *
 * 拖拽目标：
 * 1. 文件列表中的目录行（移入该目录）
 * 2. 文件列表空白区域（移到当前目录，即同目录不操作）
 * 3. 侧栏目录树节点（移入对应目录）
 */
import type { FileNode } from '@/types/file'
import { fileState } from '@/stores/file-store'
import { filesApi } from '@/lib/api/files'
import { getSelectedNodesFromContainer } from './file-list-types'
import { toast } from '@/components/ui'
import { t } from '@/stores/i18n-store'

// 自定义 MIME 类型，携带选中文件路径
const DRAG_MIME = 'application/x-scloud-files'

// 拖拽时携带的数据
interface DragPayload {
  paths: string[]
  srcPath: string
}

// 拖拽预览浮层
let dragGhost: HTMLElement | null = null

/**
 * 获取当前选中的文件路径列表。
 * 如果拖拽的节点在选中集合中，则移动所有选中项；否则只移动该节点。
 */
function getDragPaths(container: HTMLElement, node: FileNode): string[] {
  if (fileState.isSelected(node.id)) {
    const nodes = getSelectedNodesFromContainer(container)
    return nodes.map((n) => n.path)
  }
  return [node.path]
}

/**
 * 创建拖拽预览浮层（显示选中数量）。
 */
function createDragGhost(count: number): HTMLElement {
  const ghost = document.createElement('div')
  ghost.className = 'explorer-drag-ghost'
  const icon = document.createElement('span')
  icon.className = 'scloud-icon'
  icon.textContent = 'drive_file_move'
  ghost.appendChild(icon)
  const text = document.createElement('span')
  text.textContent = count > 1
    ? t('file.dragMoveCount', { count })
    : t('file.dragMove')
  ghost.appendChild(text)
  ghost.style.position = 'fixed'
  ghost.style.top = '-9999px'
  ghost.style.left = '-9999px'
  document.body.appendChild(ghost)
  return ghost
}

/**
 * 在文件行上启用拖拽。
 * 在 attachRowEvents 中调用。
 */
export function enableRowDrag(
  row: HTMLElement,
  node: FileNode,
  container: HTMLElement,
): void {
  // 只有目录或文件本身可拖拽；目录可作 drop 目标
  row.draggable = true

  row.addEventListener('dragstart', (e: DragEvent) => {
    if (!e.dataTransfer) return

    const paths = getDragPaths(container, node)
    const payload: DragPayload = { paths, srcPath: fileState.currentPath }
    e.dataTransfer.setData(DRAG_MIME, JSON.stringify(payload))
    e.dataTransfer.effectAllowed = 'move'

    // 设置自定义拖拽预览
    if (dragGhost) { dragGhost.remove(); dragGhost = null }
    dragGhost = createDragGhost(paths.length)
    e.dataTransfer.setDragImage(dragGhost, 10, 10)
  })

  row.addEventListener('dragend', () => {
    if (dragGhost) { dragGhost.remove(); dragGhost = null }
    // 清理所有 drop 高亮
    document.querySelectorAll('.explorer-drop-target').forEach((el) => {
      el.classList.remove('explorer-drop-target')
    })
  })

  // 目录行作为 drop 目标
  if (node.type === 'dir') {
    row.addEventListener('dragover', (e: DragEvent) => {
      if (!e.dataTransfer || !e.dataTransfer.types.includes(DRAG_MIME)) return
      e.preventDefault()
      e.dataTransfer.dropEffect = 'move'
      row.classList.add('explorer-drop-target')
    })

    row.addEventListener('dragleave', () => {
      row.classList.remove('explorer-drop-target')
    })

    row.addEventListener('drop', (e: DragEvent) => {
      e.preventDefault()
      e.stopPropagation()
      row.classList.remove('explorer-drop-target')
      const data = e.dataTransfer?.getData(DRAG_MIME)
      if (!data) return
      try {
        const payload = JSON.parse(data) as DragPayload
        // 防止移到自身或同目录
        if (payload.paths.includes(node.path)) {
          toast({ message: t('file.dragMoveSelf'), type: 'error' })
          return
        }
        // 同目录提示
        if (payload.srcPath === node.parentPath) return
        doMove(payload.paths, node.path)
      } catch { /* ignore */ }
    })
  }
}

/**
 * 在文件列表容器空白处绑定 drop（移到当前目录，同目录不操作）。
 */
export function enableContainerDrop(
  container: HTMLElement,
  reload: () => void,
): void {
  container.addEventListener('dragover', (e: DragEvent) => {
    if (!e.dataTransfer || !e.dataTransfer.types.includes(DRAG_MIME)) return
    // 只在空白区域允许（不在文件行上）
    const target = e.target as HTMLElement
    if (target.closest('[data-id]')) return
    e.preventDefault()
    e.dataTransfer.dropEffect = 'move'
    container.classList.add('explorer-drop-target-area')
  })

  container.addEventListener('dragleave', (e: DragEvent) => {
    const target = e.target as HTMLElement
    if (target === container) {
      container.classList.remove('explorer-drop-target-area')
    }
  })

  container.addEventListener('drop', (e: DragEvent) => {
    if (!e.dataTransfer) return
    const data = e.dataTransfer.getData(DRAG_MIME)
    if (!data) return
    // 只在空白区域处理
    const target = e.target as HTMLElement
    if (target.closest('[data-id]')) return
    e.preventDefault()
    e.stopPropagation()
    container.classList.remove('explorer-drop-target-area')
    try {
      const payload = JSON.parse(data) as DragPayload
      // 同目录不操作
      if (payload.srcPath === fileState.currentPath) return
      doMove(payload.paths, fileState.currentPath, reload)
    } catch { /* ignore */ }
  })
}

/**
 * 为侧栏树节点绑定 drop 目标。
 */
export function enableTreeDrop(
  treeRow: HTMLElement,
  targetPath: string,
  reload: () => void,
): void {
  treeRow.addEventListener('dragover', (e: DragEvent) => {
    if (!e.dataTransfer || !e.dataTransfer.types.includes(DRAG_MIME)) return
    e.preventDefault()
    e.dataTransfer.dropEffect = 'move'
    treeRow.classList.add('explorer-drop-target')
  })

  treeRow.addEventListener('dragleave', () => {
    treeRow.classList.remove('explorer-drop-target')
  })

  treeRow.addEventListener('drop', (e: DragEvent) => {
    e.preventDefault()
    e.stopPropagation()
    treeRow.classList.remove('explorer-drop-target')
    const data = e.dataTransfer?.getData(DRAG_MIME)
    if (!data) return
    try {
      const payload = JSON.parse(data) as DragPayload
      if (payload.paths.includes(targetPath)) {
        toast({ message: t('file.dragMoveSelf'), type: 'error' })
        return
      }
      if (payload.srcPath === targetPath) return
      doMove(payload.paths, targetPath, reload)
    } catch { /* ignore */ }
  })
}

/**
 * 执行移动操作并给出反馈。
 */
async function doMove(paths: string[], dest: string, reload?: () => void): Promise<void> {
  try {
    await filesApi.move(paths, dest)
    toast({ message: t('file.moveDone') })
    reload?.()
    // 通知全局文件变更
    document.dispatchEvent(new CustomEvent('scloud:files-changed', { detail: { path: dest } }))
  } catch {
    toast({ message: t('file.pasteFailed'), type: 'error' })
  }
}
