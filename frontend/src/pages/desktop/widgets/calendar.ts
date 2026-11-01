/**
 * 日历小组件 — MD3 风格月历网格。
 *
 * - 顶部月份导航（上/下月 + 回到今天）
 * - 6×7 网格，今日用主色实心圆高亮
 * - 每分钟检查一次跨天，自动刷新今日高亮
 */
import { createIcon } from '@/components/md'
import type { WidgetContext, WidgetInstance } from '@/types/widget'
import { t } from '@/stores/i18n-store'

const WEEK_KEYS = [
  'calendar.weekSun', 'calendar.weekMon', 'calendar.weekTue', 'calendar.weekWed',
  'calendar.weekThu', 'calendar.weekFri', 'calendar.weekSat',
]
const MONTH_KEYS = [
  'calendar.monthJan', 'calendar.monthFeb', 'calendar.monthMar', 'calendar.monthApr',
  'calendar.monthMay', 'calendar.monthJun', 'calendar.monthJul', 'calendar.monthAug',
  'calendar.monthSep', 'calendar.monthOct', 'calendar.monthNov', 'calendar.monthDec',
]

interface DayCell {
  day: number
  currentMonth: boolean
  isToday: boolean
}

/** 生成 6 行 × 7 列的月历网格（周日起始） */
function buildGrid(year: number, month: number): DayCell[] {
  const today = new Date()
  const startWeekday = new Date(year, month, 1).getDay()
  const daysInMonth = new Date(year, month + 1, 0).getDate()
  const daysInPrevMonth = new Date(year, month, 0).getDate()
  const cells: DayCell[] = []

  for (let i = startWeekday - 1; i >= 0; i--) {
    cells.push({ day: daysInPrevMonth - i, currentMonth: false, isToday: false })
  }
  for (let d = 1; d <= daysInMonth; d++) {
    const date = new Date(year, month, d)
    cells.push({
      day: d,
      currentMonth: true,
      isToday: date.toDateString() === today.toDateString(),
    })
  }
  let next = 1
  while (cells.length < 42) {
    cells.push({ day: next++, currentMonth: false, isToday: false })
  }
  return cells
}

export function createCalendarWidget(_ctx: WidgetContext): WidgetInstance {
  const root = document.createElement('div')
  root.className = 'widget-calendar'

  const now = new Date()
  let viewYear = now.getFullYear()
  let viewMonth = now.getMonth()

  // ---- 月份导航 ----
  const nav = document.createElement('div')
  nav.className = 'w-cal-nav'

  const prevBtn = document.createElement('button')
  prevBtn.type = 'button'
  prevBtn.className = 'w-cal-nav-btn'
  prevBtn.title = t('calendar.prevMonth')
  prevBtn.setAttribute('aria-label', t('calendar.prevMonth'))
  prevBtn.appendChild(createIcon('chevron_left'))

  const label = document.createElement('span')
  label.className = 'w-cal-nav-label'

  const nextBtn = document.createElement('button')
  nextBtn.type = 'button'
  nextBtn.className = 'w-cal-nav-btn'
  nextBtn.title = t('calendar.nextMonth')
  nextBtn.setAttribute('aria-label', t('calendar.nextMonth'))
  nextBtn.appendChild(createIcon('chevron_right'))

  nav.append(prevBtn, label, nextBtn)
  root.appendChild(nav)

  // ---- 星期表头 ----
  const weekdays = document.createElement('div')
  weekdays.className = 'w-cal-weekdays'
  for (const key of WEEK_KEYS) {
    const cell = document.createElement('span')
    cell.textContent = t(key)
    weekdays.appendChild(cell)
  }
  root.appendChild(weekdays)

  // ---- 日期网格 ----
  const grid = document.createElement('div')
  grid.className = 'w-cal-grid'
  root.appendChild(grid)

  const renderGrid = (): void => {
    label.textContent = `${viewYear}\u5e74 ${t(MONTH_KEYS[viewMonth])}`
    grid.innerHTML = ''
    for (const cell of buildGrid(viewYear, viewMonth)) {
      const el = document.createElement('div')
      el.className = 'w-cal-cell'
      if (!cell.currentMonth) el.classList.add('other')
      if (cell.isToday) el.classList.add('today')
      el.textContent = String(cell.day)
      grid.appendChild(el)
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

  renderGrid()

  // 跨天/跨月自动刷新（低频轮询，开销可忽略）
  let lastDayKey = `${now.getFullYear()}-${now.getMonth()}-${now.getDate()}`
  const timer = window.setInterval(() => {
    const d = new Date()
    const key = `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`
    if (key === lastDayKey) return
    lastDayKey = key
    renderGrid()
  }, 60_000)

  return {
    root,
    destroy() {
      window.clearInterval(timer)
    },
  }
}
