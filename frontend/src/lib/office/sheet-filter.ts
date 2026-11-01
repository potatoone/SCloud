/**
 * sxl 自动筛选（纯函数层）。
 *
 * 编辑器只负责把 computeFilterHiddenRows 的结果落到 rowHeights（尺寸 0 = 隐藏），
 * 以及把 uniqueFilterValues 喂给列头漏斗面板；本模块不含任何 DOM / 编辑器状态。
 */
import type { SxlAutoFilter, SxlFilterCriteria, SxlSheet } from './sheet-core'
import { a1ToRC, rcToA1 } from './sheet-core'
import { toNumberOrNull } from './sheet-formula'

// ============================================================
// 自动筛选（纯函数层；编辑器只负责把结果落到 rowHeights）
// ============================================================

/** 筛选区 → 0 基矩形（ref 非法返回 null） */
export function filterRange(
  f: SxlAutoFilter | undefined | null,
): { r1: number; c1: number; r2: number; c2: number } | null {
  if (!f?.ref) return null
  const [a, b] = f.ref.split(':')
  const s = a ? a1ToRC(a) : null
  const e = b ? a1ToRC(b) : s
  if (!s || !e) return null
  return {
    r1: Math.min(s.r, e.r),
    c1: Math.min(s.c, e.c),
    r2: Math.max(s.r, e.r),
    c2: Math.max(s.c, e.c),
  }
}

/** 筛选比较用的值：raw = 原始值（数值/文本条件），text = 显示文本（值列表勾选） */
export interface FilterValue {
  raw: string | number | boolean | null
  text: string
}

/** 值 → 文本（宽松；布尔按 Excel 的 TRUE/FALSE） */
function filterText(v: string | number | boolean | null): string {
  if (v === null || v === undefined) return ''
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE'
  return String(v)
}

/**
 * 单个值是否满足条件（条件缺省 → 通过）。
 * 值列表按**显示文本**比对（UI 里勾的就是显示文本，含 numFmt 后的样子）；
 * 文本 / 数值条件按原始值比对（非数值单元格不满足任何数值条件，Excel 同）。
 */
export function matchFilter(
  criteria: SxlFilterCriteria | undefined | null,
  cell: FilterValue | null,
): boolean {
  if (!criteria) return true
  const raw = cell?.raw ?? null
  const text = cell?.text ?? filterText(raw)
  const lower = text.toLowerCase()
  if (criteria.kind === 'values') {
    if (!criteria.values.length) return true
    return criteria.values.includes(text)
  }
  if (criteria.kind === 'text') {
    const needle = (criteria.value ?? '').toLowerCase()
    switch (criteria.op) {
      case 'contains':
        return lower.includes(needle)
      case 'notContains':
        return !lower.includes(needle)
      case 'equals':
        return lower === needle
      case 'notEquals':
        return lower !== needle
      case 'beginsWith':
        return lower.startsWith(needle)
      case 'endsWith':
        return lower.endsWith(needle)
      case 'empty':
        return text === ''
      case 'notEmpty':
        return text !== ''
      default:
        return true
    }
  }
  const n = toNumberOrNull(raw)
  if (n === null) return false
  const a = criteria.value
  const b = criteria.value2
  switch (criteria.op) {
    case 'eq':
      return a !== undefined && n === a
    case 'ne':
      return a !== undefined && n !== a
    case 'gt':
      return a !== undefined && n > a
    case 'ge':
      return a !== undefined && n >= a
    case 'lt':
      return a !== undefined && n < a
    case 'le':
      return a !== undefined && n <= a
    case 'between': {
      if (a === undefined || b === undefined) return true
      return n >= Math.min(a, b) && n <= Math.max(a, b)
    }
    default:
      return true
  }
}

/**
 * 算出应被筛选隐藏的行（0 基）。
 * 首行是表头不参与判定；任一条件列不通过即隐藏（列之间是 AND，Excel 同）。
 */
export function computeFilterHiddenRows(
  range: { r1: number; c1: number; r2: number; c2: number },
  criteria: Record<string, SxlFilterCriteria> | undefined,
  getValue: (r: number, c: number) => FilterValue | null,
): number[] {
  const cols = Object.keys(criteria ?? {})
    .map((k) => Number(k))
    .filter((c) => Number.isInteger(c) && c >= range.c1 && c <= range.c2)
  if (!cols.length) return []
  const hidden: number[] = []
  for (let r = range.r1 + 1; r <= range.r2; r++) {
    if (!cols.every((c) => matchFilter(criteria?.[String(c)], getValue(r, c)))) hidden.push(r)
  }
  return hidden
}

/** 一列的去重显示值（按文本序，带出现次数）—— 值列表勾选面板用 */
export function uniqueFilterValues(
  range: { r1: number; c1: number; r2: number; c2: number },
  col: number,
  getValue: (r: number, c: number) => FilterValue | null,
): { text: string; count: number }[] {
  const seen = new Map<string, number>()
  for (let r = range.r1 + 1; r <= range.r2; r++) {
    const text = getValue(r, col)?.text ?? ''
    seen.set(text, (seen.get(text) ?? 0) + 1)
  }
  return Array.from(seen, ([text, count]) => ({ text, count })).sort((x, y) =>
    x.text.localeCompare(y.text, undefined, { numeric: true }),
  )
}

/** 行号列表按映射平移 / 置换（null = 该项已被删除；去重 + 排序；空 → undefined） */
function remapRowList(
  list: number[] | undefined,
  map: (n: number) => number | null,
): number[] | undefined {
  if (!list?.length) return undefined
  const out: number[] = []
  for (const n of list) {
    const m = map(n)
    if (m !== null) out.push(m)
  }
  const uniq = Array.from(new Set(out)).sort((a, b) => a - b)
  return uniq.length ? uniq : undefined
}

/**
 * 增删行 / 列后平移筛选区。
 * 删除时落在 [at, at+count) 内的下标必须**丢弃**（返回 null）——原地保留会让记录
 * 指向移位顶上来的另一行，隐藏的就不是原来那行了。
 */
export function shiftAutoFilter(sheet: SxlSheet, axis: 'row' | 'col', at: number, delta: number): void {
  const f = sheet.autoFilter
  const r = filterRange(f)
  if (!f || !r) return
  const mapOne = (n: number): number | null => {
    if (delta > 0) return n >= at ? n + delta : n
    if (n < at) return n
    if (n >= at - delta) return n + delta
    return null
  }
  /** 边界不允许被"删掉"：塌到删除点（顶上来的那一行 / 列） */
  const clamp = (n: number): number => mapOne(n) ?? at
  const nr1 = axis === 'row' ? clamp(r.r1) : r.r1
  const nr2 = axis === 'row' ? Math.max(nr1, clamp(r.r2)) : r.r2
  const nc1 = axis === 'col' ? clamp(r.c1) : r.c1
  const nc2 = axis === 'col' ? Math.max(nc1, clamp(r.c2)) : r.c2
  f.ref = `${rcToA1(nr1, nc1)}:${rcToA1(nr2, nc2)}`
  if (axis === 'row') {
    f.hiddenRows = remapRowList(f.hiddenRows, mapOne)
    f.manualHiddenRows = remapRowList(f.manualHiddenRows, mapOne)
    // 区间塌成单行（表头被删 / 只剩表头）→ 条件失效，避免把数据行当表头
    if (nr2 <= nr1) f.criteria = {}
    return
  }
  const next: Record<string, SxlFilterCriteria> = {}
  for (const [k, v] of Object.entries(f.criteria ?? {})) {
    const c = Number(k)
    if (!Number.isInteger(c)) continue
    const nc = mapOne(c)
    if (nc !== null && nc >= nc1 && nc <= nc2) next[String(nc)] = v
  }
  f.criteria = next
}

/** 行 / 列移动后重映射（行 → 隐藏记录；列 → 条件列号） */
export function remapAutoFilterBy(sheet: SxlSheet, axis: 'row' | 'col', map: (n: number) => number): void {
  const f = sheet.autoFilter
  if (!f) return
  if (axis === 'row') {
    f.hiddenRows = remapRowList(f.hiddenRows, map)
    f.manualHiddenRows = remapRowList(f.manualHiddenRows, map)
    return
  }
  const next: Record<string, SxlFilterCriteria> = {}
  for (const [k, v] of Object.entries(f.criteria ?? {})) {
    const c = Number(k)
    if (Number.isInteger(c)) next[String(map(c))] = v
  }
  f.criteria = next
}

