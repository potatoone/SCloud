/**
 * File List Keyboard & Drag — 键盘快捷键处理 + 拖拽框选。
 */
import { getNodeForElement } from '@/lib/dom-node-map'
import { fileState } from '@/stores/file-store'
import { clipboard } from '@/stores/clipboard-store'
import { filesApi } from '@/lib/api/files'
import { ui } from '@/stores/ui-store'
import { toast, confirmDialog } from '@/components/ui'
import { t } from '@/stores/i18n-store'

import type { ListState } from './file-list-types'
import { updateSelectionStyle, getSelectedNodesFromContainer, handleFileOpen } from './file-list-types'
import { startInlineRename } from './file-list-rename'

// ============================================================
// 键盘快捷键处理
// ============================================================

export async function handleDeleteSelected(container: HTMLElement): Promise<void> {
  const nodes = getSelectedNodesFromContainer(container)
  if (nodes.length === 0) return
  // 保护系统配置文件夹不可删除
  const protectedNodes = nodes.filter((n) => n.name === '.SCloud-Config')
  if (protectedNodes.length > 0) {
    toast({ message: t('file.protectedFolder'), type: 'error' })
    return
  }
  const ok = await confirmDialog({ title: t('file.deleteConfirm'), content: t('file.confirmDelete', { count: nodes.length }) })
  if (!ok) return
  try { await filesApi.delete(nodes.map((n) => n.path)); toast({ message: t('file.deletedToTrash') }); container.dispatchEvent(new CustomEvent('scloud:reload')) }
  catch { toast({ message: t('file.deleteFailed'), type: 'error' }) }
}

export function handleSelectAll(container: HTMLElement): void {
  const allIds: string[] = []
  container.querySelectorAll('[data-id]').forEach((el) => {
    const id = (el as HTMLElement).dataset.id
    if (id) allIds.push(id)
  })
  fileState.setSelection(allIds)
  updateSelectionStyle(container)
}

export function handleCopy(container: HTMLElement): void {
  const nodes = getSelectedNodesFromContainer(container)
  if (nodes.length === 0) { toast({ message: t('file.selectFirst') }); return }
  clipboard.set(nodes, 'copy', fileState.currentPath)
  toast({ message: t('file.copied', { count: nodes.length }) })
}

export function handleCut(container: HTMLElement): void {
  const nodes = getSelectedNodesFromContainer(container)
  if (nodes.length === 0) { toast({ message: t('file.selectFirst') }); return }
  clipboard.set(nodes, 'cut', fileState.currentPath)
  toast({ message: t('file.cut', { count: nodes.length }) })
}

export async function handlePaste(_container: HTMLElement, reload: () => void): Promise<void> {
  if (!clipboard.hasItems()) { toast({ message: t('file.clipboardEmpty') }); return }
  try {
    const paths = clipboard.nodes.map((n) => n.path)
    if (clipboard.mode === 'copy') { await filesApi.copy(paths, fileState.currentPath); toast({ message: t('file.pasteDone') }) }
    else { await filesApi.move(paths, fileState.currentPath); toast({ message: t('file.moveDone') }); clipboard.clear() }
    reload()
  } catch { toast({ message: t('file.pasteFailed'), type: 'error' }) }
}

export function handleRenameSingle(container: HTMLElement, reload: () => void): void {
  const selectedId = Array.from(fileState.selectedIds)[0]
  // 同 file-list.ts:ID 直接进入 CSS 属性选择器,须先转义避免选择器语法错误。
  const el = container.querySelector('[data-id="' + CSS.escape(selectedId) + '"]') as HTMLElement
  const node = getNodeForElement(el)
  if (!node) return
  // 就地重命名：输入框落在文件名处，替代弹窗
  startInlineRename(container, node, reload)
}

export function handleKeyboardNav(key: string, container: HTMLElement, state: ListState): void {
  const items = Array.from(container.querySelectorAll<HTMLElement>('[data-id]'))
  if (items.length === 0) return

  let newIndex = state.keyboardFocusIndex
  switch (key) {
    case 'ArrowDown':
      newIndex = state.keyboardFocusIndex < items.length - 1 ? state.keyboardFocusIndex + 1 : 0
      break
    case 'ArrowUp':
      newIndex = state.keyboardFocusIndex > 0 ? state.keyboardFocusIndex - 1 : items.length - 1
      break
    case 'ArrowRight':
    case 'ArrowLeft':
      if (ui.viewMode === 'grid') {
        newIndex = key === 'ArrowRight'
          ? (state.keyboardFocusIndex < items.length - 1 ? state.keyboardFocusIndex + 1 : state.keyboardFocusIndex)
          : (state.keyboardFocusIndex > 0 ? state.keyboardFocusIndex - 1 : state.keyboardFocusIndex)
      }
      break
    default: return
  }

  if (newIndex >= 0 && newIndex < items.length && newIndex !== state.keyboardFocusIndex) {
    state.keyboardFocusIndex = newIndex
    const target = items[newIndex]
    const id = target.dataset.id
    if (id) {
      fileState.select(id)
      updateSelectionStyle(container)
      target.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
      target.focus({ preventScroll: true })
    }
  }
}

export { handleFileOpen }

// ============================================================
// 拖拽框选
// ============================================================

// const:变量本身从不重新赋值(只有其属性被就地修改)。
const dragState = {
  active: false, started: false, startX: 0, startY: 0,
  ctrlHeld: false, baseSelection: new Set<string>(),
  box: null as HTMLDivElement | null, container: null as HTMLElement | null,
}

const DRAG_THRESHOLD = 5
let docListenersRegistered = false

// ---- 行包围矩形缓存 ----
// mousemove 中对全部行调用 getBoundingClientRect 会强制同步布局（每帧 O(N) reflow）。
// 改为 mousedown 时缓存一次，拖拽期间仅做几何比较；滚动 / 尺寸变化时失效并按需重算。
interface CachedRow { id: string; rect: DOMRect }

let cachedRows: CachedRow[] = []
let cachedRowsContainer: HTMLElement | null = null

function cacheRowRects(container: HTMLElement): void {
  const rows: CachedRow[] = []
  container.querySelectorAll<HTMLElement>('[data-id]').forEach((el) => {
    const id = el.dataset.id
    if (id) rows.push({ id, rect: el.getBoundingClientRect() })
  })
  cachedRows = rows
  cachedRowsContainer = container
}

function invalidateRowRects(): void {
  cachedRows = []
  cachedRowsContainer = null
}

function ensureDocListeners(): void {
  if (docListenersRegistered) return
  docListenersRegistered = true

  // 任意可滚动容器滚动（scroll 不冒泡，用捕获阶段）或窗口尺寸变化时，缓存 rect 失效
  document.addEventListener('scroll', invalidateRowRects, true)
  window.addEventListener('resize', invalidateRowRects)

  document.addEventListener('mousemove', (e: MouseEvent) => {
    if (!dragState.active || !dragState.container) return
    const { startX, startY, container, baseSelection } = dragState
    const dx = Math.abs(e.clientX - startX)
    const dy = Math.abs(e.clientY - startY)

    if (!dragState.started) {
      if (dx < DRAG_THRESHOLD && dy < DRAG_THRESHOLD) return
      dragState.started = true
      if (!dragState.ctrlHeld) { fileState.clearSelection(); updateSelectionStyle(container) }
      const box = document.createElement('div')
      box.className = 'explorer-selection-box'
      document.body.appendChild(box)
      dragState.box = box
    }

    if (!dragState.box) return
    const left = Math.min(startX, e.clientX)
    const top = Math.min(startY, e.clientY)
    dragState.box.style.left = `${left}px`
    dragState.box.style.top = `${top}px`
    dragState.box.style.width = `${dx}px`
    dragState.box.style.height = `${dy}px`

    const rect = { left, top, right: left + dx, bottom: top + dy }
    // 使用 mousedown 时缓存的各行 rect；滚动/尺寸变化失效后按需重算一次
    if (cachedRowsContainer !== container) cacheRowRects(container)
    const newSelection = new Set(baseSelection)
    for (const { id, rect: r } of cachedRows) {
      if (r.left < rect.right && r.right > rect.left && r.top < rect.bottom && r.bottom > rect.top) {
        newSelection.add(id)
      }
    }
    fileState.setSelection(Array.from(newSelection))
    updateSelectionStyle(container)

    // 边缘自动滚动
    const cr = container.getBoundingClientRect()
    if (e.clientY - cr.top < 40) container.scrollTop -= 8
    else if (cr.bottom - e.clientY < 40) container.scrollTop += 8
  })

  document.addEventListener('mouseup', () => {
    if (!dragState.active) return
    dragState.active = false
    if (dragState.box) { dragState.box.remove(); dragState.box = null }
    if (!dragState.started && !dragState.ctrlHeld) {
      fileState.clearSelection()
      if (dragState.container) updateSelectionStyle(dragState.container)
    }
    dragState.started = false
    dragState.container = null
    invalidateRowRects()
  })
}

export function enableDragSelect(container: HTMLElement): void {
  ensureDocListeners()
  container.addEventListener('mousedown', (e: MouseEvent) => {
    if (e.button !== 0) return
    const target = e.target as HTMLElement
    if (target.closest('[data-id]')) return
    dragState.active = true
    dragState.started = false
    dragState.startX = e.clientX
    dragState.startY = e.clientY
    dragState.ctrlHeld = e.ctrlKey || e.metaKey
    dragState.container = container
    dragState.baseSelection = dragState.ctrlHeld ? new Set(fileState.selectedIds) : new Set()
    // 缓存各行 rect：拖拽期间只做几何比较，避免每次 mousemove 触发全量 reflow
    cacheRowRects(container)
    e.preventDefault()
  })
}
