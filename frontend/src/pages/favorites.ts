/**
 * 收藏页 — /favorites
 */
import '@/components/md'
import { createCompactIconBtn } from '@/components/md'
import { filesApi } from '@/lib/api/files'
import { createPage, createEmptyState, createLoading, toast } from '@/components/ui'
import type { FileNode } from '@/types/file'
import { createFileRow, createFileRowList } from '@/components/file/file-row'
import { t } from '@/stores/i18n-store'

export function createFavoritesPage(): HTMLElement {
  // 纯页（与最近访问/搜索一致）：不带文件管理侧栏，独立开窗不再多出侧栏
  const { container, content } = createPage(t('favorites.title'), t('favorites.subtitle'))

  // 收藏数量指示（取消收藏后随之刷新）
  const countEl = document.createElement('div')
  countEl.className = 'file-list-count'
  countEl.style.cssText = 'font-size:var(--scloud-text-sm);color:var(--md-sys-color-on-surface-variant);margin-bottom:var(--scloud-space-2)'
  content.appendChild(countEl)

  const loading = createLoading()
  content.appendChild(loading)

  loadFavorites(content, countEl)

  return container
}

async function loadFavorites(container: HTMLElement, countEl: HTMLElement): Promise<void> {
  try {
    const result = await filesApi.favorites.list()
    container.innerHTML = ''
    countEl.textContent = t('favorites.count', { n: String(result.total ?? result.items.length) })

    if (result.items.length === 0) {
      container.appendChild(createEmptyState(t('favorites.empty'), 'star_border'))
      return
    }

    const list = createFileRowList()
    for (const node of result.items) {
      list.appendChild(createFavoriteRow(node, () => { void loadFavorites(container, countEl) }))
    }
    container.appendChild(list)
  } catch (err) {
    container.innerHTML = ''
    const msg = err instanceof Error ? err.message : t('common.failed')
    container.appendChild(createEmptyState(msg, 'error_outline'))
  }
}

function createFavoriteRow(node: FileNode, onRemoved: () => void): HTMLElement {
  const removeBtn = createCompactIconBtn('star', t('favorites.remove'), 28, 14)
  removeBtn.style.color = 'var(--md-sys-color-primary)'
  removeBtn.addEventListener('click', async (e) => {
    e.stopPropagation()
    try {
      await filesApi.favorites.remove(node.path)
      toast({ message: t('favorites.removed') })
      // 重拉列表：使计数与空状态保持一致（而非仅从 DOM 移除单行）
      onRemoved()
    } catch {
      toast({ message: t('trash.operationFailed'), type: 'error' })
    }
  })

  return createFileRow({
    node,
    title: node.name,
    subtitle: node.path,
    actions: [removeBtn],
    onClick: () => {
      if (node.type === 'dir') {
        import('@/core/router').then(({ router }) =>
          import('@/lib/path').then(({ encodePath }) =>
            router.navigate(`/files${encodePath(node.path)}`),
          ),
        )
      } else {
        import('@/components/file/file-list-types').then(({ handleFileOpen }) => handleFileOpen(node))
      }
    },
  })
}
