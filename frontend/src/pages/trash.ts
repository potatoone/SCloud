/**
 * 回收站页 — /trash
 */
import '@/components/md'
import { createIcon, createCompactIconBtn } from '@/components/md'
import { filesApi, type TrashItem } from '@/lib/api/files'
import {
  createPage,
  createEmptyState,
  createLoading,
  createPagination,
  EXPLORER_PAGINATION_STYLE,
  toast,
  confirmDialog,
} from '@/components/ui'
import { errMessage, formatSize, formatRelativeTime } from '@/lib/utils'
import { createFileRow, createFileRowList } from '@/components/file/file-row'
import { t } from '@/stores/i18n-store'

/** 回收站页单页条数（与后端默认一致；上限 500） */
const TRASH_PAGE_SIZE = 50

export function createTrashPage(): HTMLElement {
  // 纯页（与最近访问/搜索一致）：不带文件管理侧栏。
  // 此前内嵌 createFileManagerLayout，独立开窗时会多出一个侧栏；
  // 而在文件壳窗口内切换时，壳只取 .page 内容区，内嵌布局本来就会被丢弃。
  const { container, content } = createPage(t('trash.title'), t('trash.subtitle'))

  const listContainer = document.createElement('div')
  content.appendChild(listContainer)
  listContainer.appendChild(createLoading())

  /** 当前页条目与分页状态 */
  let currentItems: TrashItem[] = []
  let currentPage = 1
  let currentTotal = 0

  const reload = () => loadTrash(listContainer, currentPage, (items, total) => {
    currentItems = items
    currentTotal = total
  })

  // 页头右上角操作：批量还原 / 清空回收站
  const header = container.querySelector('.page-header')
  if (header) {
    // 批量还原 — 一次请求还原全部条目
    const restoreAllBtn = document.createElement('button')
    restoreAllBtn.className = 'x-btn-primary'
    restoreAllBtn.type = 'button'
    restoreAllBtn.appendChild(createIcon('restore'))
    const restoreLabel = document.createElement('span')
    restoreLabel.textContent = t('trash.restoreAll')
    restoreAllBtn.appendChild(restoreLabel)
    restoreAllBtn.addEventListener('click', async () => {
      if (currentTotal === 0 && currentItems.length === 0) {
        toast({ message: t('trash.empty') })
        return
      }
      const ok = await confirmDialog({
        title: t('trash.confirmRestoreAllTitle'),
        // 以服务端 total 为准：分页 UI 只展示当前页,"全部"必须覆盖所有页
        content: t('trash.confirmRestoreAllContent', { n: currentTotal || currentItems.length }),
        confirmText: t('trash.restoreAll'),
      })
      if (!ok) return
      try {
        const { restored, failed } = await restoreAllPages()
        if (failed > 0) {
          toast({
            message: t('trash.restorePartialFailed', { ok: restored, n: failed }),
            type: 'warning',
          })
        } else {
          toast({ message: t('trash.restored') })
        }
        currentPage = 1
        reload()
      } catch (e) {
        // 服务端的业务文案（如"仅文件属主可还原"）才是有用的信息，不要吞掉
        toast({ message: errMessage(e, t('trash.restoreFailed')), type: 'error' })
      }
    })

    // 清空回收站 — 紧凑危险按钮
    const emptyBtn = document.createElement('button')
    emptyBtn.className = 'x-btn-danger'
    emptyBtn.type = 'button'
    emptyBtn.appendChild(createIcon('delete_forever'))
    const emptyLabel = document.createElement('span')
    emptyLabel.textContent = t('trash.emptyTrash')
    emptyBtn.appendChild(emptyLabel)
    emptyBtn.addEventListener('click', async () => {
      const ok = await confirmDialog({
        title: t('trash.confirmEmptyTitle'),
        content: t('trash.confirmEmptyContent'),
        confirmText: t('trash.confirmEmptyBtn'),
      })
      if (!ok) return
      try {
        // 按服务端返回的三类计数如实提示：toast 互斥（新的会顶掉旧的），
        // 所以只能合成一条文案，不能"已清空"之后再补一条"还有 N 条没清掉"
        const res = await filesApi.emptyTrash()
        if (res.failed > 0) {
          toast({ message: t('trash.emptyFailed', { n: res.failed }), type: 'error' })
        } else if (res.purged > 0 && res.skipped > 0) {
          toast({
            message: t('trash.emptiedWithSkipped', { purged: res.purged, n: res.skipped }),
            type: 'warning',
          })
        } else if (res.purged > 0) {
          toast({ message: t('trash.emptied') })
        } else if (res.skipped > 0) {
          toast({ message: t('trash.emptySkipped', { n: res.skipped }), type: 'warning' })
        } else {
          toast({ message: t('trash.empty') })
        }
        reload()
      } catch (e) {
        toast({ message: errMessage(e, t('trash.operationFailed')), type: 'error' })
      }
    })

    header.appendChild(restoreAllBtn)
    header.appendChild(emptyBtn)
  }

  reload()

  return container
}

/** 回收站请求序号：连点翻页时丢弃过期响应，避免旧页覆盖新页 */
let trashSeq = 0

async function loadTrash(
  container: HTMLElement,
  page: number,
  onLoaded?: (items: TrashItem[], total: number) => void,
): Promise<void> {
  const seq = ++trashSeq
  try {
    const result = await filesApi.trashList({ page, pageSize: TRASH_PAGE_SIZE })
    if (seq !== trashSeq) return
    container.innerHTML = ''
    onLoaded?.(result.items, result.total)

    if (result.items.length === 0) {
      container.appendChild(createEmptyState(t('trash.empty'), 'delete_outline'))
      return
    }

    const list = createFileRowList()
    for (const item of result.items) {
      list.appendChild(createTrashRow(item, () => loadTrash(container, page, onLoaded)))
    }
    container.appendChild(list)

    // 服务端分页：后端默认只返回一页,必须显式翻页才能看到其余条目。
    const totalPages = Math.max(1, Math.ceil(result.total / TRASH_PAGE_SIZE))
    if (totalPages > 1) {
      container.appendChild(
        createPagination(page, totalPages, (p) => {
          void loadTrash(container, p, onLoaded)
        }, EXPLORER_PAGINATION_STYLE, {
          prev: t('file.prevPage'),
          next: t('file.nextPage'),
        }),
      )
    }
  } catch {
    if (seq !== trashSeq) return
    container.innerHTML = ''
    container.appendChild(createEmptyState(t('trash.loadFailed'), 'error_outline'))
  }
}

/**
 * "全部还原"覆盖**所有分页**:反复取第一页并分批还原,直到取空。
 * 此前只还原当前已加载的一页,却向用户承诺"全部",剩余条目被静默留下。
 *
 * 为什么每轮都取第一页而不是递增页码:成功还原的条目立即从结果集消失,
 * 后面的条目会前移,递增页码会跳过它们。seen 集合保证"还原失败而滞留
 * 的条目"不会导致死循环(本页全部重复时收尾,失败条目留给下一轮重试)。
 */
async function restoreAllPages(): Promise<{ restored: number; failed: number }> {
  /** 单次还原请求携带的 id 数上限(与后端批量接口的合理负载一致) */
  const RESTORE_BATCH = 200
  const seen = new Set<string>()
  let restored = 0
  let failed = 0
  let lastError = ''
  for (;;) {
    const result = await filesApi.trashList({ page: 1, pageSize: 500 })
    const fresh = result.items.filter((it) => !seen.has(it.id))
    for (const it of fresh) seen.add(it.id)
    if (fresh.length === 0) break
    // 分批提交,避免单请求携带数千个 id
    for (let i = 0; i < fresh.length; i += RESTORE_BATCH) {
      const batch = fresh.slice(i, i + RESTORE_BATCH).map((it) => it.id)
      try {
        await filesApi.restore(batch)
        restored += batch.length
      } catch (e) {
        // 单批失败不中断整体：不可处置的条目（非属主）不该让其余条目也还原不了。
        // 失败条目已进 seen，下一轮不会重复提交，收尾时统一汇总。
        failed += batch.length
        lastError = errMessage(e, String(e))
      }
    }
  }
  // 一条都没成功时把服务端的错误抛出去，让调用方显示真正的原因
  if (restored === 0 && failed > 0) throw new Error(lastError)
  return { restored, failed }
}

function createTrashRow(item: TrashItem, onReload: () => void): HTMLElement {
  const restoreBtn = createCompactIconBtn('restore', t('trash.restore'), 28, 14)
  restoreBtn.addEventListener('click', async (e) => {
    e.stopPropagation()
    try {
      await filesApi.restore([item.id])
      toast({ message: t('trash.restored') })
      onReload()
    } catch (e) {
      // 带上服务端的业务文案（如"仅文件属主可还原"），否则用户只看到"恢复失败"
      toast({ message: errMessage(e, t('trash.restoreFailed')), type: 'error' })
    }
  })

  return createFileRow({
    node: { name: item.name, isDir: item.isDir, size: item.size },
    title: item.name,
    subtitle: `${formatSize(item.size)} · ${formatRelativeTime(item.deletedAt)}`,
    actions: [restoreBtn],
  })
}
