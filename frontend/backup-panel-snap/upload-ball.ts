/**
 * 上传队列球 — 状态栏圆球 + 独立浮动面板 (v4.0)。
 *
 * - 无任务时不渲染（球消失）。
 * - 有任务时显示为 32px 圆球，进度用动态水位背景表达（不再显示百分比文字）。
 * - 新任务添加时自动展开 5 秒后自动收起（页面刷新恢复的任务不自动展开）。
 * - 可手动点击展开/收起。
 * - 队列彻底清空后球消失。
 * - 独立 fixed 面板挂载到 body，脱离胶囊 overflow/transform 限制。
 * - Dynamic Island 形变动画：面板从按钮位置弹出，方向跟随状态栏停靠位置。
 * - 互斥展开：通过 registerActiveBall 实现。
 */
import '@/components/md'
import { createIcon, createIconButton, setIcon, iconHTML } from '@/components/md'
import { uploadStore, upload, selectOverallPercent, selectPendingCount, selectFailedCount, type UploadTask } from '@/stores/upload-store'
import { ui } from '@/stores/ui-store'
import { registerActiveBall, unregisterActiveBall } from '@/components/topbar/ball-manager'
import { t } from '@/stores/i18n-store'
import { formatSize } from '@/lib/utils'
import { snapPanelEdges, snapPanelToTopbar } from '@/lib/pixel-snap'
import { getPanelLayer } from '@/lib/panel-layer'
import { getSignature, getStatusText, createTaskActions } from './task-renderer'

/**
 * 计算面板定位与动画方向（与主题面板 / 用户菜单同一口径）。
 *
 * 面板以状态栏为基准对齐，而不是以球的位置左对齐：
 * - top / bottom 停靠：右对齐胶囊段右缘（与主题面板 / 用户菜单完全同一基准）；
 * - left / right 停靠（竖排）：贴状态栏侧缘，底边对齐内容区底端。
 * 起始仍为 32×32 圆点覆盖球体位置（形变动画起点），展开后 left/top 不变，
 * 由 transform-origin 决定从哪一侧长出；主方向空间不足时翻到另一侧。
 *
 * @param r           球体的视口坐标（仅作状态栏矩形缺失时的回退基准）
 * @param panelW      展开后面板宽度
 * @param panelH      展开后面板高度
 * @param anchorRight 右对齐基准 = 胶囊段右缘视口坐标；缺省时回退到状态栏内容区右缘
 * @returns left/top（fixed 定位）+ transform-origin
 */
function calcPanelPos(r: DOMRect, panelW: number, panelH: number, anchorRight?: number): {
  left: number; top: number; origin: string
} {
  const pos = ui.topbarPos
  const edgeM = 8
  // 坐标吸附到设备像素网格：非整数 DPR（Windows 125%/150%）下避免贴边处出现 0.xpx 细缝
  const dpr = window.devicePixelRatio || 1
  const snap = (v: number): number => Math.round(v * dpr) / dpr
  // 贴合边越过状态栏边缘 1 物理像素，盖住抗锯齿细缝（与主题面板同一手法）
  const cover = 1 / dpr

  const barRect = document.querySelector('.scloud-topbar')?.getBoundingClientRect()
  const barLeft = snap(barRect ? barRect.left : r.left)
  const barRight = snap(barRect ? barRect.right : r.right)
  const barTop = snap(barRect ? barRect.top : r.top)
  const barBottom = snap(barRect ? barRect.bottom : r.bottom)

  const clampLeft = (v: number): number =>
    Math.max(edgeM, Math.min(v, window.innerWidth - panelW - edgeM))
  const clampTop = (v: number): number =>
    Math.max(edgeM, Math.min(v, window.innerHeight - panelH - edgeM))

  if (pos === 'left' || pos === 'right') {
    // 竖排：贴状态栏侧缘（左停靠 → 贴右缘，右停靠 → 贴左缘），
    // 底边对齐内容区底端（状态栏底端去掉边框宽度，与主题面板一致）
    const edge = parseFloat(
      getComputedStyle(document.documentElement).getPropertyValue('--scloud-edge-margin'),
    ) || 8
    const frameBottom = snap(barBottom - edge)
    const toRight = pos === 'left'
    const left = toRight
      ? barRight - cover
      : Math.max(edgeM, barLeft + cover - panelW)
    const top = clampTop(frameBottom + cover - panelH)
    return { left: clampLeft(left), top, origin: toRight ? 'left bottom' : 'right bottom' }
  }

  // top / bottom 停靠：面板右缘对齐胶囊段右缘 —— 与主题面板 / 用户菜单同一基准，
  // 三个面板的右缘落在同一条线上。基准缺失时回退到状态栏内容区右缘
  // （状态栏左右内边距就是 --scloud-edge-margin），不再用 innerWidth 贴屏幕边缘
  const right = snap(anchorRight ?? barRight - edgeM)
  const left = Math.max(edgeM, right - panelW)

  if (pos === 'bottom') {
    // 优先在状态栏上方展开（底边紧贴状态栏顶缘），空间不足时翻到下方
    const topEdge = snap(barTop + cover)
    if (topEdge >= panelH) {
      return { left, top: clampTop(topEdge - panelH), origin: 'bottom right' }
    }
    return { left, top: clampTop(snap(barBottom - cover)), origin: 'top right' }
  }

  // pos === 'top'：优先在状态栏下方展开（顶边紧贴状态栏底缘），空间不足时翻到上方
  const topEdge = snap(barBottom - cover)
  if (window.innerHeight - topEdge >= panelH) {
    return { left, top: clampTop(topEdge), origin: 'top right' }
  }
  return { left, top: clampTop(snap(barTop + cover) - panelH), origin: 'bottom right' }
}

/** 计算起始圆点 fixed 坐标，覆盖按钮位置 */
function calcDotPos(r: DOMRect): { left: number; top: number } {
  return { left: r.left, top: r.top }
}

/** 收缩态圆球直径（与 _upload-queue.css 中 .scloud-upload-ball 的 width/height 一致） */
const BALL_SIZE = 32

/** 创建上传队列球 */
export function createUploadBall(): HTMLElement {
  // 外层容器（始终存在，但球内部根据队列状态决定是否显示）
  const container = document.createElement('div')
  container.className = 'scloud-topbar-upload'

  // root：收缩态 32px 圆球（留在状态栏内）
  const root = document.createElement('div')
  root.className = 'scloud-upload-ball'
  root.setAttribute('role', 'button')
  root.setAttribute('aria-label', t('upload.queue'))
  root.tabIndex = 0
  container.appendChild(root)

  // ---- 水位背景层（进度可视化，位于图标层下方；高度由 CSS 变量驱动） ----
  const water = document.createElement('div')
  water.className = 'scloud-upload-water'
  const waterFill = document.createElement('div')
  waterFill.className = 'scloud-upload-water-fill'
  const waterWave = document.createElement('div')
  waterWave.className = 'scloud-upload-water-wave'
  water.appendChild(waterFill)
  water.appendChild(waterWave)
  root.appendChild(water)

  // ---- 收缩态图标层 ----
  const fabLayer = document.createElement('div')
  fabLayer.className = 'scloud-upload-fab-layer'
  const fabIcon = createIcon('cloud_upload')
  fabIcon.classList.add('fab-icon')
  fabLayer.appendChild(fabIcon)
  root.appendChild(fabLayer)

  // ---- 独立浮动面板（挂载到 body，脱离胶囊 transform/overflow 限制） ----
  const panel = document.createElement('div')
  panel.className = 'scloud-upload-panel'
  // 面板内容层（展开时淡入）
  const panelLayer = document.createElement('div')
  panelLayer.className = 'scloud-upload-panel-layer'
  panel.appendChild(panelLayer)

  // ---- 状态 ----
  let panelOpen = false
  let autoCloseTimer: ReturnType<typeof setTimeout> | null = null
  let lastSignature = ''
  /** 缓存按钮位置，收起时用作动画终点 */
  let lastBtnRect: DOMRect | null = null

  // 从当前 store 状态初始化 — 有恢复的任务时只显示球，不自动展开
  const initialState = uploadStore.get()
  let prevTaskCount = initialState.tasks.length
  let hasTasks = prevTaskCount > 0
  if (hasTasks) {
    container.classList.add('visible')
    updateFab()
  }

  // ---- 展开 / 收缩（独立 fixed 面板，Dynamic Island 形变） ----

  /** closePanel 的移除面板定时器 — openPanel 时取消，防止快速重开被旧定时器移除 */
  let panelRemoveTimer: ReturnType<typeof setTimeout> | null = null

  function openPanel() {
    panelOpen = true
    if (panelRemoveTimer) { clearTimeout(panelRemoveTimer); panelRemoveTimer = null }
    root.classList.add('expanded')
    root.removeAttribute('role')
    if (!panel.isConnected) getPanelLayer().appendChild(panel)
    const r = root.getBoundingClientRect()
    lastBtnRect = r
    const ballSize = BALL_SIZE
    // 展开尺寸从 CSS 变量读（_upload-queue.css 的 --scloud-upload-panel-*），
    // 不再在这里写死：CSS 与 JS 各写一份时宽度一变，面板就会偏离右缘对齐线
    const panelStyle = getComputedStyle(panel)
    // 展开宽度以 CSS 变量为准；窄窗口下 CSS 的 max-width 会钳制实际宽度，
    // 这里同步钳制，右缘对齐才算得准（否则推算出的 left 会让右缘偏离对齐线）
    const panelW = Math.min(
      parseFloat(panelStyle.getPropertyValue('--scloud-upload-panel-w')) || 320,
      parseFloat(panelStyle.maxWidth) || window.innerWidth,
    )
    const panelH = Math.min(
      parseFloat(panelStyle.getPropertyValue('--scloud-upload-panel-h')) || 480,
      window.innerHeight - 96,
    )
    // 右对齐基准取胶囊段（container.parentElement = .scloud-topbar-right），
    // 与主题面板 / 用户菜单同一口径：球容器只是胶囊段里的一格，不能拿它当基准
    const anchorRect = container.parentElement?.getBoundingClientRect()
    const { left, top, origin } = calcPanelPos(r, panelW, panelH, anchorRect?.right)
    const dot = calcDotPos(r)
    // 起始：32×32 圆点覆盖按钮位置
    panel.classList.remove('expanded')
    // 暂停 transition 让起始位置瞬间生效
    panel.style.transition = 'none'
    panel.style.left = `${dot.left}px`
    panel.style.top = `${dot.top}px`
    panel.style.width = `${ballSize}px`
    panel.style.height = `${ballSize}px`
    panel.style.transformOrigin = origin
    void panel.offsetHeight
    // 下一帧：恢复 transition，移动到目标位置 + 展开尺寸
    requestAnimationFrame(() => {
      panel.style.transition = ''
      panel.classList.add('expanded')
      panel.style.left = `${left}px`
      panel.style.top = `${top}px`
      panel.style.width = ''
      panel.style.height = ''
    })
    renderPanel()
    registerActiveBall(panel)
    // 收尾与音乐面板一致：先吸附四边到设备像素网格，再把贴合边越过状态栏边缘 1 物理像素。
    // 必须放在网格吸附之后 —— round 会重新算出 0.xpx 的缝，最后覆盖一次才真正贴边
    setTimeout(() => {
      if (!panelOpen || !panel.isConnected) return
      snapPanelEdges(panel)
      snapPanelToTopbar(panel)
    }, 330)
  }

  function closePanel() {
    panelOpen = false
    root.classList.remove('expanded')
    root.setAttribute('role', 'button')
    // 收缩回 32×32 圆点，并移回到按钮位置
    const r = lastBtnRect ?? root.getBoundingClientRect()
    const dot = calcDotPos(r)
    panel.classList.remove('expanded')
    panel.style.width = `${BALL_SIZE}px`
    panel.style.height = `${BALL_SIZE}px`
    panel.style.left = `${dot.left}px`
    panel.style.top = `${dot.top}px`
    // 动画结束后移除面板
    panelRemoveTimer = setTimeout(() => {
      panelRemoveTimer = null
      panel.remove()
      panel.style.transition = ''
      panel.style.left = ''
      panel.style.top = ''
      panel.style.width = ''
      panel.style.height = ''
      panel.style.transformOrigin = ''
    }, 320)
    unregisterActiveBall(panel)
  }

  /** 自动展开 5 秒后自动收起 */
  function autoExpand() {
    // 取消之前的自动关闭计时器
    if (autoCloseTimer) {
      clearTimeout(autoCloseTimer)
      autoCloseTimer = null
    }
    openPanel()
    autoCloseTimer = setTimeout(() => {
      autoCloseTimer = null
      // 5 秒后自动收起（用户可以再次手动打开）
      if (panelOpen) closePanel()
    }, 5000)
  }

  /** 切换展开/收起（点击或键盘 Enter/Space 激活） */
  function toggleExpanded() {
    // 手动切换时取消自动关闭计时器
    if (autoCloseTimer) {
      clearTimeout(autoCloseTimer)
      autoCloseTimer = null
    }
    if (panelOpen) closePanel()
    else openPanel()
  }

  // 点击收缩态球 → 切换展开/收起
  root.addEventListener('click', (e) => {
    e.stopPropagation()
    toggleExpanded()
  })

  // 键盘可访问：Enter / Space 激活
  root.addEventListener('keydown', (e: KeyboardEvent) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      e.stopPropagation()
      toggleExpanded()
    }
  })

  // 点击外部关闭
  document.addEventListener('click', (e) => {
    if (!panelOpen) return
    // composedPath 穿透 shadow DOM，避免点击面板内 web 组件内部元素时误关
    const path = e.composedPath()
    if (!path.includes(root) && !path.includes(panel)) closePanel()
  })

  // 监听全局收起事件（互斥 / ESC）
  panel.addEventListener('ball-collapse', () => {
    if (panelOpen) closePanel()
  })
  root.addEventListener('ball-collapse', () => {
    if (panelOpen) closePanel()
  })

  // ---- 更新收缩态外观 ----
  function updateFab() {
    const state = uploadStore.get()
    const tasks = state.tasks
    const overall = selectOverallPercent(tasks)
    const pending = selectPendingCount(tasks)
    const failed = selectFailedCount(tasks)
    const conflict = tasks.filter((t) => t.status === 'conflict').length

    root.classList.toggle('has-error', failed > 0)
    root.classList.toggle('has-conflict', conflict > 0)
    root.classList.toggle('uploading', pending > 0)

    // 水位高度由 CSS 变量驱动（整体进度），取代百分比文字
    root.style.setProperty('--scloud-upload-percent', `${overall}%`)

    // 根据状态切换图标
    if (tasks.length === 0) {
      setIcon(fabIcon, 'cloud_upload')
    } else if (pending === 0) {
      setIcon(fabIcon, 'cloud_done')
    } else {
      setIcon(fabIcon, 'cloud_upload')
    }
    // 保留 fab-icon class（setIcon 会重写 className）
    fabIcon.classList.add('fab-icon')
  }

  // ---- 渲染面板 ----
  function renderPanel(): void {
    const state = uploadStore.get()
    const tasks = state.tasks

    panelLayer.innerHTML = ''

    // ---- 头部 ----
    const head = document.createElement('div')
    head.className = 'scloud-upload-head'

    const headTitle = document.createElement('div')
    headTitle.className = 'scloud-upload-head-title'
    headTitle.appendChild(createIcon('cloud_upload'))
    const titleText = document.createElement('span')
    titleText.dataset.role = 'panel-title'
    titleText.textContent = t('upload.queue')
    headTitle.appendChild(titleText)
    head.appendChild(headTitle)

    const headActions = document.createElement('div')
    headActions.className = 'scloud-upload-head-actions'

    // 清除已完成
    const clearBtn = createIconButton('cleaning_services', t('upload.clearCompleted'))
    clearBtn.addEventListener('click', (e) => { e.stopPropagation(); upload.clearCompleted() })
    headActions.appendChild(clearBtn)

    // 全部清除
    const clearAllBtn = createIconButton('delete_sweep', t('upload.clearAll'))
    clearAllBtn.addEventListener('click', (e) => { e.stopPropagation(); upload.clearAll() })
    headActions.appendChild(clearAllBtn)

    // 关闭
    const closeBtn = createIconButton('close', t('upload.collapse'))
    closeBtn.addEventListener('click', (e) => { e.stopPropagation(); closePanel() })
    headActions.appendChild(closeBtn)

    head.appendChild(headActions)
    panelLayer.appendChild(head)

    // ---- 汇总信息 ----
    const summary = document.createElement('div')
    summary.className = 'scloud-upload-summary'

    const summaryInfo = document.createElement('div')
    summaryInfo.className = 'scloud-upload-summary-info'

    const summaryPercent = document.createElement('span')
    summaryPercent.className = 'scloud-upload-summary-percent'
    summaryPercent.dataset.role = 'summary-percent'
    summaryPercent.textContent = `${selectOverallPercent(tasks)}%`
    summaryInfo.appendChild(summaryPercent)

    const summaryStats = document.createElement('span')
    summaryStats.className = 'scloud-upload-summary-stats'
    summaryStats.dataset.role = 'summary-stats'
    summaryStats.textContent = getSummaryStats(tasks)
    summaryInfo.appendChild(summaryStats)

    summary.appendChild(summaryInfo)

    const overallBar = document.createElement('md-linear-progress')
    overallBar.setAttribute('value', String(selectOverallPercent(tasks) / 100))
    overallBar.dataset.role = 'overall-progress'
    summary.appendChild(overallBar)

    panelLayer.appendChild(summary)

    // ---- 任务列表 ----
    if (tasks.length === 0) {
      const empty = document.createElement('div')
      empty.className = 'scloud-upload-empty'
      empty.appendChild(createIcon('cloud_upload'))
      const emptyText = document.createElement('p')
      emptyText.textContent = t('upload.empty')
      empty.appendChild(emptyText)
      panelLayer.appendChild(empty)
      return
    }

    const list = document.createElement('div')
    list.className = 'scloud-upload-list'

    for (const task of tasks) {
      list.appendChild(createTaskItem(task))
    }
    panelLayer.appendChild(list)

    lastSignature = getSignature(tasks)
  }

  /** 汇总统计文本 */
  function getSummaryStats(tasks: UploadTask[]): string {
    const pending = selectPendingCount(tasks)
    const failed = selectFailedCount(tasks)
    const done = tasks.filter(t => t.status === 'done').length
    const conflict = tasks.filter(t => t.status === 'conflict').length
    const totalSpeed = tasks.reduce((sum, t) => sum + (t.speed || 0), 0)
    const parts: string[] = []
    if (pending > 0) parts.push(t('upload.pendingStats', { count: pending }))
    if (conflict > 0) parts.push(t('upload.conflictStats', { count: conflict }))
    if (done > 0) parts.push(t('upload.doneStats', { count: done }))
    if (failed > 0) parts.push(t('upload.failedStats', { count: failed }))
    if (totalSpeed > 0) parts.push(`${formatSize(totalSpeed)}/s`)
    return parts.join(' \u00b7 ') || t('upload.noTasks')
  }

  /** 轻量更新（只更新文本和进度条） */
  function updateDynamic(): void {
    const state = uploadStore.get()
    const tasks = state.tasks
    const sig = getSignature(tasks)

    // 更新总进度条
    const overallBar = panelLayer.querySelector<HTMLElement>('[data-role="overall-progress"]')
    if (overallBar) overallBar.setAttribute('value', String(selectOverallPercent(tasks) / 100))

    // 更新汇总百分比
    const summaryPercent = panelLayer.querySelector<HTMLElement>('[data-role="summary-percent"]')
    if (summaryPercent) summaryPercent.textContent = `${selectOverallPercent(tasks)}%`

    // 更新汇总统计
    const summaryStats = panelLayer.querySelector<HTMLElement>('[data-role="summary-stats"]')
    if (summaryStats) summaryStats.textContent = getSummaryStats(tasks)

    if (sig !== lastSignature) {
      renderPanel()
      return
    }

    // 纯进度更新
    const items = panelLayer.querySelectorAll<HTMLElement>('.scloud-upload-task-item')
    items.forEach((item, i) => {
      const task = tasks[i]
      if (!task) return
      const statusEl = item.querySelector<HTMLElement>('[data-role="task-status"]')
      if (statusEl) statusEl.textContent = getStatusText(task)
      const progBar = item.querySelector<HTMLElement>('[data-role="task-progress"]')
      if (progBar) progBar.setAttribute('value', String(task.percent / 100))
    })
  }

  /** 创建单个任务项 */
  function createTaskItem(task: UploadTask): HTMLElement {
    const item = document.createElement('div')
    item.className = 'scloud-upload-task-item'
    item.dataset.taskId = task.id

    // 状态图标（带背景色）
    const iconWrap = document.createElement('div')
    iconWrap.className = 'scloud-upload-task-icon'
    let iconName: string
    if (task.status === 'done') {
      iconName = 'check_circle'
      iconWrap.classList.add('scloud-upload-task-icon--done')
    } else if (task.status === 'failed') {
      iconName = 'error'
      iconWrap.classList.add('scloud-upload-task-icon--failed')
    } else if (task.status === 'paused') {
      iconName = 'pause_circle'
      iconWrap.classList.add('scloud-upload-task-icon--paused')
    } else if (task.status === 'restored') {
      iconName = 'sync_problem'
      iconWrap.classList.add('scloud-upload-task-icon--restored')
    } else if (task.status === 'conflict') {
      iconName = 'warning'
      iconWrap.classList.add('scloud-upload-task-icon--conflict')
    } else {
      iconName = 'cloud_upload'
      iconWrap.classList.add('scloud-upload-task-icon--active')
    }
    iconWrap.innerHTML = iconHTML(iconName)
    item.appendChild(iconWrap)

    // 中间信息区（文件名 + 底部状态/进度条）
    const info = document.createElement('div')
    info.className = 'scloud-upload-task-info'

    const name = document.createElement('div')
    name.className = 'scloud-upload-task-name'
    name.textContent = task.name
    const sizeLabel = document.createElement('span')
    sizeLabel.className = 'scloud-upload-task-size'
    sizeLabel.textContent = formatSize(task.size)
    name.appendChild(sizeLabel)
    info.appendChild(name)

    const bottom = document.createElement('div')
    bottom.className = 'scloud-upload-task-bottom'

    const status = document.createElement('span')
    status.className = 'scloud-upload-task-status'
    status.dataset.role = 'task-status'
    status.textContent = getStatusText(task)
    bottom.appendChild(status)

    // 进度条（仅上传中显示）
    if (task.status === 'uploading' || task.status === 'hashing' || task.status === 'merging') {
      const progressBar = document.createElement('md-linear-progress')
      progressBar.setAttribute('value', String(task.percent / 100))
      progressBar.dataset.role = 'task-progress'
      progressBar.classList.add('scloud-upload-task-progress')
      bottom.appendChild(progressBar)
    }

    info.appendChild(bottom)
    item.appendChild(info)

    // 右侧操作按钮 — 与 upload-panel 共用构建逻辑
    const actions = document.createElement('div')
    actions.className = 'scloud-upload-task-actions'
    for (const btn of createTaskActions(task, {
      resume: t('upload.resume'),
      retry: t('upload.retry'),
      pause: t('upload.pause'),
      resolve: t('upload.conflictResolve'),
      remove: t('upload.remove'),
    })) {
      actions.appendChild(btn)
    }

    item.appendChild(actions)

    return item
  }

  // ---- 订阅 store ----
  uploadStore.subscribe(() => {
    const state = uploadStore.get()
    const tasks = state.tasks
    const currentCount = tasks.length

    // 队列空 → 球消失
    if (currentCount === 0) {
      if (hasTasks) {
        hasTasks = false
        container.classList.remove('visible')
        if (panelOpen) closePanel()
        if (autoCloseTimer) {
          clearTimeout(autoCloseTimer)
          autoCloseTimer = null
        }
      }
      prevTaskCount = 0
      return
    }

    // 新任务添加（数量增加）→ 球出现 + 自动展开 5s
    if (currentCount > prevTaskCount) {
      if (!hasTasks) {
        hasTasks = true
        container.classList.add('visible')
      }
      updateFab()
      // 静默入队（程序化「新建文件」）只出角标，不顶出面板。
      // addTasks 总是追加到队尾，所以新增项就是 slice(prevTaskCount)。
      const added = tasks.slice(prevTaskCount)
      if (added.some((task) => !task.silent)) autoExpand()
    } else {
      // 数量不变或减少（任务完成/移除）→ 更新外观
      if (!hasTasks) {
        hasTasks = true
        container.classList.add('visible')
      }
      updateFab()
      if (panelOpen) updateDynamic()
    }

    prevTaskCount = currentCount
  })

  return container
}
