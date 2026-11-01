/**
 * swd 表格命令（手写精简版：不引入 prosemirror-tables）。
 *
 * 全部命令只操作**无合并单元格**的表格：合并布局下行列增删会产生错位
 * （悬空 rowspan/colspan），命中时 toast 拦截。对外统一暴露 view-only 签名
 * （表格上下文在函数内部解析、不在表格内静默忽略），调用方无须感知 TableContext。
 */
import type { EditorView } from 'prosemirror-view'
import type { Node as PMNode } from 'prosemirror-model'
import { t } from '@/stores/i18n-store'
import { toast } from '@/components/ui'
import { swdSchema } from '@/lib/office/schema'

/** 选区所在表格上下文（depth 由内向外：cell → row → table） */
export interface TableContext {
  cellDepth: number
  rowDepth: number
  tableDepth: number
}

export function tableContext(view: EditorView): TableContext | null {
  const { $from } = view.state.selection
  let cellDepth = -1
  let rowDepth = -1
  for (let d = $from.depth; d > 0; d--) {
    const type = $from.node(d).type
    if (cellDepth < 0 && (type === swdSchema.nodes.tableCell || type === swdSchema.nodes.tableHeader)) {
      cellDepth = d
    } else if (cellDepth >= 0 && rowDepth < 0 && type === swdSchema.nodes.tableRow) {
      rowDepth = d
    } else if (rowDepth >= 0 && type === swdSchema.nodes.table) {
      return { cellDepth, rowDepth, tableDepth: d }
    }
  }
  return null
}

function emptyCell(): PMNode {
  return swdSchema.nodes.tableCell.create(null, [swdSchema.nodes.paragraph.create()])
}

/** 表格是否含合并单元格（合并布局下行列增删会产生错位，禁止操作） */
function hasSpan(table: PMNode): boolean {
  let has = false
  table.descendants((n) => {
    if (
      (n.type === swdSchema.nodes.tableCell || n.type === swdSchema.nodes.tableHeader) &&
      (Number(n.attrs.colspan) > 1 || Number(n.attrs.rowspan) > 1)
    ) {
      has = true
    }
    return !has
  })
  return has
}

/** 当前选区所在表格是否含合并单元格（不在表格内 → false） */
export function selectionHasSpan(view: EditorView): boolean {
  const ctx = tableContext(view)
  return !!ctx && hasSpan(view.state.selection.$from.node(ctx.tableDepth))
}

/** 在选区所在块之后插入 rows×cols 表格 */
export function insertTableAt(view: EditorView, rows: number, cols: number): void {
  const { $from } = view.state.selection
  if ($from.depth < 1) return
  const rowNodes: PMNode[] = []
  for (let r = 0; r < rows; r++) {
    const cells: PMNode[] = []
    for (let c = 0; c < cols; c++) cells.push(emptyCell())
    rowNodes.push(swdSchema.nodes.tableRow.create(null, cells))
  }
  const table = swdSchema.nodes.table.create(null, rowNodes)
  view.dispatch(view.state.tr.insert($from.after(1), table).scrollIntoView())
  view.focus()
}

/** 当前行下方插入等列数空行 */
function addRowAfterAt(view: EditorView, ctx: TableContext): void {
  const { $from } = view.state.selection
  // 含合并单元格时行列增删会留下悬空 rowspan/colspan（表格几何非法）→ 禁止
  if (hasSpan($from.node(ctx.tableDepth))) {
    toast({ message: t('office.tableSpanLocked'), type: 'error' })
    return
  }
  const row = $from.node(ctx.rowDepth)
  const cells: PMNode[] = []
  for (let i = 0; i < row.childCount; i++) cells.push(emptyCell())
  view.dispatch(view.state.tr.insert($from.after(ctx.rowDepth), swdSchema.nodes.tableRow.create(null, cells)).scrollIntoView())
  view.focus()
}

/** 删除当前行（仅剩一行时删除整个表格） */
function deleteRowAt(view: EditorView, ctx: TableContext): void {
  const { $from } = view.state.selection
  if ($from.node(ctx.tableDepth).childCount <= 1) {
    deleteTableAt(view, ctx)
    return
  }
  if (hasSpan($from.node(ctx.tableDepth))) {
    toast({ message: t('office.tableSpanLocked'), type: 'error' })
    return
  }
  view.dispatch(view.state.tr.delete($from.before(ctx.rowDepth), $from.after(ctx.rowDepth)).scrollIntoView())
  view.focus()
}

/** 当前行上方插入等列数空行 */
function addRowBeforeAt(view: EditorView, ctx: TableContext): void {
  const { $from } = view.state.selection
  if (hasSpan($from.node(ctx.tableDepth))) {
    toast({ message: t('office.tableSpanLocked'), type: 'error' })
    return
  }
  const row = $from.node(ctx.rowDepth)
  const cells: PMNode[] = []
  for (let i = 0; i < row.childCount; i++) cells.push(emptyCell())
  view.dispatch(
    view.state.tr
      .insert($from.before(ctx.rowDepth), swdSchema.nodes.tableRow.create(null, cells))
      .scrollIntoView(),
  )
  view.focus()
}

/**
 * 当前单元格左 / 右侧插入一列（逐行插入，从后往前避免位置偏移）。
 * before = true 时插入点落在目标单元格之前。
 */
function addColumnAt(view: EditorView, ctx: TableContext, before: boolean): void {
  const { $from } = view.state.selection
  const table = $from.node(ctx.tableDepth)
  if (hasSpan(table)) {
    toast({ message: t('office.tableSpanLocked'), type: 'error' })
    return
  }
  const cellIndex = $from.index(ctx.rowDepth)
  const inserts: number[] = []
  let rowStart = $from.before(ctx.tableDepth) + 1
  for (let ri = 0; ri < table.childCount; ri++) {
    const row = table.child(ri)
    const idx = Math.min(cellIndex, row.childCount - 1)
    let pos = rowStart + 1
    // 右侧：跳过目标格（i <= idx）；左侧：停在目标格起点（i < idx）
    for (let i = 0; before ? i < idx : i <= idx; i++) pos += row.child(i).nodeSize
    inserts.push(pos)
    rowStart += row.nodeSize
  }
  const tr = view.state.tr
  for (const pos of inserts.reverse()) tr.insert(pos, emptyCell())
  view.dispatch(tr.scrollIntoView())
  view.focus()
}

/** 删除当前列（逐行删除；仅剩一列时删除整个表格） */
function deleteColumnAt(view: EditorView, ctx: TableContext): void {
  const { $from } = view.state.selection
  const table = $from.node(ctx.tableDepth)
  if ($from.node(ctx.rowDepth).childCount <= 1) {
    deleteTableAt(view, ctx)
    return
  }
  if (hasSpan(table)) {
    toast({ message: t('office.tableSpanLocked'), type: 'error' })
    return
  }
  const cellIndex = $from.index(ctx.rowDepth)
  const deletes: [number, number][] = []
  let rowStart = $from.before(ctx.tableDepth) + 1
  for (let ri = 0; ri < table.childCount; ri++) {
    const row = table.child(ri)
    const idx = Math.min(cellIndex, row.childCount - 1)
    let start = rowStart + 1
    for (let i = 0; i < idx; i++) start += row.child(i).nodeSize
    deletes.push([start, start + row.child(idx).nodeSize])
    rowStart += row.nodeSize
  }
  const tr = view.state.tr
  for (const [start, end] of deletes.reverse()) tr.delete(start, end)
  view.dispatch(tr.scrollIntoView())
  view.focus()
}

/** 删除整个表格（doc 为空时补空段落，满足 block+ 约束） */
function deleteTableAt(view: EditorView, ctx: TableContext): void {
  const { $from } = view.state.selection
  const tr = view.state.tr.delete($from.before(ctx.tableDepth), $from.after(ctx.tableDepth))
  if (tr.doc.childCount === 0) tr.insert(0, swdSchema.nodes.paragraph.create())
  view.dispatch(tr.scrollIntoView())
  view.focus()
}

// 以下为 view-only 门面：内部解析表格上下文，不在表格内时静默忽略

/** 当前行下方插入等列数空行 */
export function addRowAfter(view: EditorView): void {
  const ctx = tableContext(view)
  if (ctx) addRowAfterAt(view, ctx)
}

/** 当前行上方插入等列数空行 */
export function addRowBefore(view: EditorView): void {
  const ctx = tableContext(view)
  if (ctx) addRowBeforeAt(view, ctx)
}

/** 当前单元格左侧插入一列 */
export function addColumnBefore(view: EditorView): void {
  const ctx = tableContext(view)
  if (ctx) addColumnAt(view, ctx, true)
}

/** 当前单元格右侧插入一列 */
export function addColumnAfter(view: EditorView): void {
  const ctx = tableContext(view)
  if (ctx) addColumnAt(view, ctx, false)
}

/** 删除当前行（仅剩一行时删除整个表格） */
export function deleteRow(view: EditorView): void {
  const ctx = tableContext(view)
  if (ctx) deleteRowAt(view, ctx)
}

/** 删除当前列（仅剩一列时删除整个表格） */
export function deleteColumn(view: EditorView): void {
  const ctx = tableContext(view)
  if (ctx) deleteColumnAt(view, ctx)
}

/** 删除整个表格 */
export function deleteTable(view: EditorView): void {
  const ctx = tableContext(view)
  if (ctx) deleteTableAt(view, ctx)
}

/** 当前行是否为表头行（tableHeader 首格；不在表格内 → false） */
export function rowIsHeader(view: EditorView): boolean {
  const ctx = tableContext(view)
  return !!ctx && view.state.selection.$from.node(ctx.rowDepth).firstChild?.type === swdSchema.nodes.tableHeader
}

/**
 * 切换当前行是否为表头行（tableCell ↔ tableHeader）。
 * 必须显式带上原 attrs：setNodeMarkup 在 attrs 缺省时按类型默认值重建，
 * 会把 colspan / rowspan / bg / valign 全部清掉。
 */
export function toggleHeaderRow(view: EditorView): void {
  const ctx = tableContext(view)
  if (!ctx) return
  const row = view.state.selection.$from.node(ctx.rowDepth)
  const toHeader = !rowIsHeader(view)
  const type = toHeader ? swdSchema.nodes.tableHeader : swdSchema.nodes.tableCell
  const tr = view.state.tr
  let pos = view.state.selection.$from.before(ctx.rowDepth) + 1
  row.forEach((cell) => {
    tr.setNodeMarkup(pos, type, { ...cell.attrs })
    pos += cell.nodeSize
  })
  view.dispatch(tr.scrollIntoView())
  view.focus()
}

/**
 * 合并选区覆盖的单元格（矩形区域）。
 *
 * 做法：整表重建（比逐个 delete 更不容易错位）—— 保留左上角单元格，
 * 跨列数写入 colspan、跨行数写入 rowspan，其余格的内容**并入首格**（不丢字），
 * 然后移除这些格。
 */
export function mergeCells(view: EditorView): void {
  const ctx = tableContext(view)
  if (!ctx) return
  const { state } = view
  const table = state.selection.$from.node(ctx.tableDepth)
  // 已有合并格的表格再合并会按"视觉列号"当网格列算，产生重叠 span / 非法几何
  if (hasSpan(table)) {
    toast({ message: t('office.tableSpanLocked'), type: 'error' })
    return
  }
  const tableStart = state.selection.$from.before(ctx.tableDepth)

  // 行号 = index(rowDepth)（tableRow 在 table 中的下标）；
  // 列号 = index(cellDepth)（tableCell 在 tableRow 中的下标）。
  // 此前误用了 index(tableDepth)（那是 table 在文档块里的下标，恒相等）与
  // index(rowDepth)（那是行号），导致行列范围永远坍缩成单格 / 单行。
  const f = state.selection.$from
  const to = state.selection.$to
  const r1 = Math.min(f.index(ctx.rowDepth), to.index(ctx.rowDepth))
  const r2 = Math.max(f.index(ctx.rowDepth), to.index(ctx.rowDepth))
  const c1 = Math.min(f.index(ctx.cellDepth), to.index(ctx.cellDepth))
  const c2 = Math.max(f.index(ctx.cellDepth), to.index(ctx.cellDepth))
  if (r1 === r2 && c1 === c2) {
    toast({ message: t('office.cellMergeNeedRange'), type: 'error' })
    return
  }

  const rows: PMNode[] = []
  for (let r = 0; r < table.childCount; r++) {
    const row = table.child(r)
    if (r < r1 || r > r2) {
      rows.push(row)
      continue
    }
    const cells: PMNode[] = []
    for (let c = 0; c < row.childCount; c++) {
      const cell = row.child(c)
      if (r === r1 && c === c1) {
        const content: PMNode[] = []
        for (let rr = r1; rr <= r2; rr++) {
          const src = table.child(rr)
          for (let cc = c1; cc <= c2 && cc < src.childCount; cc++) {
            const node = src.child(cc)
            for (let i = 0; i < node.childCount; i++) content.push(node.child(i))
          }
        }
        cells.push(
          cell.type.create(
            { ...cell.attrs, colspan: c2 - c1 + 1, rowspan: r2 - r1 + 1 },
            content.length ? content : [swdSchema.nodes.paragraph.create()],
          ),
        )
      } else if (c >= c1 && c <= c2) {
        continue // 被合并吸收
      } else {
        cells.push(cell)
      }
    }
    rows.push(swdSchema.nodes.tableRow.create(null, cells))
  }
  const next = swdSchema.nodes.table.create({ ...table.attrs }, rows)
  view.dispatch(state.tr.replaceWith(tableStart, tableStart + table.nodeSize, next).scrollIntoView())
  view.focus()
}

/**
 * 拆分当前单元格为 cols 列（内容留在第一格）。
 *
 * 表格是网格：拆一格等于**整表多出若干列**，所以其余行必须在同一位置
 * 补上等量的空格，否则行长度不齐 → 渲染与导出都错位。
 * 纵向合并（rowspan > 1）的格暂不支持拆分（需要先取消合并）。
 */
export function splitCell(view: EditorView, cols: number): void {
  const ctx = tableContext(view)
  if (!ctx || !Number.isInteger(cols) || cols < 2) return
  const { state } = view
  const table = state.selection.$from.node(ctx.tableDepth)
  const tableStart = state.selection.$from.before(ctx.tableDepth)
  // 行号 / 列号：与 mergeCells 同口径（rowDepth / cellDepth）
  const r = state.selection.$from.index(ctx.rowDepth)
  const c = state.selection.$from.index(ctx.cellDepth)
  const cell = table.child(r).child(c)
  const rs = Math.max(1, Number(cell.attrs.rowspan) || 1)
  if (rs > 1) {
    toast({ message: t('office.cellSplitLocked'), type: 'error' })
    return
  }
  const cs = Math.max(1, Number(cell.attrs.colspan) || 1)
  // 本格占 cs 列、拆成 cols 列 → 其余行补 cols - cs 个空格。
  // 其余位置若还有合并格（rowspan/colspan>1）→ 拒绝，否则补格会错位。
  let otherSpan = false
  table.descendants((n) => {
    if (n === cell) return false
    if (
      (n.type === swdSchema.nodes.tableCell || n.type === swdSchema.nodes.tableHeader) &&
      (Number(n.attrs.colspan) > 1 || Number(n.attrs.rowspan) > 1)
    ) {
      otherSpan = true
      return false
    }
    return !otherSpan
  })
  if (otherSpan) {
    toast({ message: t('office.tableSpanLocked'), type: 'error' })
    return
  }
  const add = cols - cs

  const rows: PMNode[] = []
  for (let ri = 0; ri < table.childCount; ri++) {
    const row = table.child(ri)
    const cells: PMNode[] = []
    for (let ci = 0; ci < row.childCount; ci++) {
      const node = row.child(ci)
      if (ri === r && ci === c) {
        cells.push(node.type.create({ ...node.attrs, colspan: 1, rowspan: 1 }, node.content))
        for (let k = 1; k < cols; k++) cells.push(emptyCell())
      } else {
        cells.push(node)
        if (ci === c) {
          for (let k = 0; k < add; k++) cells.push(emptyCell())
        }
      }
    }
    rows.push(swdSchema.nodes.tableRow.create(null, cells))
  }
  const next = swdSchema.nodes.table.create({ ...table.attrs }, rows)
  view.dispatch(state.tr.replaceWith(tableStart, tableStart + table.nodeSize, next).scrollIntoView())
  view.focus()
}

/** 当前表格节点（不在表格内 → null） */
function currentTable(view: EditorView): { pos: number; attrs: Record<string, unknown> } | null {
  const ctx = tableContext(view)
  if (!ctx) return null
  const pos = view.state.selection.$from.before(ctx.tableDepth)
  const node = view.state.doc.nodeAt(pos)
  return node?.type === swdSchema.nodes.table ? { pos, attrs: { ...node.attrs } } : null
}

/** 表格是否带自定义列宽（决定「均分各列」是否可用） */
export function tableHasCustomCols(view: EditorView): boolean {
  const cols = currentTable(view)?.attrs.colWidths
  return Array.isArray(cols) && cols.length > 0
}

/** 清除自定义列宽 → 回到等宽布局（导入表格列宽异常时的兜底） */
export function equalizeTableCols(view: EditorView): void {
  const t = currentTable(view)
  if (!t || !tableHasCustomCols(view)) return
  view.dispatch(
    view.state.tr
      .setNodeMarkup(t.pos, undefined, { ...t.attrs, colWidths: null })
      .scrollIntoView(),
  )
  view.focus()
}
