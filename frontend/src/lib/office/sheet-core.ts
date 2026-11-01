/**
 * sxl（SCloud 表格）数据模型与公式求值引擎。
 *
 * content.json 形状（SheetJSON）：sheets 数组，每表 cells 以 "r:c"（0 基）
 * 索引，单元格 = { v 值, f 公式（不带 =）, s 样式 }；merges 为 A1 记法合并区。
 *
 * 公式子集：四则与幂/百分号、比较、& 连接、单元格与范围引用（A1:B2）、
 * 聚合与常用函数（SUM/AVERAGE/COUNT/MIN/MAX/IF/ROUND/ABS/CONCAT/LEN/…）。
 * 错误值以 '#' 开头字符串表达（#DIV/0! #VALUE! #NAME? #REF! #CYCLE!），
 * 与 Excel 行为一致地在运算中传播。求值带缓存与循环检测。
 */

// ============================================================
// 数据模型
// ============================================================

/** 单元格样式（内联对象；M3 样式子集） */
export interface SxlCellStyle {
  bold?: boolean
  italic?: boolean
  underline?: boolean
  /**
   * 横向对齐：
   * - justify（两端对齐）= 多行时除末行外撑满整格，单行也撑
   * - distributed（分散对齐）= 每一行都撑满（含末行 / 单行）
   */
  align?: 'left' | 'center' | 'right' | 'justify' | 'distributed'
  /** 缩进级别（0/1/2…；每级 = 一个缩进单位，方向随对齐：左对齐从左缩、右对齐从右缩） */
  indent?: number
  /** 背景色 #RRGGBB */
  bg?: string
  /** 字色 #RRGGBB */
  color?: string
  /**
   * 数字显示格式：percent = 0.5 → 50%；thousands = 千分位两位小数；
   * currency = 货币（¥ 千分位）；decimal0/1/2 = 固定小数位；
   * date / time = 日期时间（支持 Excel 序列号与 ISO 文本）；text = 按文本显示。
   * 缺省 general 按原始值显示（并消除浮点噪声）。
   */
  numFmt?:
    | 'percent'
    | 'thousands'
    | 'currency'
    | 'decimal0'
    | 'decimal1'
    | 'decimal2'
    | 'date'
    | 'time'
    | 'text'
  /** 自动换行（关闭时单行显示并裁切，与 Excel 一致） */
  wrap?: boolean
  /** 字号（px；缺省 13，跟随网格默认字体） */
  fontSize?: number
  /** 垂直对齐（缺省 bottom，与 Excel 一致） */
  valign?: 'top' | 'middle' | 'bottom'
  /** 单元格边框（四条边独立开关 + 共享线型/颜色）；全缺省 = 无边框 */
  border?: SxlCellBorder
}

/** 边框线型：thin 细实线 / medium 中实线 / thick 粗实线 / dashed 虚线 / dotted 点线 / double 双线 */
export type SxlBorderStyle = 'thin' | 'medium' | 'thick' | 'dashed' | 'dotted' | 'double'

/** 单元格边框：四条边独立开关，线型/颜色四条边共享 */
export interface SxlCellBorder {
  top?: boolean
  right?: boolean
  bottom?: boolean
  left?: boolean
  /** 线型（缺省 thin） */
  style?: SxlBorderStyle
  /** 颜色 #RRGGBB（缺省 = 黑） */
  color?: string
}

/** 单元格：v 显示值（公式求值结果或字面量），f 公式（不带 =），s 样式 */
export interface SxlCell {
  v?: string | number | boolean | null
  f?: string
  s?: SxlCellStyle
}

export interface SxlSheet {
  name: string
  rows: number
  cols: number
  /** "r:c"（0 基）→ 单元格；稀疏存储 */
  cells: Record<string, SxlCell>
  /** 合并区域（A1 记法，如 "A1:B2"；锚点为左上角） */
  merges?: string[]
  /** 列宽 px（0 基列号 → 宽度） */
  colWidths?: Record<string, number>
  /** 行高 px（0 基行号 → 高度，缺省 26） */
  rowHeights?: Record<string, number>
  /** 冻结窗格：前 rows 行 / 前 cols 列固定（0 = 不冻结；随文件保存） */
  freeze?: { rows: number; cols: number }
  /** 自动筛选（含隐藏行状态）；随文件保存 */
  autoFilter?: SxlAutoFilter
  /** 工作表标签颜色 #RRGGBB（Excel 的 tab color；缺省 = 无颜色） */
  color?: string
  /**
   * 隐藏：标签栏不显示，须"取消隐藏"才可见（Excel 口径，至少保留一张可见表）。
   * 只是渲染层过滤 —— `doc.sheets` 顺序与索引不变，隐藏表仍可被公式引用。
   */
  hidden?: boolean
  /** 保护：禁止改动内容与结构（编辑 / 粘贴 / 样式 / 行列增删 / 合并排序等） */
  protected?: boolean
}

/**
 * 筛选条件：值列表 / 文本 / 数值。
 * 与 OOXML 的对应关系：values ↔ `<filters><filter>`，text/number ↔ `<customFilters>`。
 */
export type SxlFilterCriteria =
  | { kind: 'values'; values: string[] }
  | {
      kind: 'text'
      op:
        | 'contains'
        | 'notContains'
        | 'equals'
        | 'notEquals'
        | 'beginsWith'
        | 'endsWith'
        | 'empty'
        | 'notEmpty'
      value?: string
    }
  | {
      kind: 'number'
      op: 'eq' | 'ne' | 'gt' | 'ge' | 'lt' | 'le' | 'between'
      value?: number
      value2?: number
    }

/**
 * 自动筛选状态。
 *
 * 隐藏口径与手工隐藏共用**尺寸 0**（不引入 hidden 字段）。为了区分"谁隐藏的"，
 * 这里记两份行号：
 * - `hiddenRows`：上次因筛选被隐藏的行 → 重算 / 清除筛选时按它恢复默认行高
 * - `manualHiddenRows`：建立筛选时本来就被手工隐藏的行 → 重算时保持隐藏，不跟用户打架
 */
export interface SxlAutoFilter {
  /** 筛选区（A1 记法，**含表头行**），如 "A1:D20" */
  ref: string
  /** 列号（0 基字符串键）→ 条件；没有条件的列不过滤 */
  criteria?: Record<string, SxlFilterCriteria>
  hiddenRows?: number[]
  manualHiddenRows?: number[]
}

/** sxl content.json */
export interface SxlDoc {
  format: 'sxl'
  version: 1
  sheets: SxlSheet[]
  active?: number
}

/** 新建空白文档 */
export function emptySxlDoc(sheetName = 'Sheet1'): SxlDoc {
  return { format: 'sxl', version: 1, sheets: [{ name: sheetName, rows: 50, cols: 26, cells: {} }] }
}

// ============================================================
// A1 记法 ↔ 0 基坐标
// ============================================================

/** 列号 → A1 列标（0 → A, 25 → Z, 26 → AA） */
export function colToLetters(c: number): string {
  let s = ''
  let n = c
  while (n >= 0) {
    s = String.fromCharCode((n % 26) + 65) + s
    n = Math.floor(n / 26) - 1
  }
  return s
}

/** A1 列标 → 列号（A → 0） */
export function lettersToCol(s: string): number {
  let n = 0
  for (const ch of s.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64)
  return n - 1
}

/** "A1" → { r, c }（0 基；行 1 → 0） */
export function a1ToRC(ref: string): { r: number; c: number } | null {
  const m = /^\$?([A-Za-z]{1,3})\$?([1-9]\d{0,6})$/.exec(ref.trim())
  if (!m) return null
  return { r: Number(m[2]) - 1, c: lettersToCol(m[1]!) }
}

/** { r, c } → "A1"（0 基坐标 → A1 记法） */
export function rcToA1(r: number, c: number): string {
  return `${colToLetters(c)}${r + 1}`
}

/** 单元格 key（cells 存储用） */
export function cellKey(r: number, c: number): string {
  return `${r}:${c}`
}

/** 公式末端的引用 token（A1 或 A1:B3，含 $ 绝对引用） */
const TRAILING_REF_RE = /(\$?[A-Za-z]{1,3}\$?\d{1,7}(?::\$?[A-Za-z]{1,3}\$?\d{1,7})?)$/

/**
 * 引用拾取（Excel 的 point 模式）的插入规则，纯字符串实现。
 *
 * - 有选中内容（selStart ≠ selEnd）→ **替换选区**（进编辑时编辑器会全选，
 *   不这样处理插入点会落在 0 位）；
 * - 否则插到插入点，并**覆盖紧邻在前的那个引用 token**：连点两格是"改引用"，
 *   而不是拼成 `A1B2`；
 * - 函数名不会被吃掉：`=SUM` 后插入得到 `=SUMA1`（宁可拼错也不静默删函数名，
 *   与"覆盖引用"的边界一致 —— 只有 `字母+数字` 形态才算引用）。
 *
 * @returns 新文本与插入后的光标位置
 */
export function insertRefIntoFormula(
  value: string,
  selStart: number,
  selEnd: number,
  ref: string,
): { value: string; caret: number } {
  const start = Math.max(0, Math.min(selStart, value.length))
  const end = Math.max(start, Math.min(selEnd, value.length))
  const m = start === end ? TRAILING_REF_RE.exec(value.slice(0, start)) : null
  const from = m?.[1] ? start - m[1].length : start
  return { value: value.slice(0, from) + ref + value.slice(end), caret: from + ref.length }
}

/**
 * 公式里的 A1 引用按 (dr, dc) 平移（填充柄拖拽 / Ctrl+D 向下填充用）。
 *
 * 刻意不用"全局正则替换"：那样会把 `LOG10(2)` 的函数名、`"A1"` 字符串里的文本
 * 一起改掉。这里按字符扫描，逐段判断：
 * - 双引号内原样透传；
 * - 引用必须**不**紧跟在字母 / 数字 / `_` / `.` 之后（排除函数名与标识符）；
 * - 引用后面紧跟 `(` 视为函数名，跳过；
 * - `$` 绝对引用部分不平移；越界（< 0）时保留原样（交给求值去报 #REF!）。
 */
export function shiftFormulaRefs(src: string, dr: number, dc: number): string {
  if ((dr === 0 && dc === 0) || !src) return src
  let out = ''
  let i = 0
  while (i < src.length) {
    const ch = src[i]!
    if (ch === '"') {
      // 字符串字面量：原样透传（含 "" 转义）
      out += ch
      let j = i + 1
      while (j < src.length) {
        if (src[j] === '"') {
          if (src[j + 1] === '"') {
            out += '""'
            j += 2
            continue
          }
          out += '"'
          j++
          break
        }
        out += src[j]!
        j++
      }
      i = j
      continue
    }
    const m = /^(\$?)([A-Za-z]{1,3})(\$?)([0-9]{1,7})/.exec(src.slice(i))
    const prev = i > 0 ? src[i - 1]! : ''
    const isIdent = /[A-Za-z0-9_.]/.test(prev)
    const followedByParen = src[i + (m?.[0].length ?? 0)] === '('
    if (m && !isIdent && !followedByParen) {
      const [, dollarCol, colStr, dollarRow, rowStr] = m
      const rc = a1ToRC(`${colStr}${rowStr}`)
      if (rc) {
        const nr = dollarRow ? rc.r : rc.r + dr
        const nc = dollarCol ? rc.c : rc.c + dc
        if (nr >= 0 && nc >= 0) {
          out += `${dollarCol}${colToLetters(nc)}${dollarRow}${nr + 1}`
          i += m[0].length
          continue
        }
      }
    }
    out += ch
    i++
  }
  return out
}

/** 单元格值 / 公式复制一份（用于填充与批量写入） */
export function cloneCell(cell: SxlCell | undefined): SxlCell | undefined {
  if (!cell) return undefined
  const out: SxlCell = {}
  if (cell.v !== undefined) out.v = cell.v
  if (cell.f !== undefined) out.f = cell.f
  if (cell.s) {
    out.s = { ...cell.s }
    // border 是嵌套对象，浅拷贝会与源格共享引用；深拷贝一层，避免填充/复制
    // 后原地改动边框时污染源格
    if (cell.s.border) out.s.border = { ...cell.s.border }
  }
  return out
}

// ============================================================
// 结构操作：行列增删 / 移动 / 合并 / 排序
// （编辑器行列菜单共用；cells / merges / 行高列宽同步调整，保证几何始终自洽）
// ============================================================

/** "r:c" key → 坐标（非法 key 返回 null） */
export function parseCellKey(key: string): { r: number; c: number } | null {
  const i = key.indexOf(':')
  if (i <= 0) return null
  const r = Number(key.slice(0, i))
  const c = Number(key.slice(i + 1))
  return Number.isInteger(r) && Number.isInteger(c) ? { r, c } : null
}

/** 稀疏尺寸表（行高 / 列宽）随插入平移、随删除丢弃 */
export function shiftSizes(
  sizes: Record<string, number> | undefined,
  at: number,
  delta: number,
): Record<string, number> | undefined {
  if (!sizes) return undefined
  const out: Record<string, number> = {}
  for (const [k, v] of Object.entries(sizes)) {
    const n = Number(k)
    if (!Number.isInteger(n)) continue
    if (delta > 0) {
      out[String(n >= at ? n + delta : n)] = v
    } else if (n >= at + -delta || n < at) {
      // 落在 [at, at-delta) 删除区间内的记录直接丢弃
      out[String(n + delta)] = v
    }
  }
  return Object.keys(out).length ? out : undefined
}

/** 下标重映射（行/列移动：两个下标互换） */
export function remapSizes(
  sizes: Record<string, number> | undefined,
  map: (n: number) => number,
): Record<string, number> | undefined {
  if (!sizes) return undefined
  const out: Record<string, number> = {}
  for (const [k, v] of Object.entries(sizes)) {
    const n = Number(k)
    if (Number.isInteger(n)) out[String(map(n))] = v
  }
  return Object.keys(out).length ? out : undefined
}

/**
 * 合并区随行列增删 / 移动重映射。
 * mapRow / mapCol 返回 null 表示该行 / 列被删除 → 涉及它的合并区整块丢弃
 * （宁可丢合并也不留悬空的 rowspan / colspan，否则渲染几何会错位）。
 */
export function mapMerges(
  merges: string[] | undefined,
  mapRow: (r: number) => number | null,
  mapCol: (c: number) => number | null,
): string[] | undefined {
  if (!merges?.length) return undefined
  const out: string[] = []
  for (const m of merges) {
    const [a, b] = m.split(':')
    const s = a ? a1ToRC(a) : null
    const e = b ? a1ToRC(b) : null
    if (!s || !e) continue
    const sr = mapRow(s.r)
    const er = mapRow(e.r)
    const sc = mapCol(s.c)
    const ec = mapCol(e.c)
    if (sr === null || er === null || sc === null || ec === null) continue
    out.push(`${rcToA1(Math.min(sr, er), Math.min(sc, ec))}:${rcToA1(Math.max(sr, er), Math.max(sc, ec))}`)
  }
  return out.length ? out : undefined
}

/** "A1:B2" 是否与给定矩形相交 */
export function mergeOverlaps(m: string, r1: number, c1: number, r2: number, c2: number): boolean {
  const [a, b] = m.split(':')
  const s = a ? a1ToRC(a) : null
  const e = b ? a1ToRC(b) : null
  if (!s || !e) return false
  return s.r <= r2 && e.r >= r1 && s.c <= c2 && e.c >= c1
}

const pad2 = (n: number): string => String(n).padStart(2, '0')

/** Excel 序列号 → 日期（1900 日期系统） */
function serialToDate(v: number): Date | null {
  if (!Number.isFinite(v) || v <= 0) return null
  const days = Math.floor(v)
  // Excel 1900 日期系统有个历史遗留的假闰日：serial 60 = 1900-02-29（其实那天不存在）。
  // serial 1~59 的纪元是 1899-12-31，>= 60 的纪元才是 1899-12-30（内含假 2 月 29）。
  const epoch = days < 60 ? Date.UTC(1899, 11, 31) : Date.UTC(1899, 11, 30)
  return new Date(epoch + days * 86_400_000)
}

/** 日期格式化（ISO 文本原样归一；数字按 Excel 序列号） */
function fmtDate(v: number | string): string {
  if (typeof v === 'number') {
    const d = serialToDate(v)
    return d ? `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}` : ''
  }
  const m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/.exec(v.trim())
  if (m) return `${m[1]}-${pad2(Number(m[2]))}-${pad2(Number(m[3]))}`
  const d = new Date(v)
  return Number.isNaN(d.getTime())
    ? v
    : `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

/** 时间格式化：序列号的小数部分 = 一天中的时间；文本原样返回 */
function fmtTime(v: number | string): string {
  if (typeof v === 'string') return v
  if (!Number.isFinite(v) || v < 0) return ''
  const total = Math.round((v - Math.floor(v)) * 86_400)
  return `${pad2(Math.floor(total / 3600))}:${pad2(Math.floor((total % 3600) / 60))}:${pad2(total % 60)}`
}

/** 单元格显示文本（numFmt 感知） */
export function displayValue(v: string | number | boolean | null, s?: SxlCellStyle): string {
  if (v === null || v === undefined) return ''
  if (typeof v === 'number') {
    // 千分位基底：两位小数、消浮点误差（#,##0.00）
    const fixed = Number(v.toFixed(2))
    if (s?.numFmt === 'percent') {
      // 先消掉浮点误差（0.07*100 === 7.000000000000001，直接判断会得到 "7.00%"）
      const pct = Number((v * 100).toFixed(6))
      return `${Number.isInteger(pct) ? pct : pct.toFixed(2)}%`
    }
    if (s?.numFmt === 'thousands') return fixed.toLocaleString('en-US', { minimumFractionDigits: 2 })
    if (s?.numFmt === 'currency') return `¥${fixed.toLocaleString('en-US', { minimumFractionDigits: 2 })}`
    if (s?.numFmt === 'decimal0') return v.toLocaleString('en-US', { maximumFractionDigits: 0 })
    if (s?.numFmt === 'decimal1') return v.toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 })
    if (s?.numFmt === 'decimal2') return v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
    if (s?.numFmt === 'date') return fmtDate(v)
    if (s?.numFmt === 'time') return fmtTime(v)
    // general：消掉 0.1+0.2 这类浮点噪声（此前会显示 0.30000000000000004）
    return String(Number(v.toFixed(10)))
  }
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE'
  if (s?.numFmt === 'date') return fmtDate(v)
  return String(v)
}
