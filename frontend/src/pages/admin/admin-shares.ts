/**
 * 管理后台 — 分享管理
 *
 * 结构：筛选工具栏（分享人 / 关键词 / 状态 / 密码保护 / 创建时间区间 + 总数 / 分页）
 *      → 列头 + 数据表。
 *
 * 为什么管理员需要看全站分享：分享链接一旦发出就独立于 ACL 权限体系 ——
 * 用户改权限、退出组、甚至调岗，已发出的链接都不会失效。普通用户的"我的分享"
 * 只能管自己那一份，因此必须有一个全局视角来回答"谁把什么文件分享出去了、
 * 还有哪些链接在生效"，否则敏感文件的对外暴露没有收口。
 *
 * 代价是这让本页成为高敏感界面（可推断组织内部的文件流向），因此：
 *   - 后端路由挂在 admin 组，且每次查询都写一条安全日志（action=share_admin_list）；
 *   - 页面顶部明确告知"查询会被记录"，避免管理员在不知情下留下痕迹；
 *   - 不做任何自动刷新 / 轮询，查询必须由人触发。
 *
 * 所有字段一律 textContent 渲染（经 adminCell/adminCellPair），
 * 不拼 innerHTML —— 备注与路径都是用户可控文本。
 */
import { adminButton, adminTextField, adminSelect, adminLoading, adminConfirmDialog } from './admin-widgets'
import { createCompactIconBtn } from '@/components/md'
import { createDateField } from '@/components/date-picker'
import { copyText } from '@/lib/clipboard'
import { adminApi } from '@/lib/api/admin'
import { createEmptyState, toast } from '@/components/ui'
import { formatDate } from '@/lib/utils'
import {
  adminPage,
  adminToolbar,
  adminToolbarMeta,
  adminDataTable,
  adminColHead,
  adminDataRow,
  adminCell,
  adminCellPair,
  adminChip,
  adminDot,
  narrowSelectValue,
  createPagination,
  refreshPage,
  adminTextFieldValue,
} from './admin-common'
import { t, i18n } from '@/stores/i18n-store'
import type { Share, ShareListFilter, ShareStatus } from '@/types/share'

/** 列模板：列头与数据行必须挂同一个，改这里即同时改两处 */
const SHARE_COLS = 'admin-cols--share'

const sharePageSize = 50

// 筛选条件放模块级：在筛选结果里翻页、切到别的页面再回来，条件不丢。
let sharePage = 1
let shareKeywordFilter = ''
let shareStatusFilter: ShareStatus | '' = ''
let sharePasswordFilter: '' | 'yes' | 'no' = ''
let shareOwnerFilter = ''
let shareFromFilter = ''
let shareToFilter = ''

/**
 * 批量撤销的选中集合（跨页保留：管理员可能想一次撤掉多页的链接）。
 * 筛选条件变化时必须清空 —— 否则会撤掉当前筛选下已不可见的条目。
 */
const selectedShareIds = new Set<string>()

/**
 * 由 loadShares 注册的"刷新批量按钮可用态"回调。
 *
 * 行的勾选回调在模块级函数 createShareRow 里，拿不到 loadShares 内的按钮引用；
 * 用一个模块级回调桥接，避免为了一次勾选重拉整页列表。
 */
let refreshBatchUI: () => void = () => {}

export async function renderShares(container: HTMLElement): Promise<void> {
  container.appendChild(adminLoading())
  await loadShares(container)
}

async function loadShares(container: HTMLElement): Promise<void> {
  try {
    // 空串表示"不筛选"，转成 undefined 让请求层丢弃该参数
    const filter: ShareListFilter = {
      keyword: shareKeywordFilter || undefined,
      status: shareStatusFilter || undefined,
      hasPassword: sharePasswordFilter === '' ? undefined : sharePasswordFilter === 'yes',
      owner: shareOwnerFilter || undefined,
      from: shareFromFilter || undefined,
      to: shareToFilter || undefined,
    }
    const result = await adminApi.listShares(sharePage, sharePageSize, filter)
    container.innerHTML = ''

    const page = adminPage()

    // ---- 筛选工具栏 ----
    const toolbar = adminToolbar()

    const ownerField = adminTextField({
      label: t('admin.shares.filterOwner'),
      value: shareOwnerFilter,
      placeholder: t('admin.shares.ownerPlaceholder'),
    })

    const keywordField = adminTextField({
      label: t('shared.filterKeyword'),
      value: shareKeywordFilter,
      placeholder: t('shared.filterKeywordPlaceholder'),
    })

    const statusSelect = adminSelect({
      label: t('shared.filterStatus'),
      value: shareStatusFilter,
      options: [
        { value: '', label: t('admin.filterAll') },
        { value: 'active', label: t('admin.shares.stateActive') },
        { value: 'expired', label: t('admin.shares.stateExpired') },
        { value: 'exhausted', label: t('admin.shares.stateExhausted') },
      ],
    })
    statusSelect.classList.add('admin-toolbar__narrow')

    const passwordSelect = adminSelect({
      label: t('shared.filterPassword'),
      value: sharePasswordFilter,
      options: [
        { value: '', label: t('admin.filterAll') },
        { value: 'yes', label: t('shared.passwordYes') },
        { value: 'no', label: t('shared.passwordNo') },
      ],
    })
    passwordSelect.classList.add('admin-toolbar__narrow')

    // onChange 里引用后文定义的 applyFilter 是安全的：回调在用户交互时才执行。
    const fromField = createDateField({
      label: t('admin.filterTimeFrom'),
      value: shareFromFilter,
      onChange: () => applyFilter(),
    })
    fromField.el.classList.add('admin-toolbar__narrow')

    const toField = createDateField({
      label: t('admin.filterTimeTo'),
      value: shareToFilter,
      onChange: () => applyFilter(),
    })
    toField.el.classList.add('admin-toolbar__narrow')

    /** 读取筛选栏当前值并重新查询（回到第 1 页 —— 筛选变了页码必须重置） */
    const applyFilter = (): void => {
      const from = fromField.getValue()
      const to = toField.getValue()
      // 前端先拦一道：区间反了后端返回 400，看起来像"查询失败"，
      // 而管理员排查时很容易以为是服务异常而非条件写错。
      if (from && to && from > to) {
        toast({ message: t('admin.filterRangeInvalid'), type: 'error' })
        return
      }
      shareOwnerFilter = adminTextFieldValue(ownerField)
      shareKeywordFilter = adminTextFieldValue(keywordField)
      shareStatusFilter = narrowSelectValue(statusSelect.value, ['active', 'expired', 'exhausted'] as const)
      sharePasswordFilter = narrowSelectValue(passwordSelect.value, ['yes', 'no'] as const)
      shareFromFilter = from
      shareToFilter = to
      // 筛选变了，选中集合必须清空：否则会撤销当前视图里已看不到的条目。
      selectedShareIds.clear()
      sharePage = 1
      void loadShares(container)
    }

    // 下拉与日期是"选完即生效"，文本字段需要显式提交。
    statusSelect.addEventListener('change', applyFilter)
    passwordSelect.addEventListener('change', applyFilter)
    for (const field of [ownerField, keywordField]) {
      field.addEventListener('keydown', (e: KeyboardEvent) => {
        if (e.key === 'Enter') applyFilter()
      })
    }

    const searchBtn = adminButton('filled', t('admin.seclogs.search'), 'search')
    searchBtn.addEventListener('click', applyFilter)

    const resetBtn = adminButton('text', t('admin.reset'), 'clear')
    resetBtn.addEventListener('click', () => {
      shareOwnerFilter = ''
      shareKeywordFilter = ''
      shareStatusFilter = ''
      sharePasswordFilter = ''
      shareFromFilter = ''
      shareToFilter = ''
      selectedShareIds.clear()
      sharePage = 1
      void loadShares(container)
    })

    // ---- 批量操作：全选本页 / 批量撤销 ----
    const selectAllBtn = adminButton('text', t('admin.shares.selectAll'), 'check_box')
    selectAllBtn.addEventListener('click', () => {
      const allSelected = result.items.every((s) => selectedShareIds.has(s.id))
      for (const s of result.items) {
        if (allSelected) selectedShareIds.delete(s.id)
        else selectedShareIds.add(s.id)
      }
      // 重渲染以反映勾选态（选中集合是模块级的，翻页/重渲染不会丢）
      void loadShares(container)
    })

    const batchBtn = adminButton('tonal', t('admin.shares.batchRevoke'), 'delete')
    batchBtn.classList.add('admin-btn-danger')
    batchBtn.addEventListener('click', async () => {
      const ids = Array.from(selectedShareIds)
      if (ids.length === 0) return
      const confirmed = await adminConfirmDialog({
        title: t('admin.shares.batchRevokeTitle'),
        content: t('admin.shares.confirmBatchRevoke', { n: ids.length }),
      })
      if (!confirmed) return
      try {
        const res = await adminApi.batchRevokeShares(ids)
        selectedShareIds.clear()
        if (res && res.failed > 0) {
          // 部分失败必须如实提示：把所有链接都当成已撤掉是安全错觉。
          toast({
            message: t('admin.shares.batchRevokePartial', { ok: res.deleted, failed: res.failed }),
            type: 'warning',
          })
        } else {
          toast({ message: t('admin.shares.batchRevokeSuccess', { n: res?.deleted ?? ids.length }) })
        }
        refreshPage()
      } catch {
        toast({ message: t('admin.shares.deleteFailed'), type: 'error' })
      }
    })

    // 注册给行内勾选回调，用于即时刷新批量按钮可用态（不必重拉整页）
    refreshBatchUI = () => {
      batchBtn.disabled = selectedShareIds.size === 0
    }
    refreshBatchUI()

    toolbar.append(
      ownerField, keywordField, statusSelect, passwordSelect,
      fromField.el, toField.el, searchBtn, resetBtn, selectAllBtn, batchBtn,
    )
    page.appendChild(toolbar)

    const hasFilter = Boolean(
      shareOwnerFilter || shareKeywordFilter || shareStatusFilter ||
      sharePasswordFilter || shareFromFilter || shareToFilter,
    )

    if (result.items.length === 0) {
      page.appendChild(createEmptyState(
        hasFilter ? t('admin.seclogs.emptyFiltered') : t('admin.shares.empty'),
        hasFilter ? 'search_off' : 'share',
      ))
      container.appendChild(page)
      return
    }

    // ---- 数据表 ----
    const table = adminDataTable()
    table.appendChild(adminColHead(SHARE_COLS, [
      '', // 选择框列不需要标题（全选在工具栏）
      '', // 状态点列不需要标题
      t('admin.shares.colNode'),
      t('admin.shares.colRemark'),
      t('admin.shares.colOwner'),
      t('admin.shares.colState'),
      t('admin.shares.colCreatedDownloads'),
      t('admin.shares.colActions'),
    ]))
    for (const share of result.items) {
      table.appendChild(createShareRow(share))
    }
    page.appendChild(table)

    // ---- 总数 / 分页：并入顶部工具栏，列表下方不再单占一行 ----
    const meta = adminToolbarMeta(toolbar)

    const totalPages = Math.ceil(result.total / sharePageSize)
    if (totalPages > 1) {
      meta.appendChild(createPagination(sharePage, totalPages, (p) => {
        sharePage = p
        void loadShares(container)
      }))
    }

    const total = document.createElement('div')
    total.className = 'admin-text-meta'
    total.textContent = hasFilter
      ? t('admin.seclogs.totalFiltered', { n: result.total })
      : t('admin.seclogs.totalRecords', { n: result.total })
    meta.appendChild(total)

    container.appendChild(page)
  } catch {
    container.innerHTML = ''
    container.appendChild(createEmptyState(t('admin.shares.loadFailed'), 'error_outline'))
  }
}

/** 分享状态推导：与后端 ShareStatus* 的口径保持一致（过期优先于次数用尽） */
function shareState(share: Share): { text: string; tone: 'primary' | 'neutral' | 'danger' } {
  if (share.expireAt && new Date(share.expireAt).getTime() <= Date.now()) {
    return { text: t('admin.shares.stateExpired'), tone: 'danger' }
  }
  if (share.maxDownloads != null && share.downloads >= share.maxDownloads) {
    return { text: t('admin.shares.stateExhausted'), tone: 'neutral' }
  }
  return { text: t('admin.shares.stateActive'), tone: 'primary' }
}

function createShareRow(share: Share): HTMLElement {
  const state = shareState(share)

  // 选择框（批量撤销用）。勾选态从模块级集合恢复，翻页/重渲染后不丢。
  const checkCell = adminCell({})
  const check = document.createElement('input')
  check.type = 'checkbox'
  check.className = 'admin-row-check'
  check.checked = selectedShareIds.has(share.id)
  check.addEventListener('change', () => {
    if (check.checked) selectedShareIds.add(share.id)
    else selectedShareIds.delete(share.id)
    refreshBatchUI()
  })
  checkCell.appendChild(check)

  const dotCell = adminCell({})
  dotCell.appendChild(adminDot(state.tone === 'primary' ? 'success' : 'danger'))

  // 节点可能已被删除（僵尸分享）：仍要显示出来，否则管理员无法发现并清理它。
  const nodeCell = adminCellPair(
    share.nodeName || t('admin.shares.nodeMissing'),
    share.nodePath || undefined,
    share.nodePath || share.nodeName,
  )

  const remarkCell = adminCell({
    text: share.remark,
    title: share.remark,
  })

  const ownerCell = adminCell({
    text: share.ownerName || t('admin.seclogs.userPrefix', { id: share.ownerId || '?' }),
    title: share.ownerName || `#${share.ownerId || '?'}`,
  })

  // 状态列第二行放有效期：仅凭"有效/已过期"标签看不出还剩多久，
  // 而到期时间正是管理员决定"要不要提前撤掉"的依据。
  const stateWrap = document.createElement('div')
  stateWrap.appendChild(adminChip(state.text, state.tone))
  const expireMeta = document.createElement('div')
  expireMeta.className = 'admin-text-meta'
  expireMeta.textContent = share.expireAt
    ? t('shared.expireAt', { time: formatDate(share.expireAt, i18n.locale) })
    : t('shared.neverExpire')
  stateWrap.appendChild(expireMeta)
  const stateCell = adminCell({ nodes: [stateWrap] })

  // 创建时间 + 下载用量：两者都是"这条链接的运营信息"，合并列以控制列数。
  const usageMain = formatDate(share.createdAt, i18n.locale)
  const usageSub = share.maxDownloads != null
    ? `${t('shared.downloadTimes', { n: share.downloads })} · ${t('shared.maxDownloadsLabel', { n: share.maxDownloads })}`
    : t('shared.downloadTimes', { n: share.downloads })
  const usageCell = adminCellPair(usageMain, usageSub)

  const actionsCell = adminCell({ end: true, nodes: [createCopyButton(share), createDeleteButton(share)] })

  return adminDataRow(SHARE_COLS, [
    checkCell, dotCell, nodeCell, remarkCell, ownerCell, stateCell, usageCell, actionsCell,
  ])
}

/**
 * 复制分享链接按钮。
 *
 * 链接地址由 token 在前端拼出（`/share/:token`），不依赖列表接口下发 url ——
 * 管理员常在排查现场需要把链接发回给分享人确认。
 */
function createCopyButton(share: Share): HTMLElement {
  const btn = createCompactIconBtn('content_copy', t('shared.copyLink'))
  btn.addEventListener('click', async () => {
    const ok = await copyText(`${location.origin}/share/${share.token}`)
    if (ok) toast({ message: t('admin.shares.copySuccess') })
    else toast({ message: t('admin.shares.copyFailed'), type: 'error' })
  })
  return btn
}

/**
 * 管理员取消分享按钮。
 *
 * 分享链接独立于 ACL 权限体系 —— 用户改权限、退组、调岗都不会让已发出的链接
 * 失效，所以这是管理员对"敏感文件被对外分享"的唯一处置手段。
 * 操作会写入安全日志（share_admin_revoke），确认框里明确告知。
 */
function createDeleteButton(share: Share): HTMLElement {
  const btn = adminButton('text', t('admin.shares.delete'), 'delete')
  btn.classList.add('admin-btn-danger')
  btn.addEventListener('click', async () => {
    const confirmed = await adminConfirmDialog({
      title: t('admin.shares.deleteTitle'),
      content: t('admin.shares.confirmDelete', { remark: share.remark }),
    })
    if (!confirmed) return
    try {
      await adminApi.deleteShare(share.id)
      toast({ message: t('admin.shares.deleteSuccess') })
      // 删除后当前页可能已空，重新拉取当前筛选条件下的列表。
      refreshPage()
    } catch {
      toast({ message: t('admin.shares.deleteFailed'), type: 'error' })
    }
  })
  return btn
}
