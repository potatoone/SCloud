/**
 * 我的分享页 — /shared-by-me
 *
 * 注意：这不是真实的磁盘目录，而是对"我共享出去的"分享记录的数据库映射
 * （来自 shares 表），与团队空间目录（/shared/<name>）是两回事。
 * 展示当前用户已共享给他人的文件/目录列表，非文件系统浏览。
 *
 * 历史命名曾叫 /shared-space（“共享空间”），易与团队空间目录混淆，故改为 /shared-by-me（“我的分享”）。
 */
import '@/components/md'
import { shareApi } from '@/lib/api/share'
import {
  createPage,
  createEmptyState,
  createLoading,
  createPagination,
  EXPLORER_PAGINATION_STYLE,
} from '@/components/ui'
import { formatRelativeTime } from '@/lib/utils'
import { createFileRowList } from '@/components/file/file-row'
import { createShareRow } from '@/components/share/share-row'
import { t } from '@/stores/i18n-store'

/** 我的分享页单页条数（与后端默认一致；上限 500） */
const SHARED_BY_ME_PAGE_SIZE = 50

export function createSharedByMePage(): HTMLElement {
  // 纯页（与最近访问/搜索一致）：不带文件管理侧栏，独立开窗不再多出侧栏
  const { container, content } = createPage(t('sharedByMe.title'), t('sharedByMe.subtitle'))

  let currentPage = 1
  content.appendChild(createLoading())
  loadSharedByMe(content, currentPage, (p) => {
    currentPage = p
    void loadSharedByMe(content, currentPage)
  })

  return container
}

async function loadSharedByMe(
  container: HTMLElement,
  page: number,
  onPage?: (p: number) => void,
): Promise<void> {
  try {
    const result = await shareApi.list(page, SHARED_BY_ME_PAGE_SIZE)
    container.innerHTML = ''

    if (result.items.length === 0) {
      container.appendChild(createEmptyState(t('sharedByMe.empty'), 'folder_shared'))
      return
    }

    const list = createFileRowList()
    for (const share of result.items) {
      list.appendChild(createShareRow(share, {
        copyLabel: t('sharedByMe.copy'),
        cancelLabel: t('sharedByMe.cancel'),
        cancelTitle: t('sharedByMe.cancelTitle'),
        confirmCancel: t('sharedByMe.confirmCancel', { name: share.nodeName }),
        canceled: t('sharedByMe.canceled'),
        stopPropagation: true,
        subtitleParts: (s) => {
          const parts: string[] = []
          parts.push(s.isDir ? t('sharedByMe.folder') : t('sharedByMe.file'))
          parts.push(t('shared.downloadTimes', { n: s.downloads }))
          if (s.expireAt) parts.push(t('shared.expireAt', { time: formatRelativeTime(s.expireAt) }))
          else parts.push(t('shared.neverExpire'))
          parts.push(t('shared.createdAt', { time: formatRelativeTime(s.createdAt) }))
          return parts
        },
      }))
    }
    container.appendChild(list)

    // 服务端分页：后端默认只返回一页,必须显式翻页才能看到其余条目。
    const totalPages = Math.max(1, Math.ceil(result.total / SHARED_BY_ME_PAGE_SIZE))
    if (totalPages > 1 && onPage) {
      container.appendChild(
        createPagination(page, totalPages, onPage, EXPLORER_PAGINATION_STYLE, {
          prev: t('file.prevPage'),
          next: t('file.nextPage'),
        }),
      )
    }
  } catch (err) {
    container.innerHTML = ''
    const msg = err instanceof Error ? err.message : t('sharedByMe.loadFailed')
    container.appendChild(createEmptyState(msg, 'error_outline'))
  }
}
