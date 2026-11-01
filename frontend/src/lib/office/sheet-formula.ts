/**
 * sxl 公式求值器（自研子集）+ 宽松比较。
 * 单元格取值由宿主经 EvalCtx 提供，含递归 / 缓存 / 循环检测。
 *
 * 函数覆盖以"WPS/Excel 日常办公常用"为界：聚合（SUM/AVERAGE/MEDIAN/STDEV）、
 * 条件统计（SUMIF/COUNTIF/AVERAGEIF/COUNTBLANK）、查找引用（VLOOKUP/INDEX/MATCH）、
 * 逻辑与信息（IF/IFERROR/IS*）、数学（ROUND 系列/MOD/INT/POWER）、
 * 日期（TODAY/NOW/DATE/YEAR/MONTH/DAY/WEEKDAY/DATEDIF）、
 * 文本（LEFT/RIGHT/MID/FIND/SEARCH/SUBSTITUTE/VALUE 等）。
 */
import type { SxlSheet } from './sheet-core'
import { a1ToRC, cellKey } from './sheet-core'


// ============================================================
// 公式：Tokenizer → Parser（AST）→ Eval
// ============================================================

type ASTNode =
  | { kind: 'num'; v: number }
  | { kind: 'str'; v: string }
  | { kind: 'bool'; v: boolean }
  /** sheet 缺省 = 当前表；跨表引用（`Sheet2!A1`）带表名 */
  | { kind: 'ref'; sheet?: string; r: number; c: number }
  /**
   * 区域引用。`whole` 标记整列（`A:C`）/ 整行（`1:3`）引用 —— 这种写法的
   * 行/列范围在解析期未知，求值时按目标表尺寸展开（见 boundsOf）。
   */
  | {
      kind: 'range'
      sheet?: string
      whole?: 'col' | 'row'
      r1: number
      c1: number
      r2: number
      c2: number
    }
  | { kind: 'func'; name: string; args: ASTNode[] }
  | { kind: 'bin'; op: string; l: ASTNode; r: ASTNode }
  | { kind: 'un'; op: string; e: ASTNode }
  | { kind: 'pct'; e: ASTNode }

interface Token {
  t: 'num' | 'str' | 'ident' | 'op'
  v: string
}

function tokenize(src: string): Token[] {
  const out: Token[] = []
  let i = 0
  while (i < src.length) {
    const ch = src[i]!
    if (/\s/.test(ch)) {
      i++
      continue
    }
    if (ch === '"') {
      // 字符串（"" 转义）
      let j = i + 1
      let s = ''
      while (j < src.length) {
        if (src[j] === '"') {
          if (src[j + 1] === '"') {
            s += '"'
            j += 2
            continue
          }
          break
        }
        s += src[j]
        j++
      }
      if (j >= src.length) throw new Error('#VALUE!')
      out.push({ t: 'str', v: s })
      i = j + 1
      continue
    }
    if (/\d/.test(ch) || (ch === '.' && /\d/.test(src[i + 1] ?? ''))) {
      const m = /^\d*\.?\d+(?:[eE][+-]?\d+)?/.exec(src.slice(i))!
      out.push({ t: 'num', v: m[0] })
      i += m[0].length
      continue
    }
    // 带空格的表名要写成 '我的 表'（'' 转义单引号）→ 作为一个 ident 词元
    if (ch === "'") {
      let j = i + 1
      let s = ''
      while (j < src.length) {
        if (src[j] === "'") {
          if (src[j + 1] === "'") {
            s += "'"
            j += 2
            continue
          }
          break
        }
        s += src[j]
        j++
      }
      if (j >= src.length) throw new Error('#VALUE!')
      out.push({ t: 'ident', v: s })
      i = j + 1
      continue
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const m = /^[A-Za-z_$][\w.$]*/.exec(src.slice(i))!
      out.push({ t: 'ident', v: m[0] })
      i += m[0].length
      continue
    }
    const two = src.slice(i, i + 2)
    if (two === '>=' || two === '<=' || two === '<>') {
      out.push({ t: 'op', v: two })
      i += 2
      continue
    }
    if ('+-*/^%()&,:=<>!'.includes(ch)) {
      out.push({ t: 'op', v: ch })
      i++
      continue
    }
    throw new Error('#VALUE!')
  }
  return out
}

function parse(src: string): ASTNode {
  const toks = tokenize(src)
  let pos = 0
  const peek = (): Token | null => toks[pos] ?? null
  const eat = (v?: string): Token => {
    const tk = toks[pos]
    if (!tk || (v !== undefined && tk.v !== v)) throw new Error('#VALUE!')
    pos++
    return tk
  }

  /**
   * 是否为指定**运算符**。
   *
   * 必须同时匹配 token 类型与值：字符串字面量 `"-"` / `"+"` / `"%"` / `":"`
   * 的 value 与运算符完全相同，只比值会把它们当成运算符 ——
   * `SUBSTITUTE(A1,"-","")`、`IF(A1="-","是","否")` 这类日常公式会直接 #VALUE!。
   */
  const isOp = (v: string): boolean => peek()?.t === 'op' && peek()?.v === v

  /** 表达式入口：比较（最低优先级）→ 连接 & → 加减 → 乘除 → 幂 → 一元 → 百分号 → 原子 */
  function expr(): ASTNode {
    let l = concatExpr()
    while (isOp('=') || isOp('<') || isOp('>') || isOp('>=') || isOp('<=') || isOp('<>')) {
      const op = eat().v
      l = { kind: 'bin', op, l, r: concatExpr() }
    }
    return l
  }
  function concatExpr(): ASTNode {
    let l = additive()
    while (isOp('&')) {
      eat()
      l = { kind: 'bin', op: '&', l, r: additive() }
    }
    return l
  }
  function additive(): ASTNode {
    let l = multiplicative()
    while (isOp('+') || isOp('-')) {
      const op = eat().v
      l = { kind: 'bin', op, l, r: multiplicative() }
    }
    return l
  }
  function multiplicative(): ASTNode {
    let l = power()
    while (isOp('*') || isOp('/')) {
      const op = eat().v
      l = { kind: 'bin', op, l, r: power() }
    }
    return l
  }
  function power(): ASTNode {
    let l = unary()
    while (isOp('^')) {
      eat()
      l = { kind: 'bin', op: '^', l, r: unary() }
    }
    return l
  }
  function unary(): ASTNode {
    if (isOp('-') || isOp('+')) {
      const op = eat().v
      return { kind: 'un', op, e: unary() }
    }
    return postfix()
  }
  function postfix(): ASTNode {
    let e = primary()
    while (isOp('%')) {
      eat()
      e = { kind: 'pct', e }
    }
    return e
  }
  /** 纯列名（A / AB）→ 0 基列号；不是纯列名返回 null */
  const colOfA1 = (s: string): number | null => {
    if (!/^[A-Za-z]{1,3}$/.test(s)) return null
    const ref = a1ToRC(`${s}1`)
    return ref ? ref.c : null
  }

  /** `!` 之后的引用：A1 / A1:B2 / A:C（带表名） */
  function refWithSheet(sheet: string): ASTNode {
    const tk = eat()
    const ref = a1ToRC(tk.v)
    if (ref) {
      if (isOp(':')) {
        eat(':')
        const tk2 = eat()
        const ref2 = a1ToRC(tk2.v)
        if (!ref2) throw new Error('#REF!')
        return {
          kind: 'range',
          sheet,
          r1: Math.min(ref.r, ref2.r),
          c1: Math.min(ref.c, ref2.c),
          r2: Math.max(ref.r, ref2.r),
          c2: Math.max(ref.c, ref2.c),
        }
      }
      return { kind: 'ref', sheet, r: ref.r, c: ref.c }
    }
    const c1 = colOfA1(tk.v)
    if (c1 !== null && isOp(':')) {
      eat(':')
      const c2 = colOfA1(eat().v)
      if (c2 === null) throw new Error('#REF!')
      return {
        kind: 'range',
        sheet,
        whole: 'col',
        r1: 0,
        c1: Math.min(c1, c2),
        r2: 0,
        c2: Math.max(c1, c2),
      }
    }
    throw new Error('#REF!')
  }

  function primary(): ASTNode {
    const tk = peek()
    if (!tk) throw new Error('#VALUE!')
    if (tk.t === 'num') {
      // 整行引用 1:1 / 1:3（列范围在求值时按表宽展开）
      const next = toks[pos + 1]
      if (next?.t === 'op' && next.v === ':' && toks[pos + 2]?.t === 'num') {
        const r1 = Math.trunc(Number(tk.v))
        eat()
        eat(':')
        const tk2 = eat()
        const r2 = Math.trunc(Number(tk2.v))
        if (!Number.isInteger(Number(tk.v)) || !Number.isInteger(Number(tk2.v)) || r1 < 1 || r2 < 1) {
          throw new Error('#REF!')
        }
        return {
          kind: 'range',
          whole: 'row',
          r1: Math.min(r1, r2) - 1,
          c1: 0,
          r2: Math.max(r1, r2) - 1,
          c2: 0,
        }
      }
      eat()
      return { kind: 'num', v: Number(tk.v) }
    }
    if (tk.t === 'str') {
      eat()
      return { kind: 'str', v: tk.v }
    }
    if (tk.v === '(') {
      eat('(')
      const e = expr()
      eat(')')
      return e
    }
    if (tk.t === 'ident') {
      const raw = tk.v
      // 布尔字面量
      if (/^(TRUE|FALSE)$/i.test(raw)) {
        eat()
        return { kind: 'bool', v: raw.toUpperCase() === 'TRUE' }
      }
      // 跨表引用：Sheet2!A1 / '我的 表'!A1:B2 / Sheet2!A:C
      const next = toks[pos + 1]
      if (next?.t === 'op' && next.v === '!') {
        eat() // 表名
        eat('!')
        return refWithSheet(raw)
      }
      // 函数（后面跟括号）
      if (next?.v === '(') {
        eat() // ident
        eat('(')
        const args: ASTNode[] = []
        // 同样按 token 类型判定：参数可能是字符串 ")" / ","
        if (!isOp(')')) {
          args.push(expr())
          while (isOp(',')) {
            eat(',')
            args.push(expr())
          }
        }
        eat(')')
        return { kind: 'func', name: raw.toUpperCase(), args }
      }
      // 单元格引用（可带范围冒号）
      const ref = a1ToRC(raw)
      if (ref) {
        eat()
        if (isOp(':')) {
          eat(':')
          const tk2 = eat()
          const ref2 = a1ToRC(tk2.v)
          if (!ref2) throw new Error('#REF!')
          return {
            kind: 'range',
            r1: Math.min(ref.r, ref2.r), c1: Math.min(ref.c, ref2.c),
            r2: Math.max(ref.r, ref2.r), c2: Math.max(ref.c, ref2.c),
          }
        }
        return { kind: 'ref', r: ref.r, c: ref.c }
      }
      // 整列引用 A:A / A:C（行范围在求值时按表高展开）
      // 注意看的是**后一个** token：此刻 peek() 仍是标识符本身，isOp(':') 恒为 false
      const col = colOfA1(raw)
      if (col !== null && next?.t === 'op' && next.v === ':') {
        eat() // 列名（必须先吃掉，否则下面的 eat(':') 会撞上它自己）
        eat(':')
        const col2 = colOfA1(eat().v)
        if (col2 === null) throw new Error('#REF!')
        return {
          kind: 'range',
          whole: 'col',
          r1: 0,
          c1: Math.min(col, col2),
          r2: 0,
          c2: Math.max(col, col2),
        }
      }
      throw new Error('#NAME?')
    }
    throw new Error('#VALUE!')
  }

  const ast = expr()
  if (pos !== toks.length) throw new Error('#VALUE!')
  return ast
}


// ============================================================
// 求值
// ============================================================

/** 单元格值类型别名（求值链路上到处用） */
export type CellValue = string | number | boolean | null

/** 求值上下文：单元格取值由宿主提供（含公式递归/缓存/循环检测） */
export interface EvalCtx {
  /** 取**当前表**已确定的单元格值（字面量或已求值公式结果） */
  getValue(r: number, c: number): CellValue
  /** 跨表取值（`Sheet2!A1`）；缺省时跨表引用抛 #REF! */
  getSheetValue?(sheet: string, r: number, c: number): CellValue
  /** 目标表尺寸（整列/整行引用按它展开范围）；缺省退回 2000×256 */
  sheetSize?(sheet?: string): { rows: number; cols: number }
  /** 单元格是否存在（#REF! 判定，可缺省） */
  hasCell?(r: number, c: number): boolean
}

/** 整行/整列引用的兜底尺寸（宿主未提供 sheetSize 时） */
const FALLBACK_SHEET_SIZE = { rows: 2000, cols: 256 }

/** 取引用指向的那一格（跨表走 getSheetValue） */
function cellAt(ctx: EvalCtx, sheet: string | undefined, r: number, c: number): CellValue {
  if (!sheet) return ctx.getValue(r, c)
  if (!ctx.getSheetValue) throw new Error('#REF!')
  return ctx.getSheetValue(sheet, r, c)
}

/** 区域的实际几何：整行 / 整列引用按目标表尺寸展开 */
function boundsOf(
  node: Extract<ASTNode, { kind: 'range' }>,
  ctx: EvalCtx,
): { r1: number; c1: number; r2: number; c2: number } {
  if (!node.whole) return { r1: node.r1, c1: node.c1, r2: node.r2, c2: node.c2 }
  const size = ctx.sheetSize?.(node.sheet) ?? FALLBACK_SHEET_SIZE
  return node.whole === 'col'
    ? { r1: 0, c1: node.c1, r2: Math.max(0, size.rows - 1), c2: node.c2 }
    : { r1: node.r1, c1: 0, r2: node.r2, c2: Math.max(0, size.cols - 1) }
}

/**
 * 已知错误值。**不要用 `#` 前缀判定错误**：`#todo`、`#1` 这类普通文本会被
 * 误判为错误值（该格显示红色、引用它的公式整条崩成伪错误）。
 */
export const ERROR_VALUES: ReadonlySet<string> = new Set([
  '#DIV/0!',
  '#VALUE!',
  '#REF!',
  '#NAME?',
  '#CYCLE!',
  '#NUM!',
  '#N/A',
])

/** 是否为错误值（刻意不做类型守卫：避免调用点被窄化成 string） */
export function isErrorValue(v: unknown): boolean {
  return typeof v === 'string' && ERROR_VALUES.has(v)
}

function toNumber(v: string | number | boolean | null): number {
  if (typeof v === 'number') return v
  if (typeof v === 'boolean') return v ? 1 : 0
  if (v === null || v === '') return 0
  if (isErrorValue(v)) throw new Error(String(v))
  const n = Number(String(v).replace(/,/g, '').trim())
  if (Number.isNaN(n)) throw new Error('#VALUE!')
  return n
}

function toText(v: string | number | boolean | null): string {
  if (v === null) return ''
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE'
  return String(v)
}

function isTruthy(v: string | number | boolean | null): boolean {
  if (typeof v === 'boolean') return v
  if (typeof v === 'number') return v !== 0
  if (v === null) return false
  return v !== '' && v !== 'FALSE' && v !== 'false'
}

/** 求值 AST（错误抛 Error(#XXX)） */
function evalAst(n: ASTNode, ctx: EvalCtx): string | number | boolean | null {
  switch (n.kind) {
    case 'num':
      return n.v
    case 'str':
      return n.v
    case 'bool':
      return n.v
    case 'ref': {
      const v = cellAt(ctx, n.sheet, n.r, n.c)
      if (isErrorValue(v)) throw new Error(String(v))
      return v
    }
    case 'range': {
      // 范围单独出现时取左上角（与 Excel 接近的容错行为）
      const b = boundsOf(n, ctx)
      const v = cellAt(ctx, n.sheet, b.r1, b.c1)
      if (isErrorValue(v)) throw new Error(String(v))
      return v
    }
    case 'un': {
      const v = toNumber(evalAst(n.e, ctx))
      return n.op === '-' ? -v : v
    }
    case 'pct':
      return toNumber(evalAst(n.e, ctx)) / 100
    case 'bin': {
      const l = evalAst(n.l, ctx)
      const r = evalAst(n.r, ctx)
      switch (n.op) {
        case '+': return toNumber(l) + toNumber(r)
        case '-': return toNumber(l) - toNumber(r)
        case '*': return toNumber(l) * toNumber(r)
        case '/': {
          const d = toNumber(r)
          if (d === 0) throw new Error('#DIV/0!')
          return toNumber(l) / d
        }
        case '^': {
          const p = Math.pow(toNumber(l), toNumber(r))
          // (-1)^0.5 之类 → NaN，Excel 语义为 #NUM!（不能显示 "NaN"）
          if (!Number.isFinite(p)) throw new Error('#NUM!')
          return p
        }
        case '&': return toText(l) + toText(r)
        case '=': return valuesEqual(l, r)
        case '<>': return !valuesEqual(l, r)
        case '<': return compare(l, r) < 0
        case '>': return compare(l, r) > 0
        case '<=': return compare(l, r) <= 0
        case '>=': return compare(l, r) >= 0
        default:
          throw new Error('#VALUE!')
      }
    }
    case 'func':
      return evalFunc(n, ctx)
  }
}

function valuesEqual(l: string | number | boolean | null, r: string | number | boolean | null): boolean {
  if (isErrorValue(l)) throw new Error(String(l))
  if (isErrorValue(r)) throw new Error(String(r))
  if (typeof l === 'number' || typeof r === 'number') {
    if (l === null && r === '') return true
    if (l === '' && r === null) return true
    // 数字与不可转数值的文本比较 → FALSE（Excel 语义，不抛 #VALUE!）
    const ln = toNumberOrNull(l)
    const rn = toNumberOrNull(r)
    if (ln === null || rn === null) return false
    return ln === rn
  }
  return toText(l).toLowerCase() === toText(r).toLowerCase()
}

function compare(l: string | number | boolean | null, r: string | number | boolean | null): number {
  if (isErrorValue(l)) throw new Error(String(l))
  if (isErrorValue(r)) throw new Error(String(r))
  if (typeof l === 'number' && typeof r === 'number') return l < r ? -1 : l > r ? 1 : 0
  const a = toText(l).toLowerCase()
  const b = toText(r).toLowerCase()
  return a < b ? -1 : a > b ? 1 : 0
}

/** 宽松转数（不可转返回 null，不抛错） */
export function toNumberOrNull(v: string | number | boolean | null): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  if (typeof v === 'boolean') return v ? 1 : 0
  if (v === null || v === '') return null
  const n = Number(String(v).replace(/,/g, '').trim())
  return Number.isFinite(n) ? n : null
}

/** 聚合收集：范围展开为值（引用错误直接抛出） */
function flattenArgs(args: ASTNode[], ctx: EvalCtx): (string | number | boolean | null)[] {
  const out: (string | number | boolean | null)[] = []
  for (const a of args) {
    if (a.kind === 'range') {
      const b = boundsOf(a, ctx)
      for (let r = b.r1; r <= b.r2; r++) {
        for (let c = b.c1; c <= b.c2; c++) {
          const v = cellAt(ctx, a.sheet, r, c)
          if (isErrorValue(v)) throw new Error(String(v))
          if (v !== null && v !== '') out.push(v)
        }
      }
    } else {
      const v = evalAst(a, ctx)
      if (isErrorValue(v)) throw new Error(String(v))
      out.push(v)
    }
  }
  return out
}

/**
 * 取范围内的全部单元格值（含空格，行主序）；非范围退化成单值。
 * SUMIF / COUNTIF / VLOOKUP 这类"按区域算"的函数必须拿到格子本身，
 * 不能用 flattenArgs（它会先折叠成标量并跳过空格）。
 */
function rangeCells(node: ASTNode | undefined, ctx: EvalCtx): (string | number | boolean | null)[] {
  if (!node) return []
  if (node.kind === 'range') {
    const out: (string | number | boolean | null)[] = []
    const b = boundsOf(node, ctx)
    for (let r = b.r1; r <= b.r2; r++) {
      for (let c = b.c1; c <= b.c2; c++) {
        const v = cellAt(ctx, node.sheet, r, c)
        if (isErrorValue(v)) throw new Error(String(v))
        out.push(v)
      }
    }
    return out
  }
  const v = evalAst(node, ctx)
  if (isErrorValue(v)) throw new Error(String(v))
  return [v]
}

/** 范围几何（VLOOKUP 列定位 / INDEX 索引）；带表名与整列展开 */
function rangeBounds(
  node: ASTNode | undefined,
  ctx: EvalCtx,
): { sheet?: string; r1: number; c1: number; r2: number; c2: number } | null {
  if (!node || node.kind !== 'range') return null
  const b = boundsOf(node, ctx)
  return node.sheet ? { sheet: node.sheet, ...b } : b
}

/** 通配相等（* ?，与 Excel 一致） */
function wildcardEquals(s: string, pattern: string): boolean {
  if (!pattern.includes('*') && !pattern.includes('?')) return s === pattern
  const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = new RegExp(`^${escaped.replace(/\\\*/g, '.*').replace(/\\\?/g, '.')}$`)
  return re.test(s)
}

/**
 * 条件匹配（SUMIF/COUNTIF）：支持 ">10"、"<=5"、"<>abc"、"已完成"、
 * 数字、单元格引用，以及 * ? 通配。
 */
function criteriaMatches(
  v: string | number | boolean | null,
  critRaw: string | number | boolean | null,
): boolean {
  const crit = critRaw === null ? '' : critRaw
  const text = typeof crit === 'string' ? crit.trim() : String(crit)
  const m = /^(<=|>=|<>|<|>|=)?(.*)$/.exec(text)
  const op = m?.[1] ?? '='
  const operand = (m?.[2] ?? '').trim()
  const empty = v === null || v === ''

  if (op === '=' || op === '<>') {
    let eq: boolean
    if (empty || operand === '') {
      eq = empty && operand === ''
    } else {
      const nv = typeof v === 'number' ? v : toNumberOrNull(v)
      const no = toNumberOrNull(operand)
      eq =
        no !== null && nv !== null
          ? nv === no
          : wildcardEquals(toText(v).toLowerCase(), operand.toLowerCase())
    }
    return op === '=' ? eq : !eq
  }

  if (empty) return false
  const nv = typeof v === 'number' ? v : toNumberOrNull(v)
  const no = toNumberOrNull(operand)
  if (nv === null || no === null) return false
  if (op === '>') return nv > no
  if (op === '<') return nv < no
  if (op === '>=') return nv >= no
  if (op === '<=') return nv <= no
  return false
}

/** 转日期：ISO 文本（TODAY() 产出）或 Excel 序列号 */
function toDate(v: string | number | boolean | null): Date | null {
  if (v === null || v === '' || typeof v === 'boolean') return null
  if (typeof v === 'number') {
    if (!Number.isFinite(v) || v <= 0) return null
    // Excel 序列号：1899-12-30 为 0
    return new Date(Date.UTC(1899, 11, 30) + Math.floor(v) * 86_400_000)
  }
  const s = String(v).trim()
  const iso = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/.exec(s)
  if (iso) return new Date(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]))
  const t = Date.parse(s)
  return Number.isNaN(t) ? null : new Date(t)
}

const pad2 = (n: number): string => String(n).padStart(2, '0')
const isoDate = (d: Date): string => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`

/** 安全求值：错误值以字符串返回而不是抛出（IS* 类函数需要） */
function safeEval(node: ASTNode | undefined, ctx: EvalCtx): string | number | boolean | null {
  try {
    return evalAst(node ?? { kind: 'str', v: '' }, ctx)
  } catch (err) {
    const msg = err instanceof Error ? err.message : '#VALUE!'
    return ERROR_VALUES.has(msg) ? msg : '#VALUE!'
  }
}

function evalFunc(n: { name: string; args: ASTNode[] }, ctx: EvalCtx): string | number | boolean | null {
  const name = n.name
  /** 取第 i 个参数（缺失给默认值），求值并转数字 */
  const argNum = (i: number, fallback = 0): number =>
    toNumber(evalAst(n.args[i] ?? { kind: 'num', v: fallback }, ctx))
  /**
   * 聚合取值（SUM/AVERAGE/MIN/MAX/ROUND）：**区域内文本、布尔、空一律跳过**，
   * 与 Excel 一致。原实现用 `map(toNumber)`，表头之类的文本会让整格 #VALUE!。
   */
  const nums = (): number[] => {
    const out: number[] = []
    for (const v of flattenArgs(n.args, ctx)) {
      if (v === null || v === '' || typeof v === 'boolean') continue
      const num = typeof v === 'number' ? v : Number(String(v).replace(/,/g, '').trim())
      if (!Number.isFinite(num)) continue
      out.push(num)
    }
    return out
  }
  switch (name) {
    case 'SUM':
      return nums().reduce((a, b) => a + b, 0)
    case 'AVERAGE': {
      const a = nums()
      if (a.length === 0) throw new Error('#DIV/0!')
      return a.reduce((x, y) => x + y, 0) / a.length
    }
    case 'COUNT':
      return flattenArgs(n.args, ctx).filter((v) => typeof v === 'number').length
    case 'COUNTA':
      return flattenArgs(n.args, ctx).filter((v) => v !== null && v !== '').length
    case 'MIN': {
      const a = nums()
      // 不用 Math.min(...a)：大区域会把参数铺开导致调用栈溢出
      return a.length ? a.reduce((m, v) => (v < m ? v : m)) : 0
    }
    case 'MAX': {
      const a = nums()
      return a.length ? a.reduce((m, v) => (v > m ? v : m)) : 0
    }
    case 'IF': {
      if (n.args.length < 2) throw new Error('#VALUE!')
      const cond = evalAst(n.args[0]!, ctx)
      if (isErrorValue(cond)) throw new Error(String(cond))
      if (isTruthy(cond)) return evalAst(n.args[1]!, ctx)
      return n.args.length > 2 ? evalAst(n.args[2]!, ctx) : false
    }
    case 'ROUND': {
      const a = nums()
      const digits = a.length > 1 ? Math.trunc(a[1]!) : 0
      const p = Math.pow(10, digits)
      return Math.round((a[0] ?? 0) * p) / p
    }
    case 'ABS':
      return Math.abs(toNumber(evalAst(n.args[0] ?? { kind: 'num', v: 0 }, ctx)))
    case 'SQRT': {
      const v = toNumber(evalAst(n.args[0] ?? { kind: 'num', v: 0 }, ctx))
      if (v < 0) throw new Error('#NUM!')
      return Math.sqrt(v)
    }
    case 'CONCAT':
    case 'CONCATENATE':
      return flattenArgs(n.args, ctx).map(toText).join('')
    case 'LEN':
      return toText(evalAst(n.args[0] ?? { kind: 'str', v: '' }, ctx)).length
    case 'LEFT': {
      const s = toText(evalAst(n.args[0] ?? { kind: 'str', v: '' }, ctx))
      const cnt = n.args.length > 1 ? toNumber(evalAst(n.args[1]!, ctx)) : 1
      return s.slice(0, Math.max(0, cnt))
    }
    case 'RIGHT': {
      const s = toText(evalAst(n.args[0] ?? { kind: 'str', v: '' }, ctx))
      const cnt = n.args.length > 1 ? toNumber(evalAst(n.args[1]!, ctx)) : 1
      return cnt <= 0 ? '' : s.slice(-cnt)
    }
    case 'UPPER':
      return toText(evalAst(n.args[0] ?? { kind: 'str', v: '' }, ctx)).toUpperCase()
    case 'LOWER':
      return toText(evalAst(n.args[0] ?? { kind: 'str', v: '' }, ctx)).toLowerCase()
    case 'TRIM':
      return toText(evalAst(n.args[0] ?? { kind: 'str', v: '' }, ctx)).trim()
    case 'AND':
      return flattenArgs(n.args, ctx).every(isTruthy)
    case 'OR':
      return flattenArgs(n.args, ctx).some(isTruthy)
    case 'NOT':
      return !isTruthy(evalAst(n.args[0] ?? { kind: 'bool', v: true }, ctx))
    // ---- 条件统计 ----
    case 'SUMIF': {
      const crit = n.args.length > 1 ? safeEval(n.args[1], ctx) : null
      if (isErrorValue(crit)) throw new Error(String(crit))
      const src = rangeCells(n.args[0], ctx)
      // sum_range 省略时对条件区域求和；给了就按位置对齐（Excel 会把它裁成
      // 条件区域的形状，这里用 min(i,len-1) 兜底防止越界）
      const sumSrc = n.args.length > 2 ? rangeCells(n.args[2], ctx) : src
      let total = 0
      src.forEach((v, i) => {
        if (!criteriaMatches(v, crit)) return
        const sv = sumSrc[Math.min(i, sumSrc.length - 1)] ?? null
        if (isErrorValue(sv)) throw new Error(String(sv))
        const num = typeof sv === 'number' ? sv : toNumberOrNull(sv)
        if (num !== null) total += num
      })
      return total
    }
    case 'COUNTIF': {
      const crit = n.args.length > 1 ? safeEval(n.args[1], ctx) : null
      if (isErrorValue(crit)) throw new Error(String(crit))
      return rangeCells(n.args[0], ctx).filter((v) => criteriaMatches(v, crit)).length
    }
    case 'AVERAGEIF': {
      const crit = n.args.length > 1 ? safeEval(n.args[1], ctx) : null
      if (isErrorValue(crit)) throw new Error(String(crit))
      const src = rangeCells(n.args[0], ctx)
      const avgSrc = n.args.length > 2 ? rangeCells(n.args[2], ctx) : src
      const vals: number[] = []
      src.forEach((v, i) => {
        if (!criteriaMatches(v, crit)) return
        const av = avgSrc[Math.min(i, avgSrc.length - 1)] ?? null
        if (isErrorValue(av)) throw new Error(String(av))
        const num = typeof av === 'number' ? av : toNumberOrNull(av)
        if (num !== null) vals.push(num)
      })
      if (vals.length === 0) throw new Error('#DIV/0!')
      return vals.reduce((x, y) => x + y, 0) / vals.length
    }
    case 'COUNTBLANK':
      return rangeCells(n.args[0], ctx).filter((v) => v === null || v === '').length

    // ---- 查找引用 ----
    case 'VLOOKUP': {
      if (n.args.length < 3) throw new Error('#VALUE!')
      const lookup = safeEval(n.args[0], ctx)
      if (isErrorValue(lookup)) throw new Error(String(lookup))
      const table = rangeBounds(n.args[1], ctx)
      if (!table) throw new Error('#VALUE!')
      const colIdx = Math.trunc(argNum(2))
      if (colIdx < 1 || colIdx > table.c2 - table.c1 + 1) throw new Error('#REF!')
      const target = table.c1 + colIdx - 1
      // 只实现精确匹配（第 4 参数为 0/FALSE 的情形，日常用法）
      for (let r = table.r1; r <= table.r2; r++) {
        const keyV = cellAt(ctx, table.sheet, r, table.c1)
        if (isErrorValue(keyV)) throw new Error(String(keyV))
        if (valuesEqual(keyV, lookup)) return cellAt(ctx, table.sheet, r, target)
      }
      throw new Error('#N/A')
    }
    case 'INDEX': {
      const b = rangeBounds(n.args[0], ctx)
      if (!b) throw new Error('#VALUE!')
      const row = Math.trunc(argNum(1, 1))
      const col = n.args.length > 2 ? Math.trunc(argNum(2, 1)) : 1
      const r = b.r1 + row - 1
      const c = b.c1 + col - 1
      if (row < 1 || col < 1 || r > b.r2 || c > b.c2) throw new Error('#REF!')
      return cellAt(ctx, b.sheet, r, c)
    }
    case 'MATCH': {
      const lookup = safeEval(n.args[0], ctx)
      if (isErrorValue(lookup)) throw new Error(String(lookup))
      const i = rangeCells(n.args[1], ctx).findIndex((v) => valuesEqual(v, lookup))
      if (i < 0) throw new Error('#N/A')
      return i + 1
    }

    // ---- 逻辑 / 信息 ----
    case 'IFERROR': {
      if (n.args.length < 2) throw new Error('#VALUE!')
      try {
        const v = evalAst(n.args[0]!, ctx)
        return isErrorValue(v) ? evalAst(n.args[1]!, ctx) : v
      } catch (err) {
        const msg = err instanceof Error ? err.message : '#VALUE!'
        if (!ERROR_VALUES.has(msg)) throw err
        return evalAst(n.args[1]!, ctx)
      }
    }
    case 'ISERROR':
      return isErrorValue(safeEval(n.args[0], ctx))
    case 'ISBLANK': {
      const v = safeEval(n.args[0], ctx)
      return v === null || v === ''
    }
    case 'ISNUMBER':
      return typeof safeEval(n.args[0], ctx) === 'number'
    case 'ISTEXT': {
      const v = safeEval(n.args[0], ctx)
      return typeof v === 'string' && !isErrorValue(v)
    }

    // ---- 统计 ----
    case 'MEDIAN': {
      const a = nums()
      if (a.length === 0) throw new Error('#NUM!')
      const s = [...a].sort((x, y) => x - y)
      const mid = Math.floor(s.length / 2)
      return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2
    }
    case 'STDEV': {
      const a = nums()
      if (a.length < 2) throw new Error('#DIV/0!')
      const mean = a.reduce((x, y) => x + y, 0) / a.length
      return Math.sqrt(a.reduce((acc, v) => acc + (v - mean) ** 2, 0) / (a.length - 1))
    }
    case 'LARGE':
    case 'SMALL': {
      const a = nums()
      const k = Math.trunc(argNum(1, 1))
      if (k < 1 || k > a.length) throw new Error('#NUM!')
      const s = [...a].sort((x, y) => (name === 'LARGE' ? y - x : x - y))
      return s[k - 1]!
    }
    case 'RANK': {
      const v = argNum(0)
      const vals = rangeCells(n.args[1], ctx)
        .map((x) => (typeof x === 'number' ? x : toNumberOrNull(x)))
        .filter((x): x is number => x !== null)
      if (vals.length === 0) throw new Error('#N/A')
      // order: 0/省略 = 降序（大值第 1），1 = 升序
      const desc = n.args.length < 3 || Math.trunc(argNum(2, 0)) !== 1
      const sorted = [...vals].sort((x, y) => (desc ? y - x : x - y))
      const idx = sorted.findIndex((x) => x === v)
      if (idx < 0) throw new Error('#N/A')
      return idx + 1
    }

    // ---- 数学 ----
    case 'MOD': {
      const a = argNum(0)
      const b = argNum(1)
      if (b === 0) throw new Error('#DIV/0!')
      // Excel 语义：余数符号随除数
      return a - b * Math.floor(a / b)
    }
    case 'INT':
      return Math.floor(argNum(0))
    case 'ROUNDUP':
    case 'ROUNDDOWN': {
      const v = argNum(0)
      const digits = Math.trunc(argNum(1))
      const p = Math.pow(10, digits)
      const scaled = v * p
      // ROUNDUP 远离 0，ROUNDDOWN 趋向 0
      const r =
        name === 'ROUNDUP'
          ? scaled >= 0
            ? Math.ceil(scaled)
            : Math.floor(scaled)
          : scaled >= 0
            ? Math.floor(scaled)
            : Math.ceil(scaled)
      return r / p
    }
    case 'POWER': {
      const p = Math.pow(argNum(0), argNum(1))
      if (!Number.isFinite(p)) throw new Error('#NUM!')
      return p
    }

    // ---- 日期 ----
    case 'TODAY':
      return isoDate(new Date())
    case 'NOW': {
      const d = new Date()
      return `${isoDate(d)} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
    }
    case 'DATE': {
      // 月/日溢出按 Excel 语义滚动（DATE(2024,13,1) → 2025-01-01）
      const y = Math.trunc(argNum(0))
      const m = Math.trunc(argNum(1))
      const d = Math.trunc(argNum(2))
      const dt = new Date(y, m - 1, d)
      if (Number.isNaN(dt.getTime())) throw new Error('#NUM!')
      return isoDate(dt)
    }
    case 'YEAR': {
      const d = toDate(safeEval(n.args[0], ctx))
      if (!d) throw new Error('#VALUE!')
      return d.getFullYear()
    }
    case 'MONTH': {
      const d = toDate(safeEval(n.args[0], ctx))
      if (!d) throw new Error('#VALUE!')
      return d.getMonth() + 1
    }
    case 'DAY': {
      const d = toDate(safeEval(n.args[0], ctx))
      if (!d) throw new Error('#VALUE!')
      return d.getDate()
    }
    case 'WEEKDAY': {
      const d = toDate(safeEval(n.args[0], ctx))
      if (!d) throw new Error('#VALUE!')
      return d.getDay() + 1 // 1 = 周日（Excel return_type=1）
    }
    case 'DATEDIF': {
      const s = toDate(safeEval(n.args[0], ctx))
      const e = toDate(safeEval(n.args[1], ctx))
      if (!s || !e) throw new Error('#VALUE!')
      if (s.getTime() > e.getTime()) throw new Error('#NUM!')
      const unit = toText(safeEval(n.args[2] ?? { kind: 'str', v: 'D' }, ctx)).trim().toUpperCase()
      let months = (e.getFullYear() - s.getFullYear()) * 12 + (e.getMonth() - s.getMonth())
      if (e.getDate() < s.getDate()) months--
      switch (unit) {
        case 'Y':
          return Math.floor(months / 12)
        case 'M':
          return months
        case 'D':
          return Math.round((e.getTime() - s.getTime()) / 86_400_000)
        case 'YM':
          return ((months % 12) + 12) % 12
        case 'YD': {
          // 忽略年份：把两端放到同一闰年再求差
          const a = new Date(2000, s.getMonth(), s.getDate()).getTime()
          const b = new Date(2000, e.getMonth(), e.getDate()).getTime()
          return Math.round((b - a) / 86_400_000)
        }
        case 'MD': {
          // 忽略年月：同月内的日差（负数按当月天数回绕）
          const days = new Date(e.getFullYear(), e.getMonth() + 1, 0).getDate()
          return ((e.getDate() - s.getDate()) % days + days) % days
        }
        default:
          throw new Error('#VALUE!')
      }
    }

    // ---- 文本 ----
    case 'MID': {
      const s = toText(safeEval(n.args[0], ctx))
      const start = Math.trunc(argNum(1, 1))
      const cnt = n.args.length > 2 ? Math.trunc(argNum(2, s.length - start + 1)) : s.length
      if (start < 1 || cnt < 0) throw new Error('#VALUE!')
      return s.slice(start - 1, start - 1 + cnt)
    }
    case 'SUBSTITUTE': {
      const s = toText(safeEval(n.args[0], ctx))
      const from = toText(safeEval(n.args[1] ?? { kind: 'str', v: '' }, ctx))
      const to = toText(safeEval(n.args[2] ?? { kind: 'str', v: '' }, ctx))
      return from ? s.split(from).join(to) : s
    }
    case 'VALUE': {
      const v = safeEval(n.args[0], ctx)
      if (isErrorValue(v)) throw new Error(String(v))
      return toNumber(v)
    }
    case 'FIND':
    case 'SEARCH': {
      const needle = toText(safeEval(n.args[0], ctx))
      const hay = toText(safeEval(n.args[1], ctx))
      const start = n.args.length > 2 ? Math.trunc(argNum(2, 1)) : 1
      if (!needle) throw new Error('#VALUE!')
      const pos =
        name === 'FIND'
          ? hay.indexOf(needle, start - 1)
          : hay.toLowerCase().indexOf(needle.toLowerCase(), start - 1)
      if (pos < 0) throw new Error('#VALUE!')
      return pos + 1
    }
    default:
      throw new Error('#NAME?')
  }
}

// ============================================================
// SheetEvaluator：单元格终值（公式求值 + 缓存 + 循环检测）
// ============================================================

/**
 * 「求值不了」的错误值 —— 命中时若单元格带导入缓存值就回落到缓存值。
 *
 * 只收 `#NAME?`（函数不在子集）与 `#VALUE!`（语法/类型不在子集）：
 * 这两类是**引擎能力边界**，不是文档本身的结果。像 #DIV/0! / #N/A / #REF!
 * 是真实计算结果，回落会掩盖错误。
 */
const OUT_OF_SUBSET_ERRORS: ReadonlySet<string> = new Set(['#NAME?', '#VALUE!'])

export class SheetEvaluator {
  /** 缓存键带表名（小写）：跨表引用与当前表共用一份缓存 */
  private cache = new Map<string, CellValue>()
  private evaluating = new Set<string>()

  /**
   * @param sheet   当前编辑的工作表
   * @param resolve 跨表解析（表名 → 工作表，大小写不敏感）；缺省 = 不支持跨表引用
   */
  constructor(
    private sheet: SheetLike,
    private resolve?: (name: string) => SheetLike | null,
  ) {}

  /** 编辑后调用：清空缓存（全量重算） */
  invalidate(): void {
    this.cache.clear()
  }

  /** 单元格最终值：字面量直读；公式求值并缓存；空 → null */
  value(r: number, c: number): CellValue {
    return this.valueIn(this.sheet, r, c)
  }

  /** 跨表取值（`Sheet2!A1`）；表不存在 → #REF! */
  getSheetValue = (name: string, r: number, c: number): CellValue => {
    const target = this.resolve?.(name)
    if (!target) throw new Error('#REF!')
    return this.valueIn(target, r, c)
  }

  /** 表尺寸（整列/整行引用展开用） */
  sheetSize = (name?: string): { rows: number; cols: number } => {
    const target = name ? this.resolve?.(name) : this.sheet
    if (!target) throw new Error('#REF!')
    return { rows: target.rows, cols: target.cols }
  }

  private valueIn(sheet: SheetLike, r: number, c: number): CellValue {
    const key = `${sheet.name.toLowerCase()}\u0000${cellKey(r, c)}`
    if (this.cache.has(key)) return this.cache.get(key)!

    const cell = sheet.cells[cellKey(r, c)]
    if (!cell) return null
    if (!cell.f) return cell.v ?? null

    if (this.evaluating.has(key)) return '#CYCLE!' // 循环引用
    this.evaluating.add(key)
    let out: CellValue
    try {
      // 求值上下文必须绑定**这一张表**：跨表公式在目标表的坐标里解释 A1
      const ctx: EvalCtx = {
        getValue: (rr, cc) => this.valueIn(sheet, rr, cc),
        getSheetValue: this.getSheetValue,
        sheetSize: this.sheetSize,
      }
      out = evalAst(parse(cell.f), ctx)
    } catch (err) {
      out = err instanceof Error && err.message.startsWith('#') ? err.message : '#VALUE!'
      // 子集外公式（导入的 VLOOKUP/SUMIFS/TEXTJOIN…）+ 带缓存值 → 显示缓存值，
      // 否则打开含这类公式的 xlsx 会满屏 #NAME?
      if (OUT_OF_SUBSET_ERRORS.has(out) && cell.v !== undefined && cell.v !== null) {
        out = cell.v
      }
    } finally {
      this.evaluating.delete(key)
    }
    this.cache.set(key, out)
    return out
  }

  /** EvalCtx 适配（公式引用其他单元格时递归取终值） */
  getValue = (r: number, c: number): CellValue => this.value(r, c)
}

/** 求值器需要的最小工作表形状（避免 sheet-formula 依赖完整 SxlSheet 类型的方法面） */
interface SheetLike {
  name: string
  rows: number
  cols: number
  cells: SxlSheet['cells']
}

/**
 * 建求值器：自动带上跨表解析（表名大小写不敏感，与 Excel 一致）。
 * 各调用点都应走这里，否则 `Sheet2!A1` 会退化成 #REF!。
 */
export function createSheetEvaluator(doc: { sheets: SxlSheet[] } | null, sheet: SxlSheet): SheetEvaluator {
  const sheets = doc?.sheets ?? []
  return new SheetEvaluator(sheet, (name) => {
    const lower = name.toLowerCase()
    return sheets.find((s) => s.name.toLowerCase() === lower) ?? null
  })
}

/** 单独求值一个公式字符串（预览/校验用） */
export function evaluateFormula(src: string, ctx: EvalCtx): string | number | boolean | null {
  try {
    const v = evalAst(parse(src), ctx)
    return v
  } catch (err) {
    if (err instanceof Error && isErrorValue(err.message)) return err.message
    return '#VALUE!'
  }
}


