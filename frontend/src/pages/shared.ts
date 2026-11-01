/**
 * 我的分享页 — /shared
 *
 * 支持多条件筛选（关键词 / 状态 / 密码保护 / 创建时间范围）。
 *
 * 为什么筛选在这里是必需能力而非锦上添花:分享链接一旦发出就独立于 ACL 权限
 * 体系,改权限不会让它失效,因此"链接管理"是唯一的失效手段。列表只有文件名与
 * 过期时间时,用户面对一屏链接无从判断该撤销哪一条,最后只能全撤或都不撤 ——
 * 按备注检索、按日期收窄,才让"链接独立于权限"这个设计真正可用。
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
import { xTextField, xSelect, xButton } from '@/components/widgets'
import { createDateField } from '@/components/date-picker'
import { formatRelativeTime } from '@/lib/utils'
import { toast } from '@/components/ui'
import { createFileRowList } from '@/components/file/file-row'
import { createShareRow } from '@/components/share/share-row'
import { t } from '@/stores/i18n-store'
import type { ShareListFilter, ShareStatus } from '@/types/share'

/** 我的分享页单页条数（与后端默认一致；上限 500） */
const SHARE_PAGE_SIZE = 50

export function createSharedPage(): HTMLElement {
  // 纯页（与最近访问/搜索一致）：不带文件管理侧栏，独立开窗不再多出侧栏
  const { container, content } = createPage(t('shared.title'), t('shared.subtitle'))

  /** 当前页码（筛选变更时重置为 1） */
  let currentPage = 1

  const filterBar = createShareFilterBar(() => {
    // 筛选条件变化 → 回到第一页,避免停留在超出结果集的页码上
    currentPage = 1
    void reload()
  })
  content.appendChild(filterBar.el)

  const listHost = document.createElement('div')
  content.appendChild(listHost)

  /**
   * 读取当前筛选条件。
   * 空值一律不放进 filter:client 的 buildUrl 会丢弃 undefined/空串,
   * 后端因此收不到该参数,语义正好是"不限制"。
   */
  function readFilter(): ShareListFilter {
    const filter: ShareListFilter = {}

    const keyword = String((filterBar.keyword as HTMLInputElement & { value: string }).value || '').trim()
    if (keyword) filter.keyword = keyword

    if (filterBar.status.value) filter.status = filterBar.status.value as ShareStatus

    if (filterBar.password.value === 'yes') filter.hasPassword = true
    else if (filterBar.password.value === 'no') filter.hasPassword = false

    const from = filterBar.from.getValue()
    const to = filterBar.to.getValue()
    if (from && to && from > to) {
      // 日期区间颠倒时后端会返回 400;这里提前拦截,避免用户看到一条
      // 与操作无关的"加载失败"。
      toast({ message: t('shared.invalidRange'), type: 'error' })
      return {}
    }
    if (from) filter.from = from
    if (to) filter.to = to

    return filter
  }

  /** 请求序号：翻页与筛选下拉"选完即查"都可能并发，旧响应不得覆盖新页 */
  let shareSeq = 0

  async function reload(): Promise<void> {
    const seq = ++shareSeq
    listHost.innerHTML = ''
    listHost.appendChild(createLoading())
    try {
      const result = await shareApi.list(currentPage, SHARE_PAGE_SIZE, readFilter())
      if (seq !== shareSeq) return
      listHost.innerHTML = ''

      if (result.items.length === 0) {
        // 筛选后页码越界（如最后一页仅剩一条被取消）时回退到第一页重查
        if (currentPage > 1 && result.total > 0) {
          currentPage = 1
          void reload()
          return
        }
        listHost.appendChild(createEmptyState(t('share.empty'), 'share'))
        return
      }

      const list = createFileRowList()
      for (const share of result.items) {
        list.appendChild(createShareRow(share, {
          copyLabel: t('shared.copyLink'),
          cancelLabel: t('shared.cancelShare'),
          cancelTitle: t('shared.cancelShareTitle'),
          confirmCancel: t('shared.confirmCancelShare'),
          canceled: t('shared.shareCanceled'),
          // 备注可改而 token 不变:改错备注时不必删掉重建(重建会让已发出的链接失效)。
          editLabel: t('shared.editRemark'),
          onRemarkUpdated: () => void reload(),
          subtitleParts: (s) => {
            const parts: string[] = []
            // 备注置于首位:它是辨识链接用途的主线索,其余都是可推算的元数据。
            parts.push(t('shared.remarkLabel', { text: s.remark || t('shared.remarkEmpty') }))
            parts.push(t('shared.downloadTimes', { n: s.downloads }))
            if (s.maxDownloads) parts.push(t('shared.maxDownloadsLabel', { n: s.maxDownloads }))
            if (s.expireAt) parts.push(t('shared.expireAt', { time: formatRelativeTime(s.expireAt) }))
            else parts.push(t('shared.neverExpire'))
            parts.push(t('shared.createdAt', { time: formatRelativeTime(s.createdAt) }))
            return parts
          },
        }))
      }
      listHost.appendChild(list)

      // 服务端分页：后端默认只返回一页,必须显式翻页才能看到其余条目。
      const totalPages = Math.max(1, Math.ceil(result.total / SHARE_PAGE_SIZE))
      if (totalPages > 1) {
        listHost.appendChild(
          createPagination(currentPage, totalPages, (p) => {
            currentPage = p
            void reload()
          }, EXPLORER_PAGINATION_STYLE, {
            prev: t('file.prevPage'),
            next: t('file.nextPage'),
          }),
        )
      }
    } catch {
      if (seq !== shareSeq) return
      listHost.innerHTML = ''
      listHost.appendChild(createEmptyState(t('shared.loadFailed'), 'error_outline'))
    }
  }

  void reload()

  return container
}

/** 筛选栏句柄：暴露各控件供 readFilter 取当前值。 */
interface ShareFilterBar {
  el: HTMLElement
  keyword: HTMLElement
  status: HTMLElement & { value: string }
  password: HTMLElement & { value: string }
  from: ReturnType<typeof createDateField>
  to: ReturnType<typeof createDateField>
}

/**
 * 创建分享筛选栏。
 *
 * 交互约定:下拉与日期一旦变更立即重新查询(单次点击即见效);关键词需要
 * 输入过程,按 Enter 或点"查询"才触发,避免每敲一个字就打一次接口。
 */
function createShareFilterBar(onApply: () => void): ShareFilterBar {
  const bar = document.createElement('div')
  bar.style.cssText =
    'display:flex;flex-wrap:wrap;gap:var(--scloud-space-3,12px);align-items:flex-end;margin-bottom:var(--scloud-space-4,16px)'

  const keyword = xTextField({
    label: t('shared.filterKeyword'),
    placeholder: t('shared.filterKeywordPlaceholder'),
  })
  keyword.classList.add('share-filter-keyword')
  keyword.addEventListener('keydown', (e) => {
    if ((e as KeyboardEvent).key === 'Enter') onApply()
  })

  const status = xSelect({
    label: t('shared.filterStatus'),
    options: [
      { value: '', label: t('shared.statusAll') },
      { value: 'active', label: t('shared.statusActive') },
      { value: 'expired', label: t('shared.statusExpired') },
      { value: 'exhausted', label: t('shared.statusExhausted') },
    ],
  })
  status.addEventListener('change', onApply)

  const password = xSelect({
    label: t('shared.filterPassword'),
    options: [
      { value: '', label: t('shared.passwordAll') },
      { value: 'yes', label: t('shared.passwordYes') },
      { value: 'no', label: t('shared.passwordNo') },
    ],
  })
  password.addEventListener('change', onApply)

  const from = createDateField({ label: t('shared.filterFrom') })
  const to = createDateField({ label: t('shared.filterTo') })
  from.el.classList.add('share-filter-date')
  to.el.classList.add('share-filter-date')
  // 日期是"选完即生效"的离散操作,直接触发查询符合直觉。
  ;(from.el as HTMLElement).addEventListener('change', onApply)
  ;(to.el as HTMLElement).addEventListener('change', onApply)

  const applyBtn = xButton('filled', t('shared.filterApply'))
  applyBtn.addEventListener('click', onApply)

  const resetBtn = xButton('text', t('shared.filterReset'))
  resetBtn.addEventListener('click', () => {
    ;(keyword as unknown as { value: string }).value = ''
    status.value = ''
    password.value = ''
    from.setValue('')
    to.setValue('')
    onApply()
  })

  bar.appendChild(keyword)
  bar.appendChild(status)
  bar.appendChild(password)
  bar.appendChild(from.el)
  bar.appendChild(to.el)
  bar.appendChild(applyBtn)
  bar.appendChild(resetBtn)

  return { el: bar, keyword, status, password, from, to }
}
