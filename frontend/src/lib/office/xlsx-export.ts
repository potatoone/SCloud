/**
 * sxl → xlsx 导出（SheetJS CE）。
 *
 * 导出：工作表名、值（含公式求值结果作为缓存值）、公式字符串、
 * 合并区域、列宽。样式导出为 SheetJS CE 的有限写入（加粗/斜体等尽力写入）。
 * 工作表隐藏走 SheetJS 原生（`state="hidden"`）；标签颜色 CE 不写，写盘后用
 * JSZip 补一次 `<tabColor>`（见 applyTabColors）。
 */
import JSZip from 'jszip'
import * as XLSX from 'xlsx'
import { cellKey, colToLetters, createSheetEvaluator, type SxlDoc, type SxlSheet } from './sheet-model'

const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'

/**
 * 给 xlsx 的工作表补标签颜色。
 *
 * SheetJS 社区版只在解析时识别标签色，写盘时不输出 —— 所以在 `XLSX.write` 之后
 * 用 JSZip 改一次 `xl/workbook.xml`：给有颜色的 `<sheet/>` 补
 * `<sheetPr><tabColor rgb="FFRRGGBB"/></sheetPr>`。
 * 注意 CT_Sheet 的 sequence 要求 sheetPr 是 `<sheet>` 的**第一个**子元素。
 */
async function applyTabColors(blob: Blob, doc: SxlDoc): Promise<Blob> {
  const zip = await JSZip.loadAsync(await blob.arrayBuffer())
  const file = zip.file('xl/workbook.xml')
  if (!file) return blob
  let xml = await file.async('string')
  // SheetJS 写出的 <sheet> 一律自闭合；顺序与 doc.sheets 一致（book_append_sheet 顺序）
  let idx = -1
  xml = xml.replace(/<sheet\b[^>]*\/>/g, (tag) => {
    idx++
    const color = doc.sheets[idx]?.color
    if (!color) return tag
    const rgb = `FF${color.replace('#', '').toUpperCase()}`
    return `${tag.slice(0, -2)}><sheetPr><tabColor rgb="${rgb}"/></sheetPr></sheet>`
  })
  zip.file('xl/workbook.xml', xml)
  return zip.generateAsync({ type: 'blob', mimeType: XLSX_MIME })
}

/** sxl 样式 → SheetJS 单元格样式（CE 写入支持的子集） */
function styleToXlsx(s: SxlSheet['cells'][string]['s']): object | undefined {
  if (!s) return undefined
  const out: Record<string, unknown> = {}
  const font: Record<string, unknown> = {}
  if (s.bold) font.bold = true
  if (s.italic) font.italic = true
  if (s.underline) font.underline = true
  if (s.color) font.color = { rgb: s.color.replace('#', '') }
  if (Object.keys(font).length) out.font = font
  // 横向对齐（含 justify / distributed）与缩进级别
  if (s.align || s.indent) {
    out.alignment = {
      ...(s.align ? { horizontal: s.align } : {}),
      ...(s.indent ? { indent: s.indent } : {}),
    }
  }
  if (s.bg) out.fill = { patternType: 'solid', fgColor: { rgb: s.bg.replace('#', '') } }
  if (s.border) {
    const b: Record<string, unknown> = {}
    // 线型与 SheetJS 同名（thin/medium/thick/dashed/dotted）；颜色 #RRGGBB → ARGB
    const style = s.border.style ?? 'thin'
    const rgb = (s.border.color ?? '#000000').replace('#', '')
    const edge = { style, color: { rgb: `FF${rgb}` } }
    if (s.border.top) b.top = edge
    if (s.border.bottom) b.bottom = edge
    if (s.border.left) b.left = edge
    if (s.border.right) b.right = edge
    if (Object.keys(b).length) out.border = b
  }
  return Object.keys(out).length ? out : undefined
}

/** 构建 xlsx 导出 Blob（调用方负责下载/上传） */
export async function exportSxlToXlsx(doc: SxlDoc): Promise<Blob> {
  const wb = XLSX.utils.book_new()
  /** 工作表级元数据（隐藏态）：SheetJS 从 wb.Workbook.Sheets 读，写 state="hidden" */
  const sheetMeta: { name: string; Hidden?: 0 | 1 | 2 }[] = []
  for (const sheet of doc.sheets) {
    const ws: XLSX.WorkSheet = {}
    const evaluator = createSheetEvaluator(doc, sheet)

    let maxR = 0
    let maxC = 0
    for (const key of Object.keys(sheet.cells)) {
      const [rs, cs] = key.split(':')
      const r = Number(rs)
      const c = Number(cs)
      if (r > maxR) maxR = r
      if (c > maxC) maxC = c
    }
    // 合并区可能延伸到没有数据的格（如只有 A1 有值却合并 A1:B5）：
    // !ref 必须覆盖合并右下角，否则 !merges 落在范围之外，Excel 视为无效合并区
    for (const m of sheet.merges ?? []) {
      const end = m.split(':')[1]
      if (!end) continue
      const cell = XLSX.utils.decode_cell(end)
      if (cell.r > maxR) maxR = cell.r
      if (cell.c > maxC) maxC = cell.c
    }
    const range = { s: { r: 0, c: 0 }, e: { r: maxR, c: maxC } }

    for (const [key, cell] of Object.entries(sheet.cells)) {
      const [rs, cs] = key.split(':')
      const r = Number(rs)
      const c = Number(cs)
      const addr = `${colToLetters(c)}${r + 1}`
      const entry: XLSX.CellObject = { t: 's', v: '' }
      if (cell.f) {
        entry.f = cell.f
        // 求值结果写为缓存值（公式子集内），错误/未知函数以文本呈现
        const v = evaluator.value(r, c)
        if (typeof v === 'number') {
          entry.t = 'n'
          entry.v = v
        } else if (typeof v === 'boolean') {
          entry.t = 'b'
          entry.v = v
        } else {
          entry.t = 's'
          entry.v = String(v ?? '')
        }
      } else if (typeof cell.v === 'number') {
        entry.t = 'n'
        entry.v = cell.v
      } else if (typeof cell.v === 'boolean') {
        entry.t = 'b'
        entry.v = cell.v
      } else if (cell.v !== null && cell.v !== undefined && cell.v !== '') {
        entry.t = 's'
        entry.v = String(cell.v)
      } else if (!cell.s || !Object.keys(cell.s).length) {
        continue // 空单元格且无样式不写
      }
      // 走到这里：有样式（边框/底色等）但无值的单元格，entry 保持 t:'s'/v:''，写带样式的空格
      if (entry.t === 'n') {
        if (cell.s?.numFmt === 'percent') entry.z = '0%'
        else if (cell.s?.numFmt === 'thousands') entry.z = '#,##0.00'
        else if (cell.s?.numFmt === 'currency') entry.z = '"¥"#,##0.00'
      }
      const style = styleToXlsx(cell.s)
      if (style) entry.s = style as XLSX.CellObject['s']
      ws[addr] = entry
    }

    ws['!ref'] = XLSX.utils.encode_range(range)
    if (sheet.merges?.length) {
      ws['!merges'] = sheet.merges.map((m) => {
        const [a, b] = m.split(':')
        return { s: XLSX.utils.decode_cell(a!), e: XLSX.utils.decode_cell(b!) }
      })
    }
    // 列宽 / 行高：尺寸 0 在模型里表示"隐藏"（Excel 同口径）→ 写 hidden 而不是 wpx:0
    if (sheet.colWidths) {
      const cols: { wpx?: number; hidden?: boolean }[] = []
      for (const [cs, w] of Object.entries(sheet.colWidths)) {
        cols[Number(cs)] = w === 0 ? { hidden: true } : { wpx: w }
      }
      ws['!cols'] = cols
    }
    if (sheet.rowHeights) {
      const rows: { hpx?: number; hidden?: boolean }[] = []
      for (const [rs, h] of Object.entries(sheet.rowHeights)) {
        rows[Number(rs)] = h === 0 ? { hidden: true } : { hpx: h }
      }
      ws['!rows'] = rows
    }
    // 自动筛选：SheetJS 只写 ref（条件走自定义 XML，社区版不支持）。
    // 被筛选隐藏的行已经作为 hidden 写在上面的 !rows 里，Excel 打开后看到的就是同一效果。
    if (sheet.autoFilter?.ref) ws['!autofilter'] = { ref: sheet.autoFilter.ref }
    // 空表兜底：至少 A1 占位，避免 SheetJS 报无效范围
    if (!sheet.cells[cellKey(0, 0)] && maxR === 0 && maxC === 0) {
      ws['!ref'] = 'A1'
      ws.A1 = { t: 's', v: '' }
    }
    XLSX.utils.book_append_sheet(wb, ws, sheet.name.slice(0, 31))
    sheetMeta.push({
      name: sheet.name.slice(0, 31),
      ...(sheet.hidden ? { Hidden: 1 as const } : {}),
    })
  }
  if (sheetMeta.some((m) => m.Hidden)) wb.Workbook = { Sheets: sheetMeta }

  const out = XLSX.write(wb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer
  const blob = new Blob([out], { type: XLSX_MIME })
  // 标签颜色 SheetJS CE 不写：有颜色时后处理一次 workbook.xml
  return doc.sheets.some((s) => s.color) ? applyTabColors(blob, doc) : blob
}
