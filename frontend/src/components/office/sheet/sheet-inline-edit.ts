import { rcToA1, cellKey, displayValue } from '@/lib/office/sheet-model'
import { safeCssColor } from '@/lib/css-safe'
import { CELL_INDENT_UNIT } from './sheet-canvas'
import type { SheetEditorCtx } from './sheet-editor-ctx'

/**
 * 内联编辑器：单元格 DOM 覆盖层（textarea + 坐标标签）的进入 / 提交 / 取消 / 定位同步。
 *
 * 状态：`editing` 仍由主函数持有（ctx 必填字段，getter/setter 透传同一 let），本模块通过
 * ctx.editing 读写，主函数的键盘 / 拖拽 / 撤销 / 公式拾取等逻辑读到的仍是同一变量；editTag
 * 为模块私有。坐标定位依赖 ctx.toCss / ctx.zoom / ctx.grid / ctx.scrollEl；公式栏镜像走
 * ctx.fxEditing / ctx.fxInput。挂载时把 startEdit / commitEdit / cancelEdit / discardEditor
 * / syncEditOverlay 挂回 ctx，供键盘区、选区操作、保存、卸载清理调用。
 */
export function installInlineEditor(ctx: SheetEditorCtx): void {
  let editTag: HTMLElement | null = null

  const removeEditTag = (): void => {
    editTag?.remove()
    editTag = null
  }
  /** 卸载时清理可能仍在编辑中的覆盖层 */
  const discardEditor = (): void => {
    ctx.editing?.input.remove()
    removeEditTag()
    ctx.editing = null
  }

  /**
   * 编辑覆盖层定位（滚动 / 缩放 / 重绘后都要重算）。
   *
   * 覆盖层是滚动容器的绝对定位子节点 → 用的是**内容坐标**（= 视口坐标 + 滚动量）。
   * 冻结窗格内的单元格在画布上是钉住的，滚动后视口坐标不变、内容坐标要加回滚动量，
   * 否则编辑框会飘离它的单元格（横向滚动尤其明显）。
   */
  const syncEditOverlay = (): void => {
    if (!ctx.editing || !editTag) return
    const vp = ctx.grid.cellViewportRect(ctx.editing.r, ctx.editing.c)
    const left = ctx.toCss(vp.x) + ctx.scrollEl.scrollLeft
    const top = ctx.toCss(vp.y) + ctx.scrollEl.scrollTop
    ctx.editing.input.style.left = `${left}px`
    ctx.editing.input.style.top = `${top}px`
    editTag.style.left = `${left}px`
    editTag.style.top = `${top - 17}px`
    // 滚到表头 / 冻结带底下或完全出视口 → 藏起来（保留焦点，不能用 display:none）
    const vis = vp.visible ? '' : 'hidden'
    ctx.editing.input.style.visibility = vis
    editTag.style.visibility = vis
  }

  const startEdit = (initial?: string): void => {
    // 受保护的工作表：不进入编辑（双击 / F2 / 直接键入都由这一处挡住）
    if (!ctx.guardWritable()) return
    const n = ctx.norm(ctx.sel)
    // 合并区：被覆盖格归一到锚点后正常进入编辑（原来是静默 return，按键被吞掉）
    const a = ctx.anchorOf(n.r1, n.c1)
    if (ctx.editing) ctx.commitEdit()
    const r = a.r
    const c = a.c
    const cell = ctx.sheet().cells[cellKey(r, c)]
    const rect = ctx.grid.cellRect(r, c)
    // textarea：合并单元格 / 长文本可换行，不再被单行 input 截断
    const input = document.createElement('textarea')
    input.className = 'scloud-sxl-cell-input'
    input.value = initial ?? (cell?.f ? `=${cell.f}` : displayValue(cell?.v ?? null, cell?.s))
    input.style.width = `${ctx.toCss(rect.w)}px`
    input.style.height = `${ctx.toCss(rect.h)}px`
    input.style.fontSize = `${Math.round((cell?.s?.fontSize ?? 13) * ctx.zoom)}px`
    // 继承单元格样式：进入编辑态时文本位置/字重/颜色不再跳变（与画布渲染同口径）
    const st = cell?.s
    // 分散对齐没有对应的 CSS 值，编辑态退化成两端对齐（与画布观感最接近）
    input.style.textAlign = st?.align === 'distributed' ? 'justify' : (st?.align ?? 'left')
    // 缩进：与画布同口径（每级 CELL_INDENT_UNIT，随缩放换算成屏幕像素）
    if (st?.indent) input.style.paddingLeft = `${st.indent * CELL_INDENT_UNIT * ctx.zoom}px`
    input.style.fontWeight = st?.bold ? '700' : '400'
    input.style.fontStyle = st?.italic ? 'italic' : 'normal'
    input.style.textDecoration = st?.underline ? 'underline' : 'none'
    // 单元格样式来自工作簿数据(xlsx 导入 / 协作远端):过白名单后再写 style,
    // 拒绝 `red;background-image:url(//evil)` 这类注入(见 lib/css-safe.ts)
    input.style.color = safeCssColor(st?.color) ?? ''
    input.style.background = safeCssColor(st?.bg) ?? ''
    ctx.scrollEl.appendChild(input)
    editTag = document.createElement('div')
    editTag.className = 'scloud-sxl-cell-tag'
    editTag.textContent = rcToA1(r, c)
    ctx.scrollEl.appendChild(editTag)
    ctx.editing = { r, c, input }
    syncEditOverlay()
    input.focus()
    if (initial === undefined) input.select()
    input.addEventListener('keydown', (e) => {
      // 输入法合成中（中文候选词的 Enter/Tab）属于 IME，不能当作提交/跳格，
      // 否则确认候选词就提交并下移单元格（中文环境高频误操作）
      if (e.isComposing || (e as KeyboardEvent & { keyCode?: number }).keyCode === 229) return
      if (e.key === 'Enter') {
        e.preventDefault()
        // Ctrl+Enter：批量写入整个选区（否则只写当前格并下移）
        if (e.ctrlKey || e.metaKey) ctx.commitEdit({ fill: true })
        else {
          ctx.commitEdit()
          ctx.moveSel(1, 0)
          // 提交后焦点回到画布，否则后续方向与输入键失效
          ctx.grid.canvas.focus()
        }
      } else if (e.key === 'Tab') {
        e.preventDefault()
        ctx.commitEdit()
        ctx.moveSel(0, e.shiftKey ? -1 : 1)
        ctx.grid.canvas.focus()
      } else if (e.key === 'Escape') {
        e.preventDefault()
        cancelEdit()
      }
      e.stopPropagation()
    })
    // 输入时公式栏跟着走（公式栏自己处于编辑态时不覆盖用户输入）
    input.addEventListener('input', () => {
      if (!ctx.fxEditing) ctx.fxInput!.value = input.value
    })
    input.addEventListener('blur', () => ctx.commitEdit())
  }

  const cancelEdit = (): void => {
    if (!ctx.editing) return
    const { input } = ctx.editing
    ctx.editing = null
    removeEditTag()
    // 输入框必须真的移除：它是滚动容器里的绝对定位覆盖层，
    // 只清引用会让每次编辑都往画布上留一个遗留输入框
    input.remove()
    ctx.repaint()
    ctx.grid.canvas.focus()
  }

  /** opts.fill = Ctrl+Enter：同一份内容写入选区所有格（批量输入） */
  const commitEdit = (opts?: { fill?: boolean }): void => {
    if (!ctx.editing) return
    const { r, c, input } = ctx.editing
    ctx.editing = null
    removeEditTag()
    const raw = input.value
    input.remove()
    const s = ctx.sheet()
    const key = cellKey(r, c)
    const before = s.cells[key]
    const oldText = before?.f ? `=${before.f}` : displayValue(before?.v ?? null, before?.s)
    const n = ctx.norm(ctx.sel)
    const multi = n.r1 !== n.r2 || n.c1 !== n.c2
    if (raw !== oldText || (opts?.fill && multi)) {
      ctx.pushUndo()
      if (opts?.fill) {
        for (let rr = n.r1; rr <= n.r2; rr++) {
          for (let cc = n.c1; cc <= n.c2; cc++) {
            // 被合并覆盖的格不可见，写进去只会变成取消合并后突然冒出来的脏数据
            if (ctx.coveredBy.has(cellKey(rr, cc))) continue
            ctx.applyRawToCell(s, cellKey(rr, cc), raw)
          }
        }
      } else {
        ctx.applyRawToCell(s, key, raw)
      }
      ctx.markModified()
      ctx.evaluator.invalidate()
    }
    ctx.repaint()
    ctx.refreshPanels()
  }

  ctx.startEdit = startEdit
  ctx.commitEdit = commitEdit
  ctx.cancelEdit = cancelEdit
  ctx.discardEditor = discardEditor
  ctx.syncEditOverlay = syncEditOverlay
}
