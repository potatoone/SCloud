/**
 * 管理后台 — 概览页面
 *
 * 结构：统计卡网格 → 上传趋势 → 双列（用户排行 / 存储用量）→ 文件类型分布。
 * 页面内所有纵向间距由 adminPage() 的 gap 提供，各区块自身不写 margin。
 */
import { createIcon } from '@/components/md'
import { adminApi, type TrendPoint, type UserSpaceRankItem, type StorageUsageItem, type FileTypeDistItem } from '@/lib/api/admin'
import { createEmptyState } from '@/components/ui'
import { adminLoading } from './admin-widgets'
import { formatSize } from '@/lib/utils'
import { adminPage, createSectionCard, adminProgress } from './admin-common'
import { t } from '@/stores/i18n-store'

/** 统计卡的配色语义（与 _admin.css 的 --primary/--accent/--neutral/--danger 对应） */
type Tone = 'primary' | 'accent' | 'neutral' | 'danger'

export async function renderOverview(container: HTMLElement): Promise<void> {
  container.appendChild(adminLoading())
  try {
    const [stats, userRank, storageUsage, fileTypeDist, trend] = await Promise.all([
      adminApi.getStats(),
      adminApi.getUserSpaceRank(10).catch(() => null),
      adminApi.getStorageUsage().catch(() => null),
      adminApi.getFileTypeDist().catch(() => null),
      adminApi.getTrend('upload', 7).catch(() => null),
    ])
    container.innerHTML = ''

    const page = adminPage()

    // ---- 基础统计卡片 ----
    const grid = document.createElement('div')
    grid.className = 'admin-grid'

    const items: { label: string; value: string; icon: string; tone: Tone }[] = [
      { label: t('admin.totalUsers'), value: String(stats?.totalUsers ?? 0), icon: 'people', tone: 'primary' },
      { label: t('admin.activeUsers'), value: String(stats?.activeUsers ?? 0), icon: 'trending_up', tone: 'accent' },
      { label: t('admin.totalFiles'), value: String(stats?.totalFiles ?? 0), icon: 'description', tone: 'neutral' },
      { label: t('admin.storageUsed'), value: formatSize(stats?.totalUsedBytes ?? 0), icon: 'storage', tone: 'primary' },
      { label: t('admin.trashCount'), value: String(stats?.recycleCount ?? 0), icon: 'delete', tone: 'danger' },
      { label: t('admin.shareCount'), value: String(stats?.activeShares ?? 0), icon: 'share', tone: 'accent' },
    ]

    for (const item of items) {
      const card = document.createElement('div')
      card.className = 'admin-stat'

      const iconWrap = document.createElement('div')
      iconWrap.className = `admin-stat__icon admin-stat__icon--${item.tone}`
      iconWrap.appendChild(createIcon(item.icon))
      card.appendChild(iconWrap)

      const value = document.createElement('div')
      value.className = 'admin-stat__value'
      value.textContent = item.value
      card.appendChild(value)

      const label = document.createElement('div')
      label.className = 'admin-stat__label'
      label.textContent = item.label
      card.appendChild(label)

      grid.appendChild(card)
    }
    page.appendChild(grid)

    // ---- 近 7 天上传趋势 ----
    page.appendChild(createTrendCard(trend))

    // ---- 双列布局：用户排行 + 存储用量 ----
    const twoCol = document.createElement('div')
    twoCol.className = 'admin-grid admin-grid--fixed'
    twoCol.appendChild(createUserRankCard(userRank))
    twoCol.appendChild(createStorageUsageCard(storageUsage))
    page.appendChild(twoCol)

    // ---- 文件类型分布 ----
    page.appendChild(createFileTypeDistCard(fileTypeDist))

    container.appendChild(page)
  } catch {
    container.innerHTML = ''
    container.appendChild(createEmptyState(t('admin.loadFailed'), 'error_outline'))
  }
}

function createTrendCard(trend: TrendPoint[] | null): HTMLElement {
  const card = createSectionCard(t('admin.uploadTrend7d'), 'show_chart', t('admin.uploadTrendSubtitle'))

  if (!trend || !Array.isArray(trend) || trend.length === 0) {
    card.appendChild(createEmptyState(t('admin.noTrendData'), 'show_chart'))
    return card
  }

  const maxBytes = Math.max(...trend.map((p) => p.uploadBytes), 1)
  const chart = document.createElement('div')
  chart.className = 'admin-chart'

  for (const point of trend) {
    const col = document.createElement('div')
    col.className = 'admin-chart__col'

    const track = document.createElement('div')
    track.className = 'admin-chart__track'
    const bar = document.createElement('div')
    bar.className = 'admin-chart__bar'
    bar.style.height = `${(point.uploadBytes / maxBytes) * 100}%`
    track.appendChild(bar)
    col.appendChild(track)

    const d = new Date(point.date)
    col.appendChild(chartLabel(`${d.getMonth() + 1}/${d.getDate()}`))
    col.appendChild(chartLabel(formatSize(point.uploadBytes)))

    chart.appendChild(col)
  }

  card.appendChild(chart)
  return card
}

function chartLabel(text: string): HTMLElement {
  const el = document.createElement('div')
  el.className = 'admin-chart__label'
  el.textContent = text
  return el
}

function createUserRankCard(rank: UserSpaceRankItem[] | null): HTMLElement {
  const card = createSectionCard(t('admin.userRankTop10'), 'bar_chart', t('admin.userRankSubtitle'))

  if (!rank || !Array.isArray(rank) || rank.length === 0) {
    card.appendChild(createEmptyState(t('admin.noData'), 'bar_chart'))
    return card
  }

  const maxBytes = Math.max(...rank.map((r) => r.usedBytes), 1)

  for (let i = 0; i < rank.length; i++) {
    const item = rank[i]
    const row = document.createElement('div')
    row.className = 'admin-rank'

    const num = document.createElement('span')
    num.className = i < 3 ? 'admin-badge admin-badge--top' : 'admin-badge'
    num.textContent = `${i + 1}`
    row.appendChild(num)

    const name = document.createElement('span')
    name.className = 'admin-rank__name'
    name.textContent = item.nickname || item.username
    row.appendChild(name)

    // 固定宽度，避免长条抢视觉、也让各行的数值列对齐
    row.appendChild(adminProgress((item.usedBytes / maxBytes) * 100, 'primary', true))

    const size = document.createElement('span')
    size.className = 'admin-rank__value admin-rank__value--w1'
    size.textContent = formatSize(item.usedBytes)
    row.appendChild(size)

    card.appendChild(row)
  }

  return card
}

function createStorageUsageCard(usage: StorageUsageItem[] | null): HTMLElement {
  const card = createSectionCard(t('admin.storageUsageTitle'), 'storage', t('admin.storageUsageSubtitle'))

  if (!usage || !Array.isArray(usage) || usage.length === 0) {
    card.appendChild(createEmptyState(t('admin.noData'), 'storage'))
    return card
  }

  for (const item of usage) {
    const row = document.createElement('div')
    row.className = 'admin-rank'

    const name = document.createElement('span')
    name.className = 'admin-rank__name'
    // textContent 已按纯文本渲染，不能再 escapeHtml，否则会显示成字面 "&amp;"
    name.textContent = `${item.name} (${item.type})`
    row.appendChild(name)

    const count = document.createElement('span')
    count.className = 'admin-rank__value admin-rank__value--w1'
    count.textContent = t('admin.fileCount', { n: item.fileCount })
    row.appendChild(count)

    const size = document.createElement('span')
    size.className = 'admin-rank__value admin-rank__value--w2'
    size.textContent = formatSize(item.usedBytes)
    row.appendChild(size)

    card.appendChild(row)
  }

  return card
}

function createFileTypeDistCard(dist: FileTypeDistItem[] | null): HTMLElement {
  const card = createSectionCard(t('admin.fileTypeDistTitle'), 'pie_chart', t('admin.fileTypeDistSubtitle'))

  if (!dist || !Array.isArray(dist) || dist.length === 0) {
    card.appendChild(createEmptyState(t('admin.noData'), 'pie_chart'))
    return card
  }

  const totalSize = Math.max(...dist.map((d) => d.size), 1)

  for (const item of dist) {
    const row = document.createElement('div')
    row.className = 'admin-rank'

    const ext = document.createElement('span')
    ext.className = 'admin-rank__key'
    ext.textContent = `.${item.ext || 'unknown'}`
    row.appendChild(ext)

    row.appendChild(adminProgress((item.size / totalSize) * 100, 'accent'))

    const count = document.createElement('span')
    count.className = 'admin-rank__value admin-rank__value--w1'
    count.textContent = t('admin.itemCount', { n: item.count })
    row.appendChild(count)

    const size = document.createElement('span')
    size.className = 'admin-rank__value admin-rank__value--w2'
    size.textContent = formatSize(item.size)
    row.appendChild(size)

    card.appendChild(row)
  }

  return card
}
