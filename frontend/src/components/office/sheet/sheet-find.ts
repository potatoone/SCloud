/**
 * sxl 查找替换（Ctrl+F）—— 与 swd 的 doc-find 对齐的表格版。
 *
 * 设计要点：
 * - **稀疏遍历**：只扫 `sheet.cells` 里真实存在的格（不扫 5000×256 的空表），
 *   一次查询一次线性扫描，避免大表卡顿。
 * - 匹配对象是**显示值**（公式格取公式原文），与 WPS 默认口径一致；
 * - 替换时公式格改公式文本、常量格改值，替换后失效求值缓存并重绘；
 * - 跳转即选中该格并滚动到可视区（冻结带下的格也不会"看着可见其实被挡住"）。
 */
import { cellKey, displayValue } from '@/lib/office/sheet-model'
import { createCompactIconBtn } from '@/components/md'
import { t } from '@/stores/i18n-store'
import type { SheetEditorCtx } from './sheet-editor-ctx'

/** 命中项 */
interface Hit {
  r: number
  c: number
}

export interface SheetFindHandle {
  /** 查找条元素（打开时插入 host 顶部） */
  el: HTMLElement
  open(): void
  close(): void
  isOpen(): boolean
  /** 命中数与当前序号（状态提示 / 测试用） */
  stats(): { count: number; index: number }
  dispose(): void
}

/** 把显示文本解析回数字（支持千分位 / 货币 / 百分号）；不可解析返回 null */
function parseDisplayNumber(text: string): number | null {
  const s = text.replace(/[¥$,]/g, '').trim()
  if (/%$/.test(s)) {
    const n = Number(s.slice(0, -1))
    return Number.isFinite(n) ? n / 100 : null
  }
  if (s === '') return null
  const n = Number(s)
  return Number.isFinite(n) ? n : null
}

/** 大小写不敏感的首处替换（WPS「替换」= 替换当前格的第一处） */
function replaceFirst(text: string, from: string, to: string): string {
  if (!from) return text
  const at = text.toLowerCase().indexOf(from.toLowerCase())
  if (at < 0) return text
  return text.slice(0, at) + to + text.slice(at + from.length)
}

/** 大小写不敏感的全量替换 */
function replaceEvery(text: string, from: string, to: string): string {
  if (!from) return text
  const lower = text.toLowerCase()
  const needle = from.toLowerCase()
  let out = ''
  let i = 0
  for (;;) {
    const at = lower.indexOf(needle, i)
    if (at < 0) {
      out += text.slice(i)
      break
    }
    out += text.slice(i, at) + to
    i = at + from.length
  }
  return out
}

export function installSheetFind(
  ctx: SheetEditorCtx,
  host: HTMLElement,
  /** 插入参考点（通常是滚动视口：查找条落在公式栏与网格之间） */
  before?: HTMLElement | null,
): SheetFindHandle {
  let hits: Hit[] = []
  let index = -1
  let visible = false

  const el = document.createElement('div')
  el.className = 'scloud-swd-findbar'
  el.style.display = 'none'

  const findInput = document.createElement('input')
  findInput.className = 'scloud-swd-find-input'
  findInput.placeholder = t('office.findPlaceholder')
  const countLabel = document.createElement('span')
  countLabel.className = 'scloud-swd-find-count'

  const mkBtn = (icon: string, label: string, run: () => void, text?: string): HTMLElement => {
    const b = text ? document.createElement('button') : createCompactIconBtn(icon, label, 24, 12)
    if (text) {
      b.className = 'scloud-swd-find-btn'
      b.textContent = text
      b.title = label
    }
    b.addEventListener('click', run)
    return b
  }

  /**
   * 单元格参与匹配的文本（**显示值**口径）。
   * 公式格用公式原文（可搜可换公式）；值格用「求值 + numFmt 格式化」后的显示文本
   * —— 此前直接 String(cell.v)，导致搜 "50%"（存 0.5）或搜日期文本（存序列号）
   * 一律命中不了，与用户所见不一致。
   */
  const cellText = (r: number, c: number): string => {
    const cell = ctx.sheet().cells[cellKey(r, c)]
    if (!cell) return ''
    if (cell.f) return `=${cell.f}`
    const v = ctx.evaluator.value(r, c)
    return v === null || v === undefined ? '' : displayValue(v, cell.s)
  }

  /** 收集命中（按行→列排序，保证上/下一个沿阅读顺序走） */
  const collect = (query: string): Hit[] => {
    if (!query) return []
    const needle = query.toLowerCase()
    const out: Hit[] = []
    for (const key of Object.keys(ctx.sheet().cells)) {
      const [r, c] = key.split(':').map(Number) as [number, number]
      if (!cellText(r, c).toLowerCase().includes(needle)) continue
      out.push({ r, c })
    }
    out.sort((a, b) => a.r - b.r || a.c - b.c)
    return out
  }

  const updateCount = (): void => {
    countLabel.textContent = !findInput.value
      ? ''
      : hits.length
        ? `${index + 1} / ${hits.length}`
        : t('office.findNone')
  }

  /** 滚动到目标格（让开行列表头与冻结带） */
  const ensureVisible = (r: number, c: number): void => {
    const rect = ctx.grid.cellRect(r, c)
    const sl = ctx.scrollEl.scrollLeft / ctx.zoom
    const st = ctx.scrollEl.scrollTop / ctx.zoom
    const vw = ctx.scrollEl.clientWidth / ctx.zoom
    const vh = ctx.scrollEl.clientHeight / ctx.zoom
    const left = 42 + ctx.grid.frozenWidth
    const top = 22 + ctx.grid.frozenHeight
    if (rect.x < sl + left) ctx.scrollEl.scrollLeft = Math.max(0, ctx.toCss(rect.x - left))
    else if (rect.x + rect.w > sl + vw) ctx.scrollEl.scrollLeft = ctx.toCss(rect.x + rect.w - vw)
    if (rect.y < st + top) ctx.scrollEl.scrollTop = Math.max(0, ctx.toCss(rect.y - top))
    else if (rect.y + rect.h > st + vh) ctx.scrollEl.scrollTop = ctx.toCss(rect.y + rect.h - vh)
  }

  const gotoMatch = (i: number): void => {
    if (hits.length === 0) return
    index = ((i % hits.length) + hits.length) % hits.length
    const m = hits[index]!
    ctx.sel = { r1: m.r, c1: m.c, r2: m.r, c2: m.c }
    ctx.anchor = { r: m.r, c: m.c }
    ctx.activeCell = { r: m.r, c: m.c }
    ensureVisible(m.r, m.c)
    ctx.repaint()
    updateCount()
  }

  /** 重新扫描：keepIndex=true 时尽量停在原来的格上（改查询串的观感更稳） */
  const runFind = (keepIndex: boolean): void => {
    const before = hits[index]
    hits = collect(findInput.value)
    if (hits.length === 0) {
      index = -1
      updateCount()
      return
    }
    if (keepIndex && before) {
      const same = hits.findIndex((h) => h.r === before.r && h.c === before.c)
      gotoMatch(same >= 0 ? same : 0)
      return
    }
    gotoMatch(0)
  }

  /** 写回一格：公式格改公式原文；值格优先把替换结果解析回数字（% / 千分位 / 货币），否则按文本 */
  const writeCell = (hit: Hit, next: string): void => {
    const sheet = ctx.sheet()
    const key = cellKey(hit.r, hit.c)
    const cell = sheet.cells[key]
    if (!cell) return
    if (cell.f) {
      ctx.applyRawToCell(sheet, key, `=${next.replace(/^=/, '')}`)
      return
    }
    const num = parseDisplayNumber(next)
    ctx.applyRawToCell(sheet, key, num !== null ? String(num) : next)
  }

  const afterEdit = (): void => {
    ctx.evaluator.invalidate()
    ctx.markModified()
    runFind(true)
    ctx.repaint()
    ctx.refreshPanels()
    ctx.refreshStats()
  }

  const replaceOne = (): void => {
    if (!ctx.guardWritable()) return
    const from = findInput.value
    const to = replaceInput.value
    if (!from || index < 0 || hits.length === 0) return
    ctx.pushUndo()
    const hit = hits[index]!
    const cell = ctx.sheet().cells[cellKey(hit.r, hit.c)]
    if (!cell) return
    writeCell(hit, replaceFirst(cellText(hit.r, hit.c), from, to))
    afterEdit()
  }

  const replaceAll = (): void => {
    if (!ctx.guardWritable()) return
    const from = findInput.value
    const to = replaceInput.value
    if (!from || hits.length === 0) return
    ctx.pushUndo()
    for (const hit of hits) {
      const cell = ctx.sheet().cells[cellKey(hit.r, hit.c)]
      if (!cell) continue
      writeCell(hit, replaceEvery(cellText(hit.r, hit.c), from, to))
    }
    afterEdit()
  }

  const replaceInput = document.createElement('input')
  replaceInput.className = 'scloud-swd-find-input'
  replaceInput.placeholder = t('office.replacePlaceholder')

  el.appendChild(findInput)
  el.appendChild(countLabel)
  el.appendChild(mkBtn('ri-arrow-up-s-line', t('office.findPrev'), () => gotoMatch(index - 1)))
  el.appendChild(mkBtn('ri-arrow-down-s-line', t('office.findNext'), () => gotoMatch(index + 1)))
  el.appendChild(replaceInput)
  el.appendChild(mkBtn('', t('office.replace'), replaceOne, t('office.replace')))
  el.appendChild(mkBtn('', t('office.replaceAll'), replaceAll, t('office.replaceAll')))
  el.appendChild(mkBtn('ri-close-line', t('common.close'), () => close()))

  findInput.addEventListener('input', () => runFind(true))
  findInput.addEventListener('keydown', (e) => {
    // 输入法合成中的 Enter 属于 IME，不当作"下一个"
    if (e.isComposing || (e as KeyboardEvent & { keyCode?: number }).keyCode === 229) return
    if (e.key === 'Enter') {
      e.preventDefault()
      gotoMatch(index + (e.shiftKey ? -1 : 1))
    } else if (e.key === 'Escape') {
      e.preventDefault()
      close()
    }
    e.stopPropagation()
  })
  replaceInput.addEventListener('keydown', (e) => {
    if (e.isComposing) return
    if (e.key === 'Enter') {
      e.preventDefault()
      replaceOne()
    } else if (e.key === 'Escape') {
      e.preventDefault()
      close()
    }
    e.stopPropagation()
  })

  function open(): void {
    if (!visible) {
      visible = true
      el.style.display = ''
      if (before?.parentElement === host) host.insertBefore(el, before)
      else if (host.firstChild) host.insertBefore(el, host.firstChild)
      else host.appendChild(el)
    }
    findInput.focus()
    findInput.select()
    runFind(false)
  }

  function close(): void {
    if (!visible) return
    visible = false
    el.style.display = 'none'
    hits = []
    index = -1
    updateCount()
    ctx.repaint()
  }

  return {
    el,
    open,
    close,
    isOpen: () => visible,
    stats: () => ({ count: hits.length, index }),
    dispose(): void {
      el.remove()
    },
  }
}
