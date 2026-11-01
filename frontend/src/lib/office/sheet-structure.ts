/**
 * sxl 结构操作（行列增删 / 移动 / 合并 / 排序）。
 * 每次改动必须同时维护 cells、merges、行高列宽与自动筛选区 —— 否则渲染层会拿到
 * 不自洽的几何（悬空 rowspan、错位合并、筛选隐藏行指向别的行），见
 * tests/unit/sheet-model.test.ts 锁定的这些不变式。
 */
import type { SxlCell, SxlSheet } from './sheet-core'
import {
  cellKey,
  mapMerges,
  mergeOverlaps,
  parseCellKey,
  rcToA1,
  remapSizes,
  shiftSizes,
} from './sheet-core'
import { remapAutoFilterBy, shiftAutoFilter } from './sheet-filter'

/** 在 at 行之前插入 count 行（at === rows 表示追加到末尾） */
export function insertRows(sheet: SxlSheet, at: number, count = 1): void {
  if (count <= 0 || at < 0 || at > sheet.rows) return
  const cells: Record<string, SxlCell> = {}
  for (const [key, cell] of Object.entries(sheet.cells)) {
    const p = parseCellKey(key)
    if (!p) continue
    cells[cellKey(p.r >= at ? p.r + count : p.r, p.c)] = cell
  }
  sheet.cells = cells
  sheet.merges = mapMerges(sheet.merges, (r) => (r >= at ? r + count : r), (c) => c)
  sheet.rowHeights = shiftSizes(sheet.rowHeights, at, count)
  shiftAutoFilter(sheet, 'row', at, count)
  sheet.rows += count
}

/** 删除 [at, at+count) 行（至少保留一行，越界或会删空时忽略） */
export function deleteRows(sheet: SxlSheet, at: number, count = 1): void {
  if (count <= 0 || at < 0 || at + count > sheet.rows || sheet.rows - count < 1) return
  const cells: Record<string, SxlCell> = {}
  for (const [key, cell] of Object.entries(sheet.cells)) {
    const p = parseCellKey(key)
    if (!p) continue
    if (p.r >= at && p.r < at + count) continue // 行内单元格随行删除
    cells[cellKey(p.r > at ? p.r - count : p.r, p.c)] = cell
  }
  sheet.cells = cells
  sheet.merges = mapMerges(
    sheet.merges,
    (r) => (r < at ? r : r >= at + count ? r - count : null),
    (c) => c,
  )
  sheet.rowHeights = shiftSizes(sheet.rowHeights, at, -count)
  shiftAutoFilter(sheet, 'row', at, -count)
  sheet.rows -= count
}

/** 在 at 列之前插入 count 列 */
export function insertCols(sheet: SxlSheet, at: number, count = 1): void {
  if (count <= 0 || at < 0 || at > sheet.cols) return
  const cells: Record<string, SxlCell> = {}
  for (const [key, cell] of Object.entries(sheet.cells)) {
    const p = parseCellKey(key)
    if (!p) continue
    cells[cellKey(p.r, p.c >= at ? p.c + count : p.c)] = cell
  }
  sheet.cells = cells
  sheet.merges = mapMerges(sheet.merges, (r) => r, (c) => (c >= at ? c + count : c))
  sheet.colWidths = shiftSizes(sheet.colWidths, at, count)
  shiftAutoFilter(sheet, 'col', at, count)
  sheet.cols += count
}

/** 删除 [at, at+count) 列（至少保留一列） */
export function deleteCols(sheet: SxlSheet, at: number, count = 1): void {
  if (count <= 0 || at < 0 || at + count > sheet.cols || sheet.cols - count < 1) return
  const cells: Record<string, SxlCell> = {}
  for (const [key, cell] of Object.entries(sheet.cells)) {
    const p = parseCellKey(key)
    if (!p) continue
    if (p.c >= at && p.c < at + count) continue
    cells[cellKey(p.r, p.c > at ? p.c - count : p.c)] = cell
  }
  sheet.cells = cells
  sheet.merges = mapMerges(
    sheet.merges,
    (r) => r,
    (c) => (c < at ? c : c >= at + count ? c - count : null),
  )
  sheet.colWidths = shiftSizes(sheet.colWidths, at, -count)
  shiftAutoFilter(sheet, 'col', at, -count)
  sheet.cols -= count
}

/** 行移动（两行内容 / 行高整体互换；合并区同步换下标） */
export function moveRow(sheet: SxlSheet, from: number, to: number): void {
  if (from === to || from < 0 || to < 0 || from >= sheet.rows || to >= sheet.rows) return
  const swap = (n: number): number => (n === from ? to : n === to ? from : n)
  const cells: Record<string, SxlCell> = {}
  for (const [key, cell] of Object.entries(sheet.cells)) {
    const p = parseCellKey(key)
    if (!p) continue
    cells[cellKey(swap(p.r), p.c)] = cell
  }
  sheet.cells = cells
  sheet.merges = mapMerges(sheet.merges, swap, (c) => c)
  sheet.rowHeights = remapSizes(sheet.rowHeights, swap)
  remapAutoFilterBy(sheet, 'row', swap)
}

/** 列移动（两列内容 / 列宽整体互换） */
export function moveCol(sheet: SxlSheet, from: number, to: number): void {
  if (from === to || from < 0 || to < 0 || from >= sheet.cols || to >= sheet.cols) return
  const swap = (n: number): number => (n === from ? to : n === to ? from : n)
  const cells: Record<string, SxlCell> = {}
  for (const [key, cell] of Object.entries(sheet.cells)) {
    const p = parseCellKey(key)
    if (!p) continue
    cells[cellKey(p.r, swap(p.c))] = cell
  }
  sheet.cells = cells
  sheet.merges = mapMerges(sheet.merges, (r) => r, swap)
  sheet.colWidths = remapSizes(sheet.colWidths, swap)
  remapAutoFilterBy(sheet, 'col', swap)
}

/**
 * 合并选区（保留左上角：与 Excel 一致，被覆盖单元格的内容丢弃）。
 * 选区不足两格返回 false（调用方提示"请先选择至少两个单元格"）。
 */
export function mergeRange(
  sheet: SxlSheet,
  r1: number,
  c1: number,
  r2: number,
  c2: number,
): boolean {
  if (r1 === r2 && c1 === c2) return false
  const rest = (sheet.merges ?? []).filter((m) => !mergeOverlaps(m, r1, c1, r2, c2))
  // 非锚点内容清空（渲染已跳过这些格，留着只会在导出时写出脏数据）
  for (let r = r1; r <= r2; r++) {
    for (let c = c1; c <= c2; c++) {
      if (r === r1 && c === c1) continue
      delete sheet.cells[cellKey(r, c)]
    }
  }
  rest.push(`${rcToA1(r1, c1)}:${rcToA1(r2, c2)}`)
  sheet.merges = rest
  return true
}

/** 取消选区内所有合并 */
export function unmergeRange(
  sheet: SxlSheet,
  r1: number,
  c1: number,
  r2: number,
  c2: number,
): void {
  const rest = (sheet.merges ?? []).filter((m) => !mergeOverlaps(m, r1, c1, r2, c2))
  sheet.merges = rest.length ? rest : undefined
}

/** 选区内是否含合并单元格 */
export function rangeHasMerge(
  sheet: SxlSheet,
  r1: number,
  c1: number,
  r2: number,
  c2: number,
): boolean {
  return (sheet.merges ?? []).some((m) => mergeOverlaps(m, r1, c1, r2, c2))
}

/**
 * 按首列排序选区行（稳定排序；数值优先于文本，空值恒排末尾）。
 * 只搬 cells，不搬行高（行高属于行外观，跟随原行位置更符合直觉）。
 */
export function sortRows(
  sheet: SxlSheet,
  r1: number,
  c1: number,
  r2: number,
  c2: number,
  dir: 'asc' | 'desc',
): void {
  const order: number[] = []
  for (let r = r1; r <= r2; r++) order.push(r)
  const key = (r: number): { empty: boolean; num: boolean; v: number; s: string } => {
    const v = sheet.cells[cellKey(r, c1)]?.v
    if (v === undefined || v === null || v === '') return { empty: true, num: false, v: 0, s: '' }
    if (typeof v === 'number') return { empty: false, num: true, v, s: '' }
    return { empty: false, num: false, v: 0, s: String(v).toLowerCase() }
  }
  order.sort((a, b) => {
    const ka = key(a)
    const kb = key(b)
    if (ka.empty !== kb.empty) return ka.empty ? 1 : -1 // 空值恒排末尾（不因升降序翻转）
    // 不写初始值:下方三选一必定赋值。
    let cmp: number
    if (ka.num && kb.num) cmp = ka.v - kb.v
    else if (ka.num !== kb.num) cmp = ka.num ? -1 : 1
    else cmp = ka.s < kb.s ? -1 : ka.s > kb.s ? 1 : 0
    return dir === 'asc' ? cmp : -cmp
  })
  const next: Record<string, SxlCell> = {}
  // 先复制选区外的单元格，再按新顺序写入选区行
  for (const [k, cell] of Object.entries(sheet.cells)) {
    const p = parseCellKey(k)
    if (!p || (p.r >= r1 && p.r <= r2 && p.c >= c1 && p.c <= c2)) continue
    next[k] = cell
  }
  order.forEach((src, i) => {
    for (let c = c1; c <= c2; c++) {
      const cell = sheet.cells[cellKey(src, c)]
      if (cell) next[cellKey(r1 + i, c)] = cell
    }
  })
  sheet.cells = next
}
