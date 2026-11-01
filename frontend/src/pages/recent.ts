/**
 * 最近访问页 — /recent
 */
import '@/components/md'
import { filesApi } from '@/lib/api/files'
import { createPage, createEmptyState, createLoading } from '@/components/ui'
import { formatSize, formatRelativeTime } from '@/lib/utils'
import { createFileRow, createFileRowList } from '@/components/file/file-row'
import { openFileByType } from '@/lib/file-open'
import { t } from '@/stores/i18n-store'

export function createRecentPage(): HTMLElement {
  const { container, content } = createPage(t('recent.title'), t('recent.subtitle'))
  content.appendChild(createLoading())
  loadRecent(content)
  return container
}

async function loadRecent(container: HTMLElement): Promise<void> {
  try {
    const result = await filesApi.recent()
    container.innerHTML = ''

    if (result.items.length === 0) {
      container.appendChild(createEmptyState(t('recent.empty'), 'history'))
      return
    }

    const list = createFileRowList()
    for (const node of result.items) {
      list.appendChild(createFileRow({
        node,
        title: node.name,
        subtitle: `${formatSize(node.size)} · ${formatRelativeTime(node.updatedAt)}`,
        onClick: () => openFileByType(node),
      }))
    }
    container.appendChild(list)
  } catch {
    container.innerHTML = ''
    container.appendChild(createEmptyState(t('recent.loadFailed'), 'error_outline'))
  }
}
