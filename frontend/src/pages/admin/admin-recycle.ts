/**
 * 管理后台 — 全站回收站
 *
 * 结构：筛选工具栏（名称/路径关键词 + 总数 / 分页）→ 列头 + 数据表。
 *
 * 为什么管理员需要看全站回收站：用户侧 /trash 只能看到"删除者 ∪ 属主"的条目，
 * 管理员无法回答"谁删了什么、还有多少数据压着配额没释放"。删除动作不写安全日志，
 * 回收站是事后追查文件去向的唯一入口。
 *
 * 处置权：还原（非破坏性）与彻底删除（不可逆、立即释放属主配额）都经服务层
 * 以 admin 身份放行；彻底删除前必须二次确认。
 *
 * 所有字段一律 textContent 渲染（经 adminCell/adminCellPair），
 * 不拼 innerHTML —— 路径与用户名都是用户可控文本。
 */
import { adminButton, adminTextField, adminLoading, adminConfirmDialog } from './admin-widgets'
import { adminApi, type AdminRecycleItem } from '@/lib/api/admin'
import { createEmptyState, toast } from '@/components/ui'
import { errMessage, formatSize, formatDate } from '@/lib/utils'
import {
  adminPage,
  adminToolbar,
  adminToolbarMeta,
  adminDataTable,
  adminColHead,
  adminDataRow,
  adminCell,
  adminCellPair,
  createPagination,
  refreshPage,
  adminTextFieldValue,
} from './admin-common'
import { t, i18n } from '@/stores/i18n-store'

/** 列模板：列头与数据行必须挂同一个，改这里即同时改两处 */
const RECYCLE_COLS = 'admin-cols--recycle'

const recyclePageSize = 50

// 筛选条件放模块级：在筛选结果里翻页、切到别的页面再回来，条件不丢。
let recyclePage = 1
let recycleKeywordFilter = ''

export async function renderRecycle(container: HTMLElement): Promise<void> {
  container.appendChild(adminLoading())
  await loadRecycle(container)
}

async function loadRecycle(container: HTMLElement): Promise<void> {
  try {
    const result = await adminApi.listAdminRecycle(
      recyclePage,
      recyclePageSize,
      recycleKeywordFilter,
    )
    container.innerHTML = ''

    const page = adminPage()

    // ---- 筛选工具栏 ----
    const toolbar = adminToolbar()

    const keywordField = adminTextField({
      label: t('admin.recycle.filterKeyword'),
      value: recycleKeywordFilter,
      placeholder: t('admin.recycle.keywordPlaceholder'),
    })

    const applyFilter = (): void => {
      recycleKeywordFilter = adminTextFieldValue(keywordField)
      recyclePage = 1
      void loadRecycle(container)
    }

    keywordField.addEventListener('keydown', (e: KeyboardEvent) => {
      if (e.key === 'Enter') applyFilter()
    })

    const searchBtn = adminButton('filled', t('admin.seclogs.search'), 'search')
    searchBtn.addEventListener('click', applyFilter)

    const resetBtn = adminButton('text', t('admin.reset'), 'clear')
    resetBtn.addEventListener('click', () => {
      recycleKeywordFilter = ''
      recyclePage = 1
      void loadRecycle(container)
    })

    toolbar.append(keywordField, searchBtn, resetBtn)
    page.appendChild(toolbar)

    const hasFilter = Boolean(recycleKeywordFilter)

    if (result.items.length === 0) {
      page.appendChild(createEmptyState(
        hasFilter ? t('admin.seclogs.emptyFiltered') : t('admin.recycle.empty'),
        hasFilter ? 'search_off' : 'delete',
      ))
      container.appendChild(page)
      return
    }

    // ---- 数据表 ----
    const table = adminDataTable()
    table.appendChild(adminColHead(RECYCLE_COLS, [
      t('admin.recycle.colName'),
      t('admin.recycle.colOwner'),
      t('admin.recycle.colSize'),
      t('admin.recycle.colDeletedAt'),
      t('admin.recycle.colExpireAt'),
      t('admin.shares.colActions'),
    ]))
    for (const item of result.items) {
      table.appendChild(createRecycleRow(item))
    }
    page.appendChild(table)

    // ---- 总数 / 分页：并入顶部工具栏，列表下方不再单占一行 ----
    const meta = adminToolbarMeta(toolbar)

    const totalPages = Math.ceil(result.total / recyclePageSize)
    if (totalPages > 1) {
      meta.appendChild(createPagination(recyclePage, totalPages, (p) => {
        recyclePage = p
        void loadRecycle(container)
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
    container.appendChild(createEmptyState(t('admin.recycle.loadFailed'), 'error_outline'))
  }
}

function createRecycleRow(item: AdminRecycleItem): HTMLElement {
  const nameCell = adminCellPair(
    item.name || item.path,
    item.path,
    item.path,
  )

  const ownerCell = adminCell({
    text: item.ownerName || t('admin.recycle.unknownOwner'),
    title: item.ownerName || `#${item.ownerId}`,
  })

  const sizeCell = adminCell({
    text: item.isDir ? t('admin.recycle.dir') : formatSize(item.size),
    num: !item.isDir,
    tone: 'muted',
  })

  const deletedCell = adminCell({
    text: formatDate(item.deletedAt, i18n.locale),
    tone: 'muted',
  })

  const expireCell = adminCell({
    text: item.expireAt ? formatDate(item.expireAt, i18n.locale) : t('shared.neverExpire'),
    tone: 'muted',
  })

  const actions = document.createElement('div')
  actions.className = 'admin-row__actions'
  actions.appendChild(createRestoreButton(item))
  actions.appendChild(createPurgeButton(item))

  const actionsCell = adminCell({ end: true, nodes: [actions] })

  return adminDataRow(RECYCLE_COLS, [
    nameCell, ownerCell, sizeCell, deletedCell, expireCell, actionsCell,
  ])
}

/** 还原按钮：非破坏性操作（同名冲突时服务端自动重命名） */
function createRestoreButton(item: AdminRecycleItem): HTMLElement {
  const btn = adminButton('text', t('admin.recycle.restore'), 'history')
  btn.addEventListener('click', async () => {
    const confirmed = await adminConfirmDialog({
      title: t('admin.recycle.restoreTitle'),
      content: t('admin.recycle.confirmRestore', { name: item.name || item.path }),
    })
    if (!confirmed) return
    try {
      await adminApi.restoreAdminRecycle([item.id])
      toast({ message: t('admin.recycle.restoreSuccess') })
      refreshPage()
    } catch (e) {
      toast({ message: errMessage(e, t('admin.recycle.restoreFailed')), type: 'error' })
    }
  })
  return btn
}

/** 彻底删除按钮：不可逆，且会立即释放属主配额，确认框必须写明 */
function createPurgeButton(item: AdminRecycleItem): HTMLElement {
  const btn = adminButton('text', t('admin.recycle.purge'), 'delete_forever')
  btn.classList.add('admin-btn-danger')
  btn.addEventListener('click', async () => {
    const confirmed = await adminConfirmDialog({
      title: t('admin.recycle.purgeTitle'),
      content: t('admin.recycle.confirmPurge', { name: item.name || item.path }),
    })
    if (!confirmed) return
    try {
      await adminApi.purgeAdminRecycle(item.id)
      toast({ message: t('admin.recycle.purgeSuccess') })
      refreshPage()
    } catch (e) {
      toast({ message: errMessage(e, t('admin.recycle.purgeFailed')), type: 'error' })
    }
  })
  return btn
}
