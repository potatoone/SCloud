/**
 * 搜索页 — /search?q=...
 */
import '@/components/md'
import { filesApi } from '@/lib/api/files'
import {
  createPage,
  createEmptyState,
  createLoading,
  createPagination,
  EXPLORER_PAGINATION_STYLE,
} from '@/components/ui'
import { formatSize, formatRelativeTime } from '@/lib/utils'
import { router } from '@/core/router'
import { ROUTES } from '@/lib/constants'
import type { RouteContext } from '@/core/router'
import { createFileRow, createFileRowList } from '@/components/file/file-row'
import { openFileByType } from '@/lib/file-open'
import { t } from '@/stores/i18n-store'

/** 搜索结果单页条数（与后端默认一致） */
const SEARCH_PAGE_SIZE = 50

export function createSearchPage(ctx: RouteContext): HTMLElement {
  const query = ctx.query.get('q') || ''
  const { container, content } = createPage(t('searchPage.title'), query ? t('searchPage.resultsFor', { query }) : t('searchPage.enterKeyword'))

  // 搜索框 (md-outlined-text-field)
  const searchInput = document.createElement('md-outlined-text-field')
  searchInput.setAttribute('label', t('searchPage.searchFiles'))
  searchInput.setAttribute('value', query)
  searchInput.style.cssText = 'width:100%;margin-bottom:var(--scloud-space-4)'
  searchInput.addEventListener('keydown', (e: KeyboardEvent) => {
    if (e.key === 'Enter') {
      const q = searchInput.value?.trim()
      if (q) router.navigate(`${ROUTES.search}?q=${encodeURIComponent(q)}`)
    }
  })
  content.appendChild(searchInput)

  const resultsContainer = document.createElement('div')
  content.appendChild(resultsContainer)

  if (query) {
    let currentPage = 1
    resultsContainer.appendChild(createLoading())
    // onPage 必须一路传下去：漏传会让第 2 页渲染时 onPage === undefined，
    // 分页控件整块消失，用户再也翻不了页（只能改 URL）。
    const go = (p: number): void => {
      currentPage = p
      void loadSearchResults(resultsContainer, query, currentPage, go)
    }
    void loadSearchResults(resultsContainer, query, currentPage, go)
  } else {
    resultsContainer.appendChild(createEmptyState(t('searchPage.enterKeywordHint'), 'search'))
  }

  return container
}

/** 搜索请求序号：连点翻页时丢弃过期响应，避免旧页覆盖新页 */
let searchSeq = 0

async function loadSearchResults(
  container: HTMLElement,
  query: string,
  page: number,
  onPage?: (p: number) => void,
): Promise<void> {
  const seq = ++searchSeq
  try {
    const result = await filesApi.search(query, { page, pageSize: SEARCH_PAGE_SIZE })
    if (seq !== searchSeq) return
    container.innerHTML = ''

    if (result.items.length === 0) {
      container.appendChild(createEmptyState(t('searchPage.noMatch'), 'search_off'))
      return
    }

    const list = createFileRowList()
    for (const node of result.items) {
      list.appendChild(createFileRow({
        node,
        title: node.name,
        subtitle: `${node.path} · ${formatSize(node.size)} · ${formatRelativeTime(node.updatedAt)}`,
        onClick: () => openFileByType(node),
      }))
    }
    container.appendChild(list)

    // 服务端分页：后端默认只返回 50 条,过去一次性渲染会让用户误以为结果全集。
    const totalPages = Math.max(1, Math.ceil(result.total / SEARCH_PAGE_SIZE))
    if (totalPages > 1 && onPage) {
      container.appendChild(
        createPagination(page, totalPages, onPage, EXPLORER_PAGINATION_STYLE, {
          prev: t('file.prevPage'),
          next: t('file.nextPage'),
        }),
      )
    }
  } catch {
    if (seq !== searchSeq) return
    container.innerHTML = ''
    container.appendChild(createEmptyState(t('searchPage.searchFailed'), 'error_outline'))
  }
}
