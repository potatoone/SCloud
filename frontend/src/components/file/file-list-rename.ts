/**
 * 文件列表内联重命名 — 输入框出现在文件名原位置（不用弹窗），
 * 与桌面图标的重命名（desktop-icons.showRenameInput）同一交互范式。
 *
 * 新建流程配合使用：文件以默认名落盘 → reload → 渲染完成后
 * requestInlineRename() 定位新项并进入改名状态。
 */
import '@/components/md'
import { filesApi } from '@/lib/api/files'
import { getNodeForElement } from '@/lib/dom-node-map'
import { toast } from '@/components/ui'
import { t } from '@/stores/i18n-store'
import type { FileNode } from '@/types/file'

/** 已渲染的行 / 网格项中按路径查找（节点映射存在元素上，需遍历 data-id） */
function findRowByPath(container: HTMLElement, path: string): { el: HTMLElement; node: FileNode } | null {
  for (const el of Array.from(container.querySelectorAll<HTMLElement>('[data-id]'))) {
    const node = getNodeForElement(el)
    if (node && node.path === path) return { el, node }
  }
  return null
}

/** 就地重命名单个节点（Enter / 失焦提交，Escape 取消；成功后回调方刷新列表） */
export function startInlineRename(container: HTMLElement, node: FileNode, onDone?: () => void): void {
  const row = findRowByPath(container, node.path)
  if (!row) return
  const nameEl = row.el.querySelector<HTMLElement>('.list-col-label, .grid-name-text')
  if (!nameEl) return

  const oldName = node.name
  const input = document.createElement('md-outlined-text-field')
  input.className = 'file-inline-rename'
  input.setAttribute('value', oldName)
  nameEl.hidden = true
  nameEl.parentElement?.insertBefore(input, nameEl)
  setTimeout(() => {
    input.focus()
    ;(input as unknown as { select?: () => void }).select?.()
  }, 0)

  let finished = false
  const finish = async (commit: boolean): Promise<void> => {
    // Enter 与 blur 都会触发 finish，用标志防止重命名请求双发
    if (finished) return
    finished = true
    const newName = commit ? ((input as unknown as { value?: string }).value?.trim() || '') : ''
    input.remove()
    nameEl.hidden = false
    if (!newName || newName === oldName) {
      onDone?.()
      return
    }
    try {
      await filesApi.rename(node.path, newName)
      toast({ message: t('file.renameDone') })
      onDone?.()
    } catch {
      toast({ message: t('file.renameFailed'), type: 'error' })
    }
  }

  input.addEventListener('keydown', (e: KeyboardEvent) => {
    if (e.key === 'Enter') {
      e.preventDefault()
      void finish(true)
    } else if (e.key === 'Escape') {
      e.preventDefault()
      void finish(false)
    }
  })
  input.addEventListener('blur', () => { void finish(true) })
}

/**
 * 在下一轮渲染完成后，对指定路径进入内联重命名态（新建文件 / 文件夹用）。
 *
 * 必须在本轮 reload 之前调用：这里挂在 'scloud:files-loaded'
 * （列表渲染完成事件）上定位新项，避免依赖固定延时轮询。
 */
export function requestInlineRename(container: HTMLElement, path: string): void {
  const onLoaded = (): void => {
    container.removeEventListener('scloud:files-loaded', onLoaded)
    window.clearTimeout(timer)
    const row = findRowByPath(container, path)
    if (row) startInlineRename(container, row.node)
  }
  const timer = window.setTimeout(() => {
    container.removeEventListener('scloud:files-loaded', onLoaded)
  }, 8000)
  container.addEventListener('scloud:files-loaded', onLoaded)
}
