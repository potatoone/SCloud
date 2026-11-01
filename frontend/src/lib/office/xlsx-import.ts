/**
 * xlsx → sxl 导入器（SheetJS CE）。
 *
 * 保留：多工作表、单元格值、公式字符串（原样保留，求值由 sxl 引擎按子集
 * 进行，超出子集的公式显示缓存值/#NAME?）、基本样式（加粗/斜体/下划线/
 * 对齐/底色/字色/字号/垂直对齐/自动换行，CE 读取尽力而为）、合并区域、列宽、
 * 数字格式（百分比/小数位/千分位/货币/日期/时间/文本）。
 *
 * 丢失清单（转换弹窗展示）：图片/图表（SheetJS CE 不读取媒体部件，
 * 通过 zip 目录探测计数）、超出模型尺寸的截断部分。
 */
import JSZip from 'jszip'
import * as XLSX from 'xlsx'
import { limits } from '@/lib/limits'
import type { LostFeature } from './types'
import {
  cellKey,
  type SxlAutoFilter,
  type SxlBorderStyle,
  type SxlCell,
  type SxlCellBorder,
  type SxlDoc,
  type SxlSheet,
  type SxlCellStyle,
} from './sheet-model'

export interface XlsxImportResult {
  doc: SxlDoc
  lost: LostFeature[]
}

/** 丢失项 i18n key */
const LOST_IMAGE = 'office.lost.image'
const LOST_SHAPE = 'office.lost.shape'
const LOST_TRUNCATED = 'office.lost.truncated'
const LOST_FILTER = 'office.lost.filter'

/**
 * zip 探测媒体部件与筛选条件（SheetJS 不读图片/图表，也不给筛选条件）。
 * 筛选条件只能从工作表 XML 里发现：SheetJS 的 `!autofilter` 只有 ref。
 * 标签颜色同理：CE 不解析 xlsx 的 `<tabColor>`，这里从 workbook.xml 抠一遍。
 */
async function countMedia(
  data: ArrayBuffer,
): Promise<{
  images: number
  charts: number
  filterCriteria: number
  /** 按工作表顺序的标签色（#RRGGBB）；无 = undefined */
  tabColors: (string | undefined)[]
}> {
  try {
    const zip = await JSZip.loadAsync(data)
    let images = 0
    let charts = 0
    let filterCriteria = 0
    const sheetParts: string[] = []
    zip.forEach((path) => {
      if (path.startsWith('xl/media/')) images++
      if (path.startsWith('xl/charts/') && path.endsWith('.xml')) charts++
      if (/^xl\/worksheets\/.+\.xml$/.test(path)) sheetParts.push(path)
    })
    for (const path of sheetParts) {
      const xml = await zip.file(path)?.async('string')
      if (xml && /<(?:[A-Za-z]+:)?(?:filterColumn|customFilters)\b/.test(xml)) filterCriteria++
    }
    // 标签色：<sheet>…<sheetPr><tabColor rgb="FFRRGGBB"/></sheetPr>…</sheet>
    const tabColors: (string | undefined)[] = []
    const wbXml = await zip.file('xl/workbook.xml')?.async('string')
    if (wbXml) {
      const sheetTags = wbXml.match(/<sheet\b[^>]*?(?:\/>|>[\s\S]*?<\/sheet>)/g) ?? []
      for (const tag of sheetTags) {
        const m = /<tabColor\b[^>]*rgb="([0-9A-Fa-f]{6,8})"/.exec(tag)
        tabColors.push(m ? `#${m[1]!.slice(-6).toUpperCase()}` : undefined)
      }
    }
    return { images, charts, filterCriteria, tabColors }
  } catch {
    return { images: 0, charts: 0, filterCriteria: 0, tabColors: [] }
  }
}

/** SheetJS 边框线型 → sxl 线型（SheetJS 有双线/粗虚线等，映射到最接近的一档） */
const BORDER_STYLE_FROM_XLSX: Record<string, SxlBorderStyle> = {
  thin: 'thin',
  hair: 'thin',
  medium: 'medium',
  thick: 'thick',
  double: 'double',
  dashed: 'dashed',
  mediumDashed: 'dashed',
  dashDot: 'dashed',
  mediumDashDot: 'dashed',
  dashDotDot: 'dashed',
  mediumDashDotDot: 'dashed',
  slantDashDot: 'dashed',
  dotted: 'dotted',
}

/** SheetJS 样式对象 → sxl 样式（CE 尽力提取，读不到则省略） */
function styleFromXlsx(s: unknown): SxlCellStyle | undefined {
  const st = s as
    | {
        font?: { bold?: boolean; italic?: boolean; underline?: boolean; sz?: number; color?: { rgb?: string } }
        alignment?: { horizontal?: string; vertical?: string; wrapText?: boolean; indent?: number }
        fill?: { fgColor?: { rgb?: string } }
        border?: {
          top?: { style?: string; color?: { rgb?: string } }
          right?: { style?: string; color?: { rgb?: string } }
          bottom?: { style?: string; color?: { rgb?: string } }
          left?: { style?: string; color?: { rgb?: string } }
        }
      }
    | undefined
  if (!st) return undefined
  const out: SxlCellStyle = {}
  if (st.font?.bold) out.bold = true
  if (st.font?.italic) out.italic = true
  if (st.font?.underline) out.underline = true
  // 字号：SheetJS 给 pt，模型用 px（1pt ≈ 4/3 px）
  if (typeof st.font?.sz === 'number' && st.font.sz > 0) out.fontSize = Math.round((st.font.sz * 4) / 3)
  const align = st.alignment?.horizontal
  if (align === 'left' || align === 'center' || align === 'right') out.align = align
  // 两端对齐 / 分散对齐（OOXML 里就是这两个词，一一对应）
  else if (align === 'justify') out.align = 'justify'
  else if (align === 'distributed') out.align = 'distributed'
  // 缩进：OOXML 按"字符数"给，模型同样按级别存
  const indent = st.alignment?.indent
  if (typeof indent === 'number' && indent > 0) out.indent = Math.round(indent)
  const vertical = st.alignment?.vertical
  if (vertical === 'top' || vertical === 'center' || vertical === 'bottom') {
    out.valign = vertical === 'center' ? 'middle' : vertical
  }
  if (st.alignment?.wrapText) out.wrap = true
  // ARGB(8 位) → RGB(6 位)
  const rgb = (v?: string): string | undefined => {
    if (!v) return undefined
    const s6 = v.length === 8 ? v.slice(2) : v
    return /^[0-9A-Fa-f]{6}$/.test(s6) ? `#${s6.toUpperCase()}` : undefined
  }
  const bg = rgb(st.fill?.fgColor?.rgb)
  if (bg && bg !== '#000000') out.bg = bg
  const color = rgb(st.font?.color?.rgb)
  if (color && color !== '#000000') out.color = color
  // 边框：四条边独立开关；线型/颜色为四边共享，取出现的第一条边
  const edge = (e?: { style?: string; color?: { rgb?: string } }): { style?: SxlBorderStyle; color?: string } | null => {
    if (!e) return null
    const style = e.style ? BORDER_STYLE_FROM_XLSX[e.style] : undefined
    const c = rgb(e.color?.rgb)
    return { style, color: c && c !== '#000000' ? c : undefined }
  }
  const bt = edge(st.border?.top)
  const bb = edge(st.border?.bottom)
  const bl = edge(st.border?.left)
  const br = edge(st.border?.right)
  if (bt || bb || bl || br) {
    const border: SxlCellBorder = {}
    if (bt) border.top = true
    if (bb) border.bottom = true
    if (bl) border.left = true
    if (br) border.right = true
    const first = bt ?? bb ?? bl ?? br
    if (first?.style) border.style = first.style
    if (first?.color) border.color = first.color
    out.border = border
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/** Excel 数字格式串（cell.z）→ sxl numFmt（识不出的返回 undefined = general） */
function numFmtFromXlsx(z: string | number | undefined): SxlCellStyle['numFmt'] | undefined {
  const fmt = z === undefined || z === null ? undefined : String(z)
  if (!fmt || fmt === 'General') return undefined
  if (fmt.includes('%')) return 'percent'
  if (fmt === '@') return 'text'
  const lower = fmt.toLowerCase()
  const hasDate = /y/.test(lower) || /d/.test(lower)
  const hasTime = /h/.test(lower) || /s/.test(lower)
  const hasColon = lower.includes(':')
  // 纯时间（h:mm / h:mm:ss）；日期（含 y/d 且无冒号）；日期时间取 date（显示日期部分）
  if (hasColon && hasTime && !hasDate) return 'time'
  if (hasDate && !hasColon) return 'date'
  if (/[$¥€]/.test(fmt)) return 'currency'
  const dec = fmt.match(/\.(0+)/)?.[1]?.length ?? 0
  // 千分位：两位小数按 thousands（与 sxl 的 thousands 口径一致），否则退化为小数位
  if (fmt.includes(',')) return dec >= 2 ? 'thousands' : dec === 1 ? 'decimal1' : 'decimal0'
  if (fmt.includes('.')) return dec >= 2 ? 'decimal2' : 'decimal1'
  return undefined
}

/** SheetJS 单元格 → sxl 单元格 */
function cellFromXlsx(cell: XLSX.CellObject | undefined): SxlCell | null {
  if (!cell || (cell.t === 'z' && cell.f === undefined)) return null
  const out: SxlCell = {}
  // 公式原样保留（去掉前导 =）
  if (cell.f) out.f = cell.f.replace(/^=/, '')
  // 值：优先缓存值（公式结果由 SheetJS 读出），错误值原样为字符串
  switch (cell.t) {
    case 'n':
      out.v = typeof cell.v === 'number' ? cell.v : Number(cell.v)
      break
    case 'b':
      out.v = cell.v === true
      break
    case 'd':
      out.v = cell.v instanceof Date ? cell.v.toISOString().slice(0, 10) : String(cell.v ?? '')
      break
    case 'e':
      out.v = String(cell.w ?? cell.v ?? '#VALUE!')
      break
    default:
      out.v = cell.v === undefined ? null : String(cell.v)
  }
  const style = styleFromXlsx(cell.s)
  if (style) out.s = style
  // 数字格式（百分比/小数位/千分位/货币/日期/时间/文本）：只对数值格生效
  if (cell.t === 'n') {
    const fmt = numFmtFromXlsx(cell.z)
    if (fmt) out.s = { ...(out.s ?? {}), numFmt: fmt }
  }
  if (out.v === null && !out.f) return null
  return out
}

/**
 * 导入 xlsx → sxl 文档与丢失清单。
 * 一次解析同时产出内容与扫描结果（转换弹窗的预扫描共用）。
 */
export async function importXlsx(data: ArrayBuffer): Promise<XlsxImportResult> {
  const wb = XLSX.read(new Uint8Array(data), {
    type: 'array',
    cellFormula: true,
    cellStyles: true,
    cellNF: true,
    sheetStubs: true,
  })

  const lost = new Map<string, number>()
  const addLost = (key: string, count = 1): void => {
    lost.set(key, (lost.get(key) ?? 0) + count)
  }
  const { images, charts, filterCriteria, tabColors } = await countMedia(data)
  if (images > 0) addLost(LOST_IMAGE, images)
  if (charts > 0) addLost(LOST_SHAPE, charts)
  // 筛选条件读不回来（SheetJS 的 !autofilter 只有 ref）→ 明确进丢失清单
  if (filterCriteria > 0) addLost(LOST_FILTER, filterCriteria)

  const maxRows = limits.xlsxImportRows
  const maxCols = limits.xlsxImportCols
  const sheets: SxlSheet[] = []
  for (const [sheetIndex, name] of wb.SheetNames.entries()) {
    const ws = wb.Sheets[name]
    if (!ws) continue
    const ref = ws['!ref'] ?? 'A1'
    const range = XLSX.utils.decode_range(ref)
    const rows = Math.min(range.e.r + 1, maxRows)
    const cols = Math.min(range.e.c + 1, maxCols)
    if (range.e.r + 1 > maxRows || range.e.c + 1 > maxCols) addLost(LOST_TRUNCATED)

    const cells: Record<string, SxlCell> = {}
    for (let r = 0; r <= Math.min(range.e.r, maxRows - 1); r++) {
      for (let c = 0; c <= Math.min(range.e.c, maxCols - 1); c++) {
        const addr = XLSX.utils.encode_cell({ r, c })
        const cell = cellFromXlsx(ws[addr] as XLSX.CellObject | undefined)
        if (cell) cells[cellKey(r, c)] = cell
      }
    }

    // 合并区域 → A1 记法
    const merges: string[] = []
    for (const m of (ws['!merges'] ?? []) as { s: { r: number; c: number }; e: { r: number; c: number } }[]) {
      merges.push(`${XLSX.utils.encode_cell(m.s)}:${XLSX.utils.encode_cell(m.e)}`)
      // 自研模型口径：合并区内只有锚点存值，被覆盖格一律清掉。
      // 否则这些值在编辑器里不可见，却会在取消合并 / 统计 / 导出时突然冒出来。
      for (let r = m.s.r; r <= m.e.r; r++) {
        for (let c = m.s.c; c <= m.e.c; c++) {
          if (r === m.s.r && c === m.s.c) continue
          delete cells[cellKey(r, c)]
        }
      }
    }

    // 列宽 / 行高（wpx / hpx = 像素）；hidden 在模型里以尺寸 0 表达
    const colWidths: Record<string, number> = {}
    const wsCols = (ws['!cols'] ?? []) as { wpx?: number; hidden?: boolean }[]
    wsCols.forEach((col, c) => {
      if (c >= maxCols || !col) return
      if (col.hidden) colWidths[String(c)] = 0
      else if (col.wpx) colWidths[String(c)] = Math.round(col.wpx)
    })
    const rowHeights: Record<string, number> = {}
    const wsRows = (ws['!rows'] ?? []) as { hpx?: number; hidden?: boolean }[]
    wsRows.forEach((row, r) => {
      if (r >= maxRows || !row) return
      if (row.hidden) rowHeights[String(r)] = 0
      else if (row.hpx) rowHeights[String(r)] = Math.round(row.hpx)
    })

    // 自动筛选区：SheetJS 只给 ref。条件读不回来，但区域内已隐藏的行要记成
    // "手工隐藏"——否则之后重算筛选时会把它们当作筛选隐藏放出来。
    const afRef = (ws['!autofilter'] as { ref?: string } | undefined)?.ref
    let autoFilter: SxlAutoFilter | undefined
    if (afRef) {
      const afr = XLSX.utils.decode_range(afRef)
      const manual: number[] = []
      for (let r = afr.s.r; r <= afr.e.r; r++) if (rowHeights[String(r)] === 0) manual.push(r)
      autoFilter = { ref: afRef, ...(manual.length ? { manualHiddenRows: manual } : {}) }
    }

    // 工作表级状态：SheetJS 解析 state="hidden" → Workbook.Sheets[i].Hidden；颜色自读
    const meta = wb.Workbook?.Sheets?.[sheetIndex]
    sheets.push({
      name,
      rows,
      cols,
      cells,
      ...(merges.length ? { merges } : {}),
      ...(Object.keys(colWidths).length ? { colWidths } : {}),
      ...(Object.keys(rowHeights).length ? { rowHeights } : {}),
      ...(autoFilter ? { autoFilter } : {}),
      ...(meta?.Hidden ? { hidden: true } : {}),
      ...(tabColors[sheetIndex] ? { color: tabColors[sheetIndex]! } : {}),
    })
  }

  if (sheets.length === 0) {
    sheets.push({ name: 'Sheet1', rows: 50, cols: 26, cells: {} })
  }

  // 打开时落在第一张可见表上（否则会停在一张标签栏里看不到的表）
  return {
    doc: { format: 'sxl', version: 1, sheets, active: Math.max(0, sheets.findIndex((s) => !s.hidden)) },
    lost: [...lost].map(([key, count]) => ({ key, count })),
  }
}

/** 转换弹窗预扫描：仅返回丢失清单（与导入共用同一遍历） */
export async function scanXlsx(data: ArrayBuffer): Promise<LostFeature[]> {
  return (await importXlsx(data)).lost
}
