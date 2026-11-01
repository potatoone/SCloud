/**
 * sxl 自动筛选子系统（逻辑 + 列头漏斗面板）。
 *
 * 隐藏行沿用「尺寸 0」语义（与手工隐藏同口径），差别只在记账：条件对象里同时记
 * hiddenRows（本次筛选隐藏的）与 manualHiddenRows（建筛选时就手工隐藏的）—— 重算 /
 * 清除筛选不会把用户手工隐藏的行露出来。
 *
 * 本模块只依赖共享上下文 SheetEditorCtx，不持有任何 DOM 之外的状态；所有对外能力
 * 在 install 时挂回 ctx，供主函数与右键 / 工具栏菜单调用。
 */
import { colToLetters, computeFilterHiddenRows, displayValue, filterRange, rcToA1, uniqueFilterValues } from '@/lib/office/sheet-model'
import type { FilterValue, SxlFilterCriteria } from '@/lib/office/sheet-model'
import { t } from '@/stores/i18n-store'
import { toast } from '@/components/ui'
import { ContextMenu } from '@/components/file/context-menu'
import type { SheetEditorCtx } from './sheet-editor-ctx'

export function installFilterSheet(ctx: SheetEditorCtx): void {
  const { sheet } = ctx

  /** 筛选取值：与画布同一口径（显示文本 + 原始值） */
  function filterValueAt(r: number, c: number): FilterValue | null {
    const cell = sheet().cells[`${r}:${c}`]
    if (!cell) return null
    const v = ctx.evaluator.value(r, c)
    return { raw: v, text: displayValue(v, cell.s) }
  }

  /** 刷新列头漏斗状态（画布每帧读它） */
  function refreshFilterUiState(): void {
    const f = sheet().autoFilter
    const range = filterRange(f)
    if (!f || !range) {
      ctx.filterUiState = null
      return
    }
    const inRange = new Set<number>()
    for (let c = range.c1; c <= range.c2; c++) inRange.add(c)
    const active = new Set<number>()
    for (const k of Object.keys(f.criteria ?? {})) {
      const c = Number(k)
      if (Number.isInteger(c) && inRange.has(c)) active.add(c)
    }
    ctx.filterUiState = { inRange, active }
  }

  /** 把筛选结果落到行高（只碰"上次因筛选隐藏的行"，手工隐藏的行不动） */
  function applyFilterHiddenRows(next: number[]): void {
    const s = sheet()
    const f = s.autoFilter
    if (!f) return
    const manual = new Set(f.manualHiddenRows ?? [])
    const heights = { ...(s.rowHeights ?? {}) }
    for (const r of f.hiddenRows ?? []) {
      if (manual.has(r)) continue
      if (heights[String(r)] === 0) delete heights[String(r)]
    }
    for (const r of next) {
      if (manual.has(r)) continue
      heights[String(r)] = 0
    }
    s.rowHeights = Object.keys(heights).length ? heights : undefined
    f.hiddenRows = next.length ? [...next] : undefined
  }

  /** 按当前条件重算隐藏行（不写撤销栈 / 不置脏：调用方决定） */
  function recomputeFilter(): void {
    const s = sheet()
    const range = filterRange(s.autoFilter)
    if (!s.autoFilter || !range) {
      refreshFilterUiState()
      return
    }
    applyFilterHiddenRows(computeFilterHiddenRows(range, s.autoFilter.criteria, filterValueAt))
    refreshFilterUiState()
  }

  /**
   * 自动探测筛选区（Excel 的"当前区域"）：从活动单元格顶到连续块的首行当表头，
   * 向右扩到连续有数据的列、向下扩到连续有数据的行。只有表头没有数据 → null。
   */
  function detectFilterRange(): { r1: number; c1: number; r2: number; c2: number } | null {
    const s = sheet()
    const filled = (r: number, c: number): boolean => {
      if (r < 0 || c < 0 || r >= s.rows || c >= s.cols) return false
      const cell = s.cells[`${r}:${c}`]
      if (!cell) return false
      if (cell.f) return true
      return cell.v !== undefined && cell.v !== null && cell.v !== ''
    }
    const a = ctx.activeCell ?? { r: ctx.sel.r1, c: ctx.sel.c1 }
    let r1 = Math.min(a.r, s.rows - 1)
    const c0 = Math.min(a.c, s.cols - 1)
    while (r1 > 0 && !filled(r1, c0)) r1--
    while (r1 > 0 && filled(r1 - 1, c0)) r1--
    let c1 = c0
    let c2 = c0
    while (c2 + 1 < s.cols && filled(r1, c2 + 1)) c2++
    while (c1 > 0 && filled(r1, c1 - 1)) c1--
    let r2 = r1
    const anyInBand = (r: number): boolean => {
      for (let c = c1; c <= c2; c++) if (filled(r, c)) return true
      return false
    }
    while (r2 + 1 < s.rows && anyInBand(r2 + 1)) r2++
    return r2 > r1 ? { r1, c1, r2, c2 } : null
  }

  /** 设定（criteria）或清除（null）某一列的条件 */
  function applyFilterCriteria(col: number, criteria: SxlFilterCriteria | null): void {
    // 筛选会改 autoFilter 与隐藏行（属于内容的一部分）→ 受保护时拒绝
    if (!ctx.guardWritable()) return
    const s = sheet()
    const prev = s.autoFilter
    let range = filterRange(prev)
    if (!range) {
      // 没有筛选区时按"当前区域"自动探测（detect 以 activeCell 为起点）
      const detected = detectFilterRange()
      if (!detected) {
        toast(t('office.filterNoRange'))
        return
      }
      range = detected
    }
    if (col < range.c1 || col > range.c2) {
      toast(t('office.filterOutOfRange'))
      return
    }
    ctx.pushUndo()
    // 首次建筛选：先记下用户自己隐藏的行，之后重算不碰它们
    const manual = new Set(prev?.manualHiddenRows ?? [])
    if (!prev) {
      for (let r = range.r1; r <= range.r2; r++) if (ctx.rowHeightOf(r) === 0) manual.add(r)
    }
    const criteriaMap: Record<string, SxlFilterCriteria> = { ...(prev?.criteria ?? {}) }
    if (criteria) criteriaMap[String(col)] = criteria
    else delete criteriaMap[String(col)]
    s.autoFilter = {
      ref: `${rcToA1(range.r1, range.c1)}:${rcToA1(range.r2, range.c2)}`,
      ...(Object.keys(criteriaMap).length ? { criteria: criteriaMap } : {}),
      // 沿用旧记录：applyFilterHiddenRows 靠它把上一批筛选隐藏的行放出来
      ...(prev?.hiddenRows ? { hiddenRows: [...prev.hiddenRows] } : {}),
      ...(manual.size ? { manualHiddenRows: Array.from(manual).sort((a, b) => a - b) } : {}),
    }
    recomputeFilter()
    ctx.markModified()
    ctx.clampSel()
    ctx.repaint()
    ctx.refreshPanels()
  }

  /** 清除全部条件（保留筛选区，列头漏斗还在） */
  function clearAllCriteria(): void {
    if (!ctx.guardWritable()) return
    const s = sheet()
    if (!s.autoFilter) return
    ctx.pushUndo()
    s.autoFilter.criteria = {}
    recomputeFilter() // 条件为空 → 全部行可见
    ctx.markModified()
    ctx.clampSel()
    ctx.repaint()
    ctx.refreshPanels()
  }

  /** 移除筛选（含筛选区本身） */
  function removeFilter(): void {
    if (!ctx.guardWritable()) return
    const s = sheet()
    if (!s.autoFilter) return
    ctx.pushUndo()
    applyFilterHiddenRows([]) // 先按旧记录把筛选隐藏的行放出来
    s.autoFilter = undefined
    refreshFilterUiState()
    ctx.markModified()
    ctx.clampSel()
    ctx.repaint()
    ctx.refreshPanels()
  }

  /** 结构变更后重算筛选（行列增删移动会改条件列号与隐藏行记录） */
  function reapplyFilter(): void {
    if (!sheet().autoFilter) {
      refreshFilterUiState()
      return
    }
    recomputeFilter()
  }

  /** 换表 / 撤销 / 复制表后换绑画布：列头漏斗必须跟着当前表刷新 */
  function setGridSheet(): void {
    ctx.grid.setSheet(sheet())
    refreshFilterUiState()
  }

  function hasFilterCriteria(): boolean {
    return Object.keys(sheet().autoFilter?.criteria ?? {}).length > 0
  }

  /**
   * 筛选面板（定位菜单 + 自定义浮层）：
   * 上半「按值筛选」= 该列去重显示值多选（带搜索、全选、计数）；
   * 下半「按条件筛选」= 文本 / 数值条件（包含、大于、介于…）。
   * 两段择一应用 —— 按最后交互的那一段走。
   */
  function openFilterPanel(anchor: HTMLElement, col: number): void {
    type TextOp = Extract<SxlFilterCriteria, { kind: 'text' }>['op']
    type NumberOp = Extract<SxlFilterCriteria, { kind: 'number' }>['op']
    const s = sheet()
    let range = filterRange(s.autoFilter)
    if (!range) {
      const detected = detectFilterRange()
      if (!detected) {
        toast(t('office.filterNoRange'))
        return
      }
      range = detected
    }
    if (col < range.c1 || col > range.c2) {
      toast(t('office.filterOutOfRange'))
      return
    }
    const existing = s.autoFilter?.criteria?.[String(col)]
    const menu = new ContextMenu()
    const panel = document.createElement('div')
    panel.className = 'scloud-sxl-filter-panel'

    const title = document.createElement('div')
    title.className = 'scloud-sxl-filter-title'
    title.textContent = `${t('office.sheetFilter')} · ${colToLetters(col)}`

    // ---- 按值筛选 ----
    const capValue = document.createElement('div')
    capValue.className = 'scloud-sxl-filter-cap'
    capValue.textContent = t('office.filterByValue')
    const search = document.createElement('input')
    search.type = 'search'
    search.className = 'scloud-sxl-filter-search'
    search.placeholder = t('office.filterSearch')
    const list = document.createElement('div')
    list.className = 'scloud-sxl-filter-list'

    const values = uniqueFilterValues(range, col, filterValueAt)
    const allTexts = values.map((v) => v.text)
    const checked = new Set(existing?.kind === 'values' ? existing.values : allTexts)
    let mode: 'values' | 'condition' = existing && existing.kind !== 'values' ? 'condition' : 'values'
    const rows: { text: string; el: HTMLElement; box: HTMLInputElement }[] = []
    const paintList = (): void => {
      const q = search.value.trim().toLowerCase()
      for (const row of rows) {
        row.el.hidden = row.text !== '' && q !== '' && !row.text.toLowerCase().includes(q)
      }
    }
    const addRow = (text: string, label: string, on: boolean, onChange: (next: boolean) => void): void => {
      const wrap = document.createElement('label')
      const box = document.createElement('input')
      box.type = 'checkbox'
      box.checked = on
      const span = document.createElement('span')
      span.textContent = label
      box.addEventListener('change', () => {
        mode = 'values'
        onChange(box.checked)
        paintList()
      })
      wrap.append(box, span)
      list.appendChild(wrap)
      rows.push({ text, el: wrap, box })
    }
    addRow('', t('common.all'), checked.size === allTexts.length, (on) => {
      checked.clear()
      if (on) for (const t2 of allTexts) checked.add(t2)
      for (const row of rows) if (row.text !== '') row.box.checked = on
    })
    for (const v of values) {
      const label = v.text === '' ? t('office.filterBlank') : `${v.text}  (${v.count})`
      addRow(v.text, label, checked.has(v.text), (on) => {
        if (on) checked.add(v.text)
        else checked.delete(v.text)
      })
    }
    search.addEventListener('input', () => {
      mode = 'values'
      paintList()
    })

    // ---- 按条件筛选 ----
    const capCond = document.createElement('div')
    capCond.className = 'scloud-sxl-filter-cap'
    capCond.textContent = t('office.filterByCondition')
    const condRow = document.createElement('div')
    condRow.className = 'scloud-sxl-filter-cond'
    const opSel = document.createElement('select')
    opSel.className = 'scloud-sxl-filter-op'
    const group = (label: string, items: [string, string][]): void => {
      const g = document.createElement('optgroup')
      g.label = label
      for (const [value, text] of items) {
        const o = document.createElement('option')
        o.value = value
        o.textContent = text
        g.appendChild(o)
      }
      opSel.appendChild(g)
    }
    group(t('office.filterTextGroup'), [
      ['text:contains', t('office.filterContains')],
      ['text:notContains', t('office.filterNotContains')],
      ['text:equals', t('office.filterEquals')],
      ['text:notEquals', t('office.filterNotEquals')],
      ['text:beginsWith', t('office.filterBegins')],
      ['text:endsWith', t('office.filterEnds')],
      ['text:empty', t('office.filterEmpty')],
      ['text:notEmpty', t('office.filterNotEmpty')],
    ])
    group(t('office.filterNumberGroup'), [
      ['number:eq', t('office.filterNumEq')],
      ['number:ne', t('office.filterNumNe')],
      ['number:gt', t('office.filterGt')],
      ['number:ge', t('office.filterGe')],
      ['number:lt', t('office.filterLt')],
      ['number:le', t('office.filterLe')],
      ['number:between', t('office.filterBetween')],
    ])
    const v1 = document.createElement('input')
    v1.type = 'text'
    v1.className = 'scloud-sxl-filter-input'
    const v2 = document.createElement('input')
    v2.type = 'text'
    v2.className = 'scloud-sxl-filter-input'
    const syncCondInputs = (): void => {
      const key = opSel.value
      const noValue = key === 'text:empty' || key === 'text:notEmpty'
      const between = key === 'number:between'
      v1.hidden = noValue
      v2.hidden = !between
      const numeric = key.startsWith('number:')
      v1.placeholder = numeric ? t('office.filterValueNumber') : t('office.filterValueText')
      v1.inputMode = numeric ? 'decimal' : 'text'
      v2.inputMode = numeric ? 'decimal' : 'text'
    }
    if (existing?.kind === 'text') {
      opSel.value = `text:${existing.op}`
      v1.value = existing.value ?? ''
    } else if (existing?.kind === 'number') {
      opSel.value = `number:${existing.op}`
      v1.value = existing.value === undefined ? '' : String(existing.value)
      v2.value = existing.value2 === undefined ? '' : String(existing.value2)
    }
    opSel.addEventListener('change', () => {
      mode = 'condition'
      syncCondInputs()
    })
    for (const input of [v1, v2]) {
      input.addEventListener('input', () => {
        mode = 'condition'
      })
    }
    syncCondInputs()
    condRow.append(opSel, v1, v2)

    /** 面板 → 条件（数值非法返回 null 并提示） */
    const buildCriteria = (): SxlFilterCriteria | null => {
      const [kind, op] = opSel.value.split(':') as ['text' | 'number', string]
      if (kind === 'text') return { kind: 'text', op: op as TextOp, value: v1.value }
      const a = Number(v1.value)
      if (v1.value.trim() === '' || !Number.isFinite(a)) {
        toast(t('office.filterNeedNumber'))
        return null
      }
      if (op === 'between') {
        const b = Number(v2.value)
        if (v2.value.trim() === '' || !Number.isFinite(b)) {
          toast(t('office.filterNeedNumber'))
          return null
        }
        return { kind: 'number', op: 'between', value: a, value2: b }
      }
      return { kind: 'number', op: op as NumberOp, value: a }
    }

    const actions = document.createElement('div')
    actions.className = 'scloud-sxl-filter-actions'
    const clearBtn = document.createElement('button')
    clearBtn.type = 'button'
    clearBtn.textContent = t('office.filterClear')
    clearBtn.addEventListener('click', () => {
      menu.close('programmatic')
      applyFilterCriteria(col, null)
    })
    const applyBtn = document.createElement('button')
    applyBtn.type = 'button'
    applyBtn.textContent = t('office.filterApply')
    applyBtn.addEventListener('click', () => {
      if (mode === 'values') {
        // 勾满 = 不过滤（Excel 同：值列表全选等价于清除该列条件）
        const picked = Array.from(checked)
        menu.close('programmatic')
        applyFilterCriteria(col, picked.length === allTexts.length ? null : { kind: 'values', values: picked })
        return
      }
      const criteria = buildCriteria()
      if (!criteria) return
      menu.close('programmatic')
      applyFilterCriteria(col, criteria)
    })
    actions.append(clearBtn, applyBtn)

    panel.append(title, capValue, search, list, capCond, condRow, actions)
    paintList()
    menu.custom(panel)
    menu.containerRole('dialog')
    menu.showBelow(anchor)
  }

  // 挂回 ctx，供主函数与右键 / 工具栏菜单调用
  ctx.refreshFilterUiState = refreshFilterUiState
  ctx.applyFilterHiddenRows = applyFilterHiddenRows
  ctx.recomputeFilter = recomputeFilter
  ctx.detectFilterRange = detectFilterRange
  ctx.applyFilterCriteria = applyFilterCriteria
  ctx.clearAllCriteria = clearAllCriteria
  ctx.removeFilter = removeFilter
  ctx.reapplyFilter = reapplyFilter
  ctx.setGridSheet = setGridSheet
  ctx.hasFilterCriteria = hasFilterCriteria
  ctx.openFilterPanel = openFilterPanel
}
