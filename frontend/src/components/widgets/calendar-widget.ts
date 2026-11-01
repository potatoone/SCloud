/**
 * 日历组件 — 顶部状态栏圆球 + 独立浮动面板 (v4.0)。
 *
 * - 收缩态：40px 圆球（日历图标 + 日期数字），surface-container-high 背景。
 * - 点击：弹出独立 fixed 面板（挂到浮层面板层 `lib/panel-layer.ts`，脱离胶囊
 *   overflow/transform 限制，并按窗口的方式被内容区形状裁剪）。
 *   面板从按钮位置弹出（Dynamic Island 形变），方向跟随状态栏停靠位置。
 * - 展开内容：今日大日期 + 星期月份 + 月导航 + 日历网格。
 * - 再次点击 / 点击外部 / ESC：收缩回按钮位置。
 * - 互斥展开：通过 app-shell 的 registerActiveBall 实现。
 * - MD3 Expressive 实体卡片；模糊模式下由 _blur.css 加毛玻璃。
 */
import '@/components/md'
import { createIcon, createIconButton, iconClass } from '@/components/md'
import { ui } from '@/stores/ui-store'
import { registerActiveBall, unregisterActiveBall } from '@/components/topbar/ball-manager'
import { t } from '@/stores/i18n-store'
import { snapPanelEdges } from '@/lib/pixel-snap'
import { getPanelLayer } from '@/lib/panel-layer'

// ============================================================
// 日历工具函数
// ============================================================

const WEEKDAYS = ['calendar.weekSun', 'calendar.weekMon', 'calendar.weekTue', 'calendar.weekWed', 'calendar.weekThu', 'calendar.weekFri', 'calendar.weekSat']
const MONTHS = ['calendar.monthJan', 'calendar.monthFeb', 'calendar.monthMar', 'calendar.monthApr', 'calendar.monthMay', 'calendar.monthJun', 'calendar.monthJul', 'calendar.monthAug', 'calendar.monthSep', 'calendar.monthOct', 'calendar.monthNov', 'calendar.monthDec']

interface DayCell {
  day: number
  currentMonth: boolean
  isToday: boolean
  date: Date
}

/** 获取某月日历网格 (6 行 × 7 列) */
function getMonthGrid(year: number, month: number): DayCell[][] {
  const firstDay = new Date(year, month, 1)
  const startWeekday = firstDay.getDay()
  const daysInMonth = new Date(year, month + 1, 0).getDate()
  const daysInPrevMonth = new Date(year, month, 0).getDate()
  const today = new Date()

  const cells: DayCell[] = []
  // 上月填充
  for (let i = startWeekday - 1; i >= 0; i--) {
    const d = daysInPrevMonth - i
    cells.push({ day: d, currentMonth: false, isToday: false, date: new Date(year, month - 1, d) })
  }
  // 当月
  for (let d = 1; d <= daysInMonth; d++) {
    const date = new Date(year, month, d)
    cells.push({
      day: d,
      currentMonth: true,
      isToday: date.toDateString() === today.toDateString(),
      date,
    })
  }
  // 下月填充至 42 格
  let nextDay = 1
  while (cells.length < 42) {
    cells.push({ day: nextDay, currentMonth: false, isToday: false, date: new Date(year, month + 1, nextDay) })
    nextDay++
  }

  // 分成 6 行
  const rows: DayCell[][] = []
  for (let i = 0; i < 6; i++) {
    rows.push(cells.slice(i * 7, (i + 1) * 7))
  }
  return rows
}

function formatDateChinese(d: Date): string {
  return t('calendar.todayDate', { y: String(d.getFullYear()), m: String(d.getMonth() + 1), d: String(d.getDate()), w: t(WEEKDAYS[d.getDay()]) })
}

// ============================================================
// 日程（localStorage 持久化）
// ============================================================

const EVENTS_KEY = 'scloud-cal-events'

type CalEvents = Record<string, string[]>

function loadCalEvents(): CalEvents {
  try {
    return JSON.parse(localStorage.getItem(EVENTS_KEY) || '{}') as CalEvents
  } catch {
    return {}
  }
}

function saveCalEvents(events: CalEvents): void {
  try {
    localStorage.setItem(EVENTS_KEY, JSON.stringify(events))
  } catch {
    /* 存储不可用时忽略 */
  }
}

/** 清空全部日程（登出时调用，避免共用浏览器下日程泄露给下一个登录用户） */
export function clearCalendarEvents(): void {
  try {
    localStorage.removeItem(EVENTS_KEY)
  } catch {
    /* 存储不可用时忽略 */
  }
}

function dateKeyOf(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string)
}

/** 根据按钮位置和状态栏方向计算面板定位与动画方向 */
function calcPanelPos(r: DOMRect, panelW: number, panelH: number): {
  left: number; top: number; origin: string
} {
  const pos = ui.topbarPos
  const gap = 8
  const edgeM = 8
  const topbarH = 56

  // 四个方向的不可用边距：状态栏方向 = topbarH，其余 = edgeM
  // 沉浸模式与边框模式一致：屏幕边框作为不可用边距（不远离不覆盖）
  const frameT = pos === 'top' ? topbarH : edgeM
  const frameB = pos === 'bottom' ? topbarH : edgeM
  const frameL = pos === 'left' ? topbarH : edgeM
  const frameR = pos === 'right' ? topbarH : edgeM

  if (pos === 'top') {
    const below = window.innerHeight - r.bottom >= panelH + gap
    if (below) {
      const left = Math.max(frameL, Math.min(r.left, window.innerWidth - panelW - frameR))
      const top = r.bottom + gap
      return { left, top, origin: 'top center' }
    }
    const left = Math.max(frameL, Math.min(r.left, window.innerWidth - panelW - frameR))
    const top = Math.max(frameT, r.top - panelH - gap)
    return { left, top, origin: 'bottom center' }
  }

  if (pos === 'bottom') {
    const above = r.top >= panelH + gap
    if (above) {
      const left = Math.max(frameL, Math.min(r.left, window.innerWidth - panelW - frameR))
      const top = Math.max(frameT, r.top - panelH - gap)
      return { left, top, origin: 'bottom center' }
    }
    const left = Math.max(frameL, Math.min(r.left, window.innerWidth - panelW - frameR))
    const top = r.bottom + gap
    return { left, top, origin: 'top center' }
  }

  if (pos === 'left') {
    const rightSpace = window.innerWidth - r.right
    const toRight = rightSpace >= panelW + gap
    if (toRight) {
      const left = r.right + gap
      const top = Math.max(frameT, Math.min(r.top, window.innerHeight - panelH - frameB))
      return { left, top, origin: 'left center' }
    }
    const left = Math.max(frameL, r.left - panelW - gap)
    const top = Math.max(frameT, Math.min(r.top, window.innerHeight - panelH - frameB))
    return { left, top, origin: 'right center' }
  }

  // pos === 'right'
  const leftSpace = r.left
  const toLeft = leftSpace >= panelW + gap
  if (toLeft) {
    const left = r.left - panelW - gap
    const top = Math.max(frameT, Math.min(r.top, window.innerHeight - panelH - frameB))
    return { left, top, origin: 'right center' }
  }
  const left = r.right + gap
  const top = Math.max(frameT, Math.min(r.top, window.innerHeight - panelH - frameB))
  return { left, top, origin: 'left center' }
}

/** 计算起始圆点 fixed 坐标，覆盖按钮中心 */
function calcDotPos(r: DOMRect): { left: number; top: number } {
  return { left: r.left, top: r.top }
}

// ============================================================
// 日历面板内容 — 可独立复用（天气面板 tab / 独立浮动面板）
// ============================================================

/** 创建日历面板内容（迷你日历徽章今日卡 + 月历卡片） */
export function createCalendarPanel(): HTMLElement {
  const content = document.createElement('div')
  content.className = 'scloud-cal-panel'

  const today = new Date()
  let viewYear = today.getFullYear()
  let viewMonth = today.getMonth()
  let selectedKey = today.toDateString()
  const events = loadCalEvents()

  // ===== 今日卡片：迷你日历徽章（星期头 + 大日期） + 日期详情 =====
  const todayCard = document.createElement('div')
  todayCard.className = 'scloud-cal-card scloud-cal-today'

  const badge = document.createElement('div')
  badge.className = 'scloud-cal-badge'
  badge.innerHTML =
    '<div class="scloud-cal-badge-head">' + t(WEEKDAYS[today.getDay()]) + '</div>' +
    '<div class="scloud-cal-badge-day">' + today.getDate() + '</div>'
  todayCard.appendChild(badge)

  const meta = document.createElement('div')
  meta.className = 'scloud-cal-todaymeta'
  meta.innerHTML =
    '<span class="scloud-cal-todaytag">' + t('calendar.today') + '</span>' +
    '<span class="scloud-cal-todayline">' + formatDateChinese(today) + '</span>' +
    '<span class="scloud-cal-todayline sub">' + t('calendar.lunarDate', { m: String(today.getMonth() + 1), d: String(today.getDate()) }) + '</span>'
  todayCard.appendChild(meta)
  content.appendChild(todayCard)

  // ===== 月历卡片 =====
  const monthCard = document.createElement('div')
  monthCard.className = 'scloud-cal-card'

  const nav = document.createElement('div')
  nav.className = 'scloud-cal-nav'

  const monthLabel = document.createElement('span')
  monthLabel.className = 'scloud-cal-monthlabel'

  const prevBtn = document.createElement('button')
  prevBtn.type = 'button'
  prevBtn.className = 'scloud-cal-navbtn'
  prevBtn.setAttribute('aria-label', t('calendar.prevMonth'))
  prevBtn.innerHTML = '<i class="scloud-icon ' + iconClass('chevron_left') + '"></i>'

  const nextBtn = document.createElement('button')
  nextBtn.type = 'button'
  nextBtn.className = 'scloud-cal-navbtn'
  nextBtn.setAttribute('aria-label', t('calendar.nextMonth'))
  nextBtn.innerHTML = '<i class="scloud-icon ' + iconClass('chevron_right') + '"></i>'

  const todayBtn = document.createElement('button')
  todayBtn.type = 'button'
  todayBtn.className = 'scloud-cal-todaybtn'
  todayBtn.textContent = t('calendar.today')

  nav.appendChild(monthLabel)
  nav.appendChild(prevBtn)
  nav.appendChild(nextBtn)
  nav.appendChild(todayBtn)
  monthCard.appendChild(nav)

  const grid = document.createElement('div')
  grid.className = 'scloud-cal-grid'
  monthCard.appendChild(grid)

  // ===== 日程区（选中日期的日程列表 + 添加输入框） =====
  const eventsBox = document.createElement('div')
  eventsBox.className = 'scloud-cal-events'
  eventsBox.addEventListener('click', (e) => e.stopPropagation())
  monthCard.appendChild(eventsBox)

  function renderEvents() {
    const d = new Date(selectedKey)
    const key = dateKeyOf(d)
    const list = events[key] || []
    eventsBox.innerHTML =
      '<div class="scloud-cal-events-head">' +
      '<span>' + (d.getMonth() + 1) + '/' + d.getDate() + '</span>' +
      '<span>' + (list.length ? t('calendar.eventCount', { n: list.length }) : t('calendar.noEvents')) + '</span>' +
      '</div>' +
      '<div class="scloud-cal-addrow">' +
      '<input class="scloud-cal-input" type="text" placeholder="' + t('calendar.addEventPlaceholder') + '">' +
      '<button class="scloud-cal-addbtn" type="button" aria-label="' + t('calendar.addEventPlaceholder') + '">+</button>' +
      '</div>' +
      (list.length ? `<ul class="scloud-cal-list">${list.map((text, i) => `
        <li class="scloud-cal-item">
          <span class="scloud-cal-itemtext">${escapeHtml(text)}</span>
          <button class="scloud-cal-itemdel" type="button" data-i="${i}" aria-label="${t('calendar.deleteEvent')}"><i class="scloud-icon ${iconClass('close')}"></i></button>
        </li>`).join('')}</ul>` : '')

    const input = eventsBox.querySelector('.scloud-cal-input') as HTMLInputElement
    const addBtn = eventsBox.querySelector('.scloud-cal-addbtn') as HTMLButtonElement
    const add = () => {
      const text = input.value.trim()
      if (!text) return
      ;(events[key] ||= []).push(text)
      saveCalEvents(events)
      renderEvents()
      renderGrid()
    }
    addBtn.addEventListener('click', () => add())
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.stopPropagation()
        add()
      }
    })

    eventsBox.querySelectorAll('.scloud-cal-itemdel').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation()
        const i = Number((btn as HTMLElement).dataset.i)
        events[key]?.splice(i, 1)
        if (events[key]?.length === 0) delete events[key]
        saveCalEvents(events)
        renderEvents()
        renderGrid()
      })
    })

    input.focus()
  }

  function renderGrid() {
    monthLabel.innerHTML = '<b>' + t(MONTHS[viewMonth]) + '</b>' + '<i>' + viewYear + '</i>'
    grid.innerHTML = ''

    // 星期表头
    WEEKDAYS.forEach((wd) => {
      const w = document.createElement('span')
      w.className = 'scloud-cal-week'
      w.textContent = t(wd)
      grid.appendChild(w)
    })

    // 日期网格
    const rows = getMonthGrid(viewYear, viewMonth)
    for (const row of rows) {
      for (const cell of row) {
        const el = document.createElement('div')
        el.className = 'scloud-cal-cell'
        const key = cell.date.toDateString()
        el.textContent = String(cell.day)
        if (!cell.currentMonth) el.classList.add('other')
        if (cell.isToday) el.classList.add('today')
        if (key === selectedKey) el.classList.add('selected')
        if (events[dateKeyOf(cell.date)]?.length) el.classList.add('has-event')
        el.addEventListener('click', (e) => {
          e.stopPropagation()
          selectedKey = key
          renderGrid()
          renderEvents()
        })
        grid.appendChild(el)
      }
    }
  }

  prevBtn.addEventListener('click', (e) => {
    e.stopPropagation()
    viewMonth--
    if (viewMonth < 0) { viewMonth = 11; viewYear-- }
    renderGrid()
  })

  nextBtn.addEventListener('click', (e) => {
    e.stopPropagation()
    viewMonth++
    if (viewMonth > 11) { viewMonth = 0; viewYear++ }
    renderGrid()
  })

  todayBtn.addEventListener('click', (e) => {
    e.stopPropagation()
    viewYear = today.getFullYear()
    viewMonth = today.getMonth()
    selectedKey = today.toDateString()
    renderGrid()
  })

  renderGrid()
  renderEvents()
  content.appendChild(monthCard)
  return content
}

// ============================================================
// 组件 — 状态栏圆球 + 独立浮动面板
// ============================================================

export function createCalendarWidget(): HTMLElement {
  // root：收缩态 40px 圆球（留在状态栏内）
  const root = document.createElement('div')
  root.className = 'scloud-calendar-widget'
  root.setAttribute('role', 'button')
  root.setAttribute('aria-label', t('calendar.title'))
  root.tabIndex = 0

  let panelOpen = false

  // ---- 收缩态图标层（圆球里的日历图标） ----
  const fabLayer = document.createElement('div')
  fabLayer.className = 'scloud-calendar-fab-layer'
  const ballIcon = createIcon('calendar_today')
  ballIcon.classList.add('fab-icon')
  fabLayer.appendChild(ballIcon)
  root.appendChild(fabLayer)

  // ---- 独立浮动面板（挂载到 body，脱离胶囊 transform/overflow 限制） ----
  const panel = document.createElement('div')
  panel.className = 'scloud-calendar-panel'
  // 面板内容层（展开时淡入）
  const panelLayer = document.createElement('div')
  panelLayer.className = 'scloud-calendar-panel-layer'
  panel.appendChild(panelLayer)

  /** 缓存按钮位置，收起时用作动画终点 */
  let lastBtnRect: DOMRect | null = null

  // ---- 渲染面板内容 ----
  function renderPanel(): void {
    panelLayer.innerHTML = ''

    // ===== 头部 =====
    const head = document.createElement('div')
    head.className = 'scloud-calendar-head'
    const headTitle = document.createElement('span')
    headTitle.style.fontWeight = '600'
    headTitle.textContent = t('calendar.title')
    head.appendChild(headTitle)
    const closeBtn = createIconButton('close', t('calendar.collapse'))
    closeBtn.addEventListener('click', (e) => { e.stopPropagation(); closePanel() })
    head.appendChild(closeBtn)
    panelLayer.appendChild(head)

    // ===== 日历内容（复用 createCalendarPanel） =====
    panelLayer.appendChild(createCalendarPanel())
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
    const ballSize = 40
    const panelW = 380
    const panelH = Math.min(560, window.innerHeight - 96)
    const { left, top, origin } = calcPanelPos(r, panelW, panelH)
    const dot = calcDotPos(r)
    // 起始：40×40 圆点覆盖按钮位置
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
    // 展开过渡结束后吸附四边到设备像素网格
    setTimeout(() => {
      if (panelOpen) snapPanelEdges(panel)
    }, 330)
  }

  function closePanel() {
    panelOpen = false
    root.classList.remove('expanded')
    root.setAttribute('role', 'button')
    // 收缩回 40×40 圆点，并移回到按钮位置
    const r = lastBtnRect ?? root.getBoundingClientRect()
    const dot = calcDotPos(r)
    panel.classList.remove('expanded')
    panel.style.width = '40px'
    panel.style.height = '40px'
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

  // 点击按钮 → 切换展开/收起
  root.addEventListener('click', () => {
    if (panelOpen) closePanel()
    else openPanel()
  })

  // 键盘可访问：Enter / Space 激活
  root.addEventListener('keydown', (e: KeyboardEvent) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      e.stopPropagation()
      if (panelOpen) closePanel()
      else openPanel()
    }
  })

  // 点击外部关闭
  document.addEventListener('click', (e) => {
    if (!panelOpen) return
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

  return root
}
