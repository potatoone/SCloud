import { t } from '@/stores/i18n-store'
import { toast } from '@/components/ui'
import { a1ToRC, cellKey, displayValue, rcToA1, type SxlCell } from '@/lib/office/sheet-model'
import { norm } from './sheet-format'
import type { Selection, SheetEditorCtx } from './sheet-editor-ctx'

/**
 * 公式栏：名称框（A1 定位）/ fx 编辑框 / Σ 自动求和。
 *
 * 与内联编辑器通过 ctx.fxEditing / ctx.fxInput 共享状态：内联编辑时由主函数读写，
 * 公式栏自身只负责把焦点态与取值同步到 fx 框、把确认/取消/回车提交回单元格。
 * 所有动作走 ctx（applyRawToCell / moveSel / anchorOf / refreshStats 等），
 * 并在挂载时把 fxInput / commitFx / syncFxButtons / refreshFormulaBar 挂回 ctx，
 * 供内联编辑与刷新面板调用。
 */
export function installFormulaBar(ctx: SheetEditorCtx, formula: HTMLElement): void {
  const nameBox = document.createElement('input')
  nameBox.className = 'scloud-sxl-namebox'
  nameBox.title = t('office.sheetNameBox')
  nameBox.spellcheck = false

  const autoSumBtn = document.createElement('button')
  autoSumBtn.type = 'button'
  autoSumBtn.className = 'scloud-sxl-autosum'
  autoSumBtn.title = t('office.sheetAutoSum')
  autoSumBtn.textContent = 'Σ'

  const fxLabel = document.createElement('span')
  fxLabel.className = 'scloud-sxl-fx'
  fxLabel.textContent = 'fx'

  const fxInput = document.createElement('input')
  fxInput.className = 'scloud-sxl-fx-input'
  fxInput.title = t('office.sheetFormulaBar')
  fxInput.spellcheck = false

  const fxCancel = document.createElement('button')
  fxCancel.type = 'button'
  fxCancel.className = 'scloud-sxl-fx-btn is-cancel'
  fxCancel.title = t('office.sheetFxCancel')
  fxCancel.appendChild(Object.assign(document.createElement('span'), { className: 'scloud-icon ri-close-line' }))
  const fxConfirm = document.createElement('button')
  fxConfirm.type = 'button'
  fxConfirm.className = 'scloud-sxl-fx-btn is-confirm'
  fxConfirm.title = t('office.sheetFxConfirm')
  fxConfirm.appendChild(Object.assign(document.createElement('span'), { className: 'scloud-icon ri-check-line' }))

  formula.append(nameBox, autoSumBtn, fxLabel, fxInput, fxCancel, fxConfirm)

  /** 公式栏编辑态（用户点进 fx 输入框后不再被选区刷新覆盖） */
  const syncFxButtons = (): void => {
    fxCancel.disabled = !ctx.fxEditing
    fxConfirm.disabled = !ctx.fxEditing
    fxCancel.style.opacity = ctx.fxEditing ? '1' : '0.35'
    fxConfirm.style.opacity = ctx.fxEditing ? '1' : '0.35'
  }

  const refreshFormulaBar = (): void => {
    if (ctx.fxEditing) return
    const a = ctx.activeCell ?? { r: ctx.sel.r1, c: ctx.sel.c1 }
    nameBox.value = rcToA1(a.r, a.c)
    // 内联编辑中公式栏是编辑框的镜像（由 input 事件维护）：这里若用单元格里的
    // 旧值覆盖它，正在输入的公式（拾取引用时尤其明显）就会被抹掉
    if (ctx.editing) return
    const cell = ctx.sheet().cells[cellKey(a.r, a.c)]
    fxInput.value = cell?.f ? `=${cell.f}` : displayValue(cell?.v ?? null, cell?.s)
  }

  const commitFx = (): void => {
    if (!ctx.fxEditing) return
    const a = ctx.activeCell ?? { r: ctx.sel.r1, c: ctx.sel.c1 }
    const raw = fxInput.value
    const key = cellKey(a.r, a.c)
    const before = ctx.sheet().cells[key]
    const oldText = before?.f ? `=${before.f}` : displayValue(before?.v ?? null, before?.s)
    ctx.fxEditing = false
    syncFxButtons()
    if (raw !== oldText) {
      ctx.pushUndo()
      ctx.applyRawToCell(ctx.sheet(), key, raw)
      ctx.markModified()
      ctx.evaluator.invalidate()
    }
    fxInput.blur()
    refreshFormulaBar()
    ctx.repaint()
    ctx.refreshStats()
  }
  const cancelFx = (): void => {
    if (!ctx.fxEditing) return
    ctx.fxEditing = false
    syncFxButtons()
    fxInput.blur()
    refreshFormulaBar()
  }
  fxInput.addEventListener('focus', () => {
    // 受保护的工作表：公式栏不进入编辑态（否则会绕过内联编辑的门禁写入）
    if (!ctx.guardWritable()) {
      fxInput.blur()
      return
    }
    ctx.fxEditing = true
    syncFxButtons()
  })
  fxInput.addEventListener('keydown', (e) => {
    e.stopPropagation()
    // 输入法合成中确认候选词的 Enter 不能当作"提交并下移"
    if (e.isComposing || (e as KeyboardEvent & { keyCode?: number }).keyCode === 229) return
    if (e.key === 'Enter') {
      e.preventDefault()
      commitFx()
      ctx.moveSel(1, 0)
    } else if (e.key === 'Escape') {
      e.preventDefault()
      cancelFx()
    }
  })
  fxCancel.addEventListener('click', cancelFx)
  fxConfirm.addEventListener('click', () => commitFx())

  nameBox.addEventListener('keydown', (e) => {
    e.stopPropagation()
    // 输入法合成中不触发跳转
    if (e.isComposing || (e as KeyboardEvent & { keyCode?: number }).keyCode === 229) return
    if (e.key !== 'Enter') return
    e.preventDefault()
    const rc = a1ToRC(nameBox.value.trim())
    if (!rc) {
      refreshFormulaBar()
      return
    }
    const s = ctx.sheet()
    if (rc.r >= s.rows || rc.c >= s.cols) {
      refreshFormulaBar()
      return
    }
    ctx.setSelection(rc.r, rc.c)
    ctx.grid.canvas.focus()
  })

  /** Σ 自动求和：选区 → 结果写下方；单格 → 向上（无则向左）找连续数值 */
  const autoSum = (): void => {
    const n = norm(ctx.sel)
    const s = ctx.sheet()
    const numeric = (r: number, c: number): boolean => typeof ctx.evaluator.value(r, c) === 'number'
    let target: { r: number; c: number }
    let range: Selection
    if (n.r2 > n.r1 || n.c2 > n.c1) {
      if (n.r2 + 1 >= s.rows) {
        toast({ message: t('office.sheetAutoSumNoSpace'), type: 'error' })
        return
      }
      // 目标格若落在合并区内 → 归一到锚点（写到被覆盖格不可见）
      target = ctx.anchorOf(n.r2 + 1, n.c1)
      range = n
    } else {
      let up = n.r1 - 1
      while (up >= 0 && numeric(up, n.c1)) up--
      if (up < n.r1 - 1) {
        target = { r: n.r1, c: n.c1 }
        range = { r1: up + 1, c1: n.c1, r2: n.r1 - 1, c2: n.c1 }
      } else {
        let left = n.c1 - 1
        while (left >= 0 && numeric(n.r1, left)) left--
        if (left >= n.c1 - 1) {
          toast({ message: t('office.sheetAutoSumNoSpace'), type: 'error' })
          return
        }
        target = { r: n.r1, c: n.c1 }
        range = { r1: n.r1, c1: left + 1, r2: n.r1, c2: n.c1 - 1 }
      }
    }
    ctx.pushUndo()
    const cell: SxlCell = { ...(s.cells[cellKey(target.r, target.c)] ?? {}) }
    delete cell.v
    cell.f = `SUM(${rcToA1(range.r1, range.c1)}:${rcToA1(range.r2, range.c2)})`
    s.cells[cellKey(target.r, target.c)] = cell
    ctx.markModified()
    ctx.evaluator.invalidate()
    ctx.setSelection(target.r, target.c)
    ctx.grid.canvas.focus()
  }
  autoSumBtn.addEventListener('click', autoSum)

  // 挂回 ctx：内联编辑与刷新面板据此读写公式栏
  ctx.fxInput = fxInput
  ctx.commitFx = commitFx
  ctx.syncFxButtons = syncFxButtons
  ctx.refreshFormulaBar = refreshFormulaBar
}
