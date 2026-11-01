/**
 * 管理后台 — Go 运行时性能监控
 *
 * 结构：基本信息 / 内存 / GC / 构建信息 四张卡片，刷新控件并入基本信息卡片头右侧。
 * 所有键值对走 adminKV，所有进度条走 adminProgress（此前有 4 种进度条外壳）。
 */
import { adminButton, adminLoading } from './admin-widgets'
import { adminApi, type RuntimeStats } from '@/lib/api/admin'
import { createEmptyState } from '@/components/ui'
import { formatSize, formatDate } from '@/lib/utils'
import { adminPage, createSectionCard, adminKV, adminProgress } from './admin-common'
import { t } from '@/stores/i18n-store'

/** 自动刷新定时器 */
let runtimeRefreshTimer: ReturnType<typeof setInterval> | null = null

/** 清除自动刷新定时器（供主页面 cleanup 调用） */
export function clearRuntimeRefreshTimer(): void {
  if (runtimeRefreshTimer) {
    clearInterval(runtimeRefreshTimer)
    runtimeRefreshTimer = null
  }
}

export async function renderRuntime(container: HTMLElement): Promise<void> {
  // 清除之前的定时器
  clearRuntimeRefreshTimer()

  container.appendChild(adminLoading())

  const loadData = async () => {
    try {
      const stats = await adminApi.getRuntimeStats()
      renderRuntimeContent(container, stats)
    } catch {
      container.innerHTML = ''
      container.appendChild(createEmptyState(t('admin.runtime.loadFailed'), 'error_outline'))
    }
  }

  await loadData()

  // 设置自动刷新（每 5 秒）；容器已离开文档时自动停止，不空转
  runtimeRefreshTimer = setInterval(() => {
    if (!container.isConnected) {
      clearRuntimeRefreshTimer()
      return
    }
    void loadData()
  }, 5000)
}

function renderRuntimeContent(container: HTMLElement, stats: RuntimeStats): void {
  container.innerHTML = ''

  const page = adminPage()

  // ---- 基本信息卡片（刷新控件并入卡片头右侧，不再单独占一行工具栏） ----
  const basicCard = createSectionCard(t('admin.runtime.basicInfo'), 'info', t('admin.runtime.basicInfoSub'))
  const head = basicCard.querySelector('.admin-section__head') as HTMLElement
  const actions = document.createElement('div')
  actions.className = 'admin-section__actions'

  const refreshBtn = adminButton('tonal', t('admin.runtime.refresh'), 'refresh')
  refreshBtn.addEventListener('click', () => { void renderRuntime(container) })
  actions.appendChild(refreshBtn)

  const autoLabel = document.createElement('span')
  autoLabel.className = 'admin-text-meta'
  autoLabel.textContent = t('admin.runtime.autoRefresh')
  actions.appendChild(autoLabel)

  head.appendChild(actions)

  basicCard.appendChild(createKVGrid([
    [t('admin.runtime.goVersion'), stats.goVersion],
    [t('admin.runtime.compiler'), stats.compiler],
    [t('admin.runtime.platform'), stats.platform],
    ['GOMAXPROCS', String(stats.gomaxprocs)],
    [t('admin.runtime.logicalCPU'), String(stats.cpuNum)],
    [t('admin.runtime.goroutines'), String(stats.goroutines)],
    [t('admin.runtime.cgoCalls'), stats.cgoCalls.toLocaleString()],
    [t('admin.runtime.uptime'), stats.uptime],
  ]))
  page.appendChild(basicCard)

  // ---- 内存统计卡片 ----
  const memCard = createSectionCard(t('admin.runtime.memStats'), 'memory', t('admin.runtime.memStatsSub'))
  memCard.appendChild(createMemBar(t('admin.runtime.heapInUseSys'), stats.memHeapInUse, stats.memHeapSys))
  memCard.appendChild(createMemBar(t('admin.runtime.allocSys'), stats.memAlloc, stats.memSys))
  memCard.appendChild(createKVGrid([
    [t('admin.runtime.allocCurrent'), formatSize(stats.memAlloc)],
    [t('admin.runtime.allocTotal'), formatSize(stats.memTotalAlloc)],
    [t('admin.runtime.sysMem'), formatSize(stats.memSys)],
    [t('admin.runtime.heapAlloc'), formatSize(stats.memHeapAlloc)],
    [t('admin.runtime.heapSys'), formatSize(stats.memHeapSys)],
    [t('admin.runtime.heapInUse'), formatSize(stats.memHeapInUse)],
    [t('admin.runtime.stackInUse'), formatSize(stats.memStackInUse)],
    [t('admin.runtime.nextGC'), formatSize(stats.memNextGC)],
    [t('admin.runtime.lastGC'), stats.memLastGC === 'N/A' ? t('admin.runtime.none') : formatDate(stats.memLastGC)],
  ]))
  page.appendChild(memCard)

  // ---- GC 统计卡片 ----
  const gcCard = createSectionCard(t('admin.runtime.gcStats'), 'recycling', t('admin.runtime.gcStatsSub'))
  gcCard.appendChild(createKVGrid([
    [t('admin.runtime.gcCount'), stats.gcNum.toLocaleString()],
    [t('admin.runtime.gcPercent'), stats.gcPercent === -1 ? t('admin.runtime.gcDisabled') : `${stats.gcPercent}%`],
    [t('admin.runtime.gcPauseTotal'), stats.gcPauseTotal],
    [t('admin.runtime.gcLastPause'), stats.gcLastPause],
  ]))

  // GC 暂停时间占比条
  if (stats.gcPauseTotalNs > 0 && stats.uptimeSec > 0) {
    const pauseRatio = (stats.gcPauseTotalNs / 1e9) / stats.uptimeSec * 100
    const label = document.createElement('div')
    label.className = 'admin-text-meta'
    label.textContent = t('admin.runtime.gcPauseRatio', {
      ratio: pauseRatio.toFixed(4),
      uptime: stats.uptime,
    })
    gcCard.appendChild(label)
    gcCard.appendChild(adminProgress(pauseRatio, 'accent'))
  }

  page.appendChild(gcCard)

  // ---- 构建信息卡片 ----
  if (stats.buildSettings && stats.buildSettings.length > 0) {
    const buildCard = createSectionCard(t('admin.runtime.buildInfo'), 'build', t('admin.runtime.buildInfoSub'))
    if (stats.buildMainPath) {
      buildCard.appendChild(adminKV(t('admin.runtime.mainModule'), stats.buildMainPath))
    }
    buildCard.appendChild(createKVGrid(
      stats.buildSettings.map((s) => [s.key, s.value || t('admin.runtime.emptyValue')] as [string, string]),
    ))
    page.appendChild(buildCard)
  }

  container.appendChild(page)
}

/** 两列键值网格 */
function createKVGrid(pairs: [string, string][]): HTMLElement {
  const grid = document.createElement('div')
  grid.className = 'admin-grid admin-grid--fixed'
  for (const [label, value] of pairs) {
    grid.appendChild(adminKV(label, value))
  }
  return grid
}

/** 内存占用条：标题行（标签 + 已用/总量）+ 进度条 */
function createMemBar(label: string, used: number, total: number): HTMLElement {
  const wrapper = document.createElement('div')
  wrapper.appendChild(adminKV(label, `${formatSize(used)} / ${formatSize(total)}`))
  const pct = total > 0 ? Math.min(100, (used / total) * 100) : 0
  wrapper.appendChild(adminProgress(pct, pct > 80 ? 'danger' : 'primary'))
  return wrapper
}
