/**
 * 日期选择器 —— 只读日期字段 + 日历浮层。
 *
 * 为什么不用 <input type="date">：原生日期控件的外观由浏览器决定，与 MD3 的
 * 外形语言完全无关（Chrome 会在描边框里塞一个系统风格的日期段与下拉箭头），
 * 无法随主题走。这里改为"只读文本框 + 自绘日历"：文本框保持 md-outlined-text-field
 * 的外形，日历是自己画的网格，两者都吃同一套主题变量。
 *
 * 浮层复用 ContextMenu（custom 注入内容 + containerRole('dialog')）：
 * 定位与视口夹取、点击外部关闭、ESC、出入场动画、全局互斥都已具备，
 * 再写一份只会多一处会漂移的实现。
 *
 * 值格式固定为 YYYY-MM-DD（与后端筛选参数、<input type="date"> 一致），
 * 字段里显示的是本地化后的日期。
 */
import '@/components/md'
import { createIcon, scheduleFieldLabelChip } from '@/components/md'
import { ContextMenu } from '@/components/file/context-menu'
import { t, i18n } from '@/stores/i18n-store'

/** 星期与月份名沿用桌面日历部件的同一套文案键，避免两处月份名各译各的 */
const WEEKDAY_KEYS = [
  'calendar.weekSun', 'calendar.weekMon', 'calendar.weekTue', 'calendar.weekWed',
  'calendar.weekThu', 'calendar.weekFri', 'calendar.weekSat',
]
const MONTH_KEYS = [
  'calendar.monthJan', 'calendar.monthFeb', 'calendar.monthMar', 'calendar.monthApr',
  'calendar.monthMay', 'calendar.monthJun', 'calendar.monthJul', 'calendar.monthAug',
  'calendar.monthSep', 'calendar.monthOct', 'calendar.monthNov', 'calendar.monthDec',
]

/** 浮层高度估算值：仅用于决定向下还是向上弹，真实高度由定位逻辑夹取兜底 */
const PANEL_H_ESTIMATE = 328

/** Date → YYYY-MM-DD（取本地日期，不做时区换算） */
function toISO(d: Date): string {
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${d.getFullYear()}-${m}-${day}`
}

/**
 * YYYY-MM-DD → Date（本地零点）。
 *
 * 不能写 `new Date('2026-09-19')`：该写法按 **UTC** 解析，在东八区会得到
 * 09-19 08:00，而在西半球（如 UTC-5）会变成 09-18 —— 日历上高亮的日子
 * 会比用户选的那天早一天，且只在部分时区出现。
 */
function fromISO(iso: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso)
  if (!m) return null
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
  return Number.isNaN(d.getTime()) ? null : d
}

/** 字段里显示的日期（跟随界面语言，如 2026年9月19日 / Sep 19, 2026） */
function formatDisplay(iso: string): string {
  const d = fromISO(iso)
  if (!d) return ''
  return new Intl.DateTimeFormat(i18n.locale, { dateStyle: 'medium' }).format(d)
}

interface DayCell {
  day: number
  currentMonth: boolean
  iso: string
}

/** 某月的 42 格（6×7）网格，含前后月补齐 */
function monthGrid(year: number, month: number): DayCell[] {
  const firstWeekday = new Date(year, month, 1).getDay()
  const daysInMonth = new Date(year, month + 1, 0).getDate()
  const daysInPrev = new Date(year, month, 0).getDate()

  const cells: DayCell[] = []
  for (let i = firstWeekday - 1; i >= 0; i--) {
    const day = daysInPrev - i
    cells.push({ day, currentMonth: false, iso: toISO(new Date(year, month - 1, day)) })
  }
  for (let day = 1; day <= daysInMonth; day++) {
    cells.push({ day, currentMonth: true, iso: toISO(new Date(year, month, day)) })
  }
  let next = 1
  while (cells.length < 42) {
    cells.push({ day: next, currentMonth: false, iso: toISO(new Date(year, month + 1, next)) })
    next++
  }
  return cells
}

export interface DateFieldOptions {
  label?: string
  /** 初始值 YYYY-MM-DD */
  value?: string
  placeholder?: string
  /** 选择日期或清空时触发 */
  onChange?: (value: string) => void
}

export interface DateField {
  /** 可直接放进 adminToolbar / adminField 的元素 */
  el: HTMLElement
  /** 当前值 YYYY-MM-DD，空串表示未选择 */
  getValue(): string
  /** 设置值（不触发 onChange） */
  setValue(value: string): void
}

/**
 * 创建日期字段。
 *
 * 字段是**只读**的：需求是"选择日期"而不是"输入日期"，开放手输就要额外处理
 * 格式容错、非法日期与半成品输入（如 "2026-9"），收益不抵复杂度。
 */
export function createDateField(opts: DateFieldOptions): DateField {
  // md-outlined-text-field（只读），原生浮动标签 + 缺口；日历图标叠加在右侧。
  const field = document.createElement('md-outlined-text-field') as unknown as HTMLElement & { value: string }
  field.setAttribute('readOnly', '')
  if (opts.label) field.setAttribute('label', opts.label)
  field.classList.add('w-full')
  scheduleFieldLabelChip(field)

  const wrap = document.createElement('div')
  wrap.style.position = 'relative'
  wrap.style.display = 'inline-flex'
  wrap.setAttribute('aria-haspopup', 'dialog')
  wrap.appendChild(field)

  const trailing = createIcon('calendar_today')
  trailing.classList.add('datepick-icon')
  trailing.setAttribute('aria-hidden', 'true')
  wrap.appendChild(trailing)

  let value = opts.value ?? ''
  let menu: ContextMenu | null = null
  /** 浮层开着时点字段：先让"点击外部"关掉它，不再立刻重开（否则点不掉） */
  let suppressReopen = false

  const paint = (): void => {
    field.value = value ? formatDisplay(value) : ''
    field.title = value
  }

  const commit = (next: string): void => {
    value = next
    paint()
    opts.onChange?.(next)
  }

  /** 日历面板（每次打开重建：视图月份要根据当前值决定） */
  const renderCalendar = (): HTMLElement => {
    const root = document.createElement('div')
    root.className = 'datepick'
    // 面板内的点击不应冒泡到外面（浮层的"点击外部关闭"监听在 document 上）
    root.addEventListener('click', (e) => e.stopPropagation())

    const base = fromISO(value) ?? new Date()
    let viewYear = base.getFullYear()
    let viewMonth = base.getMonth()
    const todayISO = toISO(new Date())

    const head = document.createElement('div')
    head.className = 'datepick-head'

    const label = document.createElement('span')
    label.className = 'datepick-label'

    const navBtn = (icon: string, ariaLabel: string, onClick: () => void): HTMLButtonElement => {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'datepick-nav'
      btn.setAttribute('aria-label', ariaLabel)
      btn.appendChild(createIcon(icon))
      btn.addEventListener('click', onClick)
      return btn
    }

    head.appendChild(label)
    head.appendChild(navBtn('chevron_left', t('calendar.prevMonth'), () => {
      viewMonth--
      if (viewMonth < 0) { viewMonth = 11; viewYear-- }
      paintGrid()
    }))
    head.appendChild(navBtn('chevron_right', t('calendar.nextMonth'), () => {
      viewMonth++
      if (viewMonth > 11) { viewMonth = 0; viewYear++ }
      paintGrid()
    }))
    root.appendChild(head)

    const grid = document.createElement('div')
    grid.className = 'datepick-grid'
    root.appendChild(grid)

    const foot = document.createElement('div')
    foot.className = 'datepick-foot'

    const todayBtn = document.createElement('button')
    todayBtn.type = 'button'
    todayBtn.className = 'datepick-action'
    todayBtn.textContent = t('calendar.today')
    todayBtn.addEventListener('click', () => {
      const iso = toISO(new Date())
      commit(iso)
      menu?.close('click-item')
    })

    const clearBtn = document.createElement('button')
    clearBtn.type = 'button'
    clearBtn.className = 'datepick-action'
    clearBtn.textContent = t('datepick.clear')
    clearBtn.disabled = value === ''
    clearBtn.addEventListener('click', () => {
      commit('')
      menu?.close('click-item')
    })

    foot.appendChild(todayBtn)
    foot.appendChild(clearBtn)
    root.appendChild(foot)

    function paintGrid(): void {
      label.textContent = `${t(MONTH_KEYS[viewMonth])} ${viewYear}`
      grid.innerHTML = ''

      for (const key of WEEKDAY_KEYS) {
        const w = document.createElement('span')
        w.className = 'datepick-week'
        w.textContent = t(key)
        grid.appendChild(w)
      }

      for (const cell of monthGrid(viewYear, viewMonth)) {
        const btn = document.createElement('button')
        btn.type = 'button'
        btn.className = 'datepick-day'
        btn.textContent = String(cell.day)
        if (!cell.currentMonth) btn.classList.add('is-outside')
        if (cell.iso === todayISO) btn.classList.add('is-today')
        if (cell.iso === value) {
          btn.classList.add('is-selected')
          btn.setAttribute('aria-current', 'date')
        }
        btn.setAttribute('aria-label', t('datepick.dayAria', { date: formatDisplay(cell.iso) }))
        btn.addEventListener('click', () => {
          commit(cell.iso)
          menu?.close('click-item')
        })
        grid.appendChild(btn)
      }
    }

    paintGrid()
    return root
  }

  const open = (): void => {
    if (menu) return
    const rect = field.getBoundingClientRect()
    const below = window.innerHeight - rect.bottom >= PANEL_H_ESTIMATE + 8
    const y = below ? rect.bottom + 4 : rect.top - PANEL_H_ESTIMATE - 4

    const m = new ContextMenu()
    m.custom(renderCalendar())
    m.containerRole('dialog')
    m.onClose(() => { menu = null })
    // 无 parentEl → 先关闭其它浮层（全局互斥）；越界由 adjustPosition 夹取
    m.showAt(rect.left, y)
    menu = m
  }

  field.addEventListener('pointerdown', () => {
    if (menu) suppressReopen = true
  })
  field.addEventListener('click', () => {
    if (suppressReopen) {
      suppressReopen = false
      return
    }
    open()
  })
  field.addEventListener('keydown', (e: KeyboardEvent) => {
    // 只读字段无法用输入表达"打开"，键盘用户必须有等价入口
    if (e.key === 'Enter' || e.key === ' ' || e.key === 'ArrowDown') {
      e.preventDefault()
      open()
    }
  })

  paint()

  return {
    el: wrap,
    getValue: () => value,
    setValue: (next: string) => {
      value = next
      paint()
    },
  }
}
