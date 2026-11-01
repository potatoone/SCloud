/**
 * sxl 公式函数回归测试（WPS 常用子集）。
 *
 * 覆盖：条件统计（SUMIF/COUNTIF/AVERAGEIF/COUNTBLANK）、查找引用
 * （VLOOKUP/INDEX/MATCH）、逻辑与信息（IFERROR/IS*）、统计
 * （MEDIAN/STDEV/LARGE/SMALL/RANK）、数学（MOD/INT/ROUNDUP/ROUNDDOWN/POWER）、
 * 日期（DATE/YEAR/MONTH/DAY/WEEKDAY/DATEDIF）、文本（MID/SUBSTITUTE/VALUE/FIND/SEARCH）。
 *
 * @see frontend/src/lib/office/sheet-formula.ts
 */
import { describe, expect, it } from 'vitest'
import { a1ToRC, cellKey, createSheetEvaluator, type SxlSheet } from '@/lib/office/sheet-model'
import { evaluateFormula, type EvalCtx } from '@/lib/office/sheet-formula'

type CellValue = string | number | boolean | null

/** 'r:c' → 值；cellKey 与实现同口径，避免手写下标的偏移错误 */
function ctxOf(cells: Record<string, CellValue>): EvalCtx {
  return { getValue: (r, c) => cells[cellKey(r, c)] ?? null }
}

/** A1 记号 → 'r:c'（列号按 26 进制展开，支持 AA 之类） */
function a1Key(a1: string): string {
  const m = /^([A-Za-z]+)(\d+)$/.exec(a1)
  if (!m) throw new Error(`bad a1: ${a1}`)
  const c = [...m[1]!.toUpperCase()].reduce((acc, ch) => acc * 26 + (ch.charCodeAt(0) - 64), 0) - 1
  return cellKey(Number(m[2]) - 1, c)
}

/** 求值：entries 按 A1 记号给值（如 { A1: 1, B2: 'x' }） */
const ev = (src: string, entries: Record<string, CellValue> = {}): CellValue => {
  const map: Record<string, CellValue> = {}
  for (const [a1, v] of Object.entries(entries)) map[a1Key(a1)] = v
  return evaluateFormula(src, ctxOf(map))
}

/** 建多表文档：sheets = { 表名: { A1: 值 } }，formulas = { 表名: { A1: '公式体' } } */
function multiDoc(
  sheets: Record<string, Record<string, CellValue>>,
  formulas: Record<string, Record<string, string>> = {},
): { sheets: SxlSheet[] } {
  const doc = {
    sheets: Object.entries(sheets).map(([name, entries]) => {
      const cells: SxlSheet['cells'] = {}
      for (const [a1, v] of Object.entries(entries)) cells[a1Key(a1)] = { v }
      const sheet: SxlSheet = { name, rows: 100, cols: 26, cells }
      return sheet
    }),
  }
  for (const [name, map] of Object.entries(formulas)) {
    const sh = doc.sheets.find((s) => s.name === name)!
    for (const [a1, f] of Object.entries(map)) sh.cells[a1Key(a1)] = { f }
  }
  return doc
}

/** 在指定表上取某个单元格的终值（跨表引用可用） */
function evIn(
  doc: { sheets: SxlSheet[] },
  sheetName: string,
  a1: string,
): CellValue {
  const sh = doc.sheets.find((s) => s.name === sheetName)!
  const rc = a1ToRC(a1)!
  return createSheetEvaluator(doc, sh).value(rc.r, rc.c)
}

describe('sxl 公式 / 跨表引用与整列整行', () => {
  it('跨表取值与运算（表名大小写不敏感）', () => {
    const doc = multiDoc(
      { Sheet1: { C1: null }, Sheet2: { B1: 5 } },
      { Sheet1: { C1: 'Sheet2!B1', D1: 'sheet2!B1*2' } },
    )
    expect(evIn(doc, 'Sheet1', 'C1')).toBe(5)
    expect(evIn(doc, 'Sheet1', 'D1')).toBe(10)
  })

  it('跨表区域聚合 SUM(Sheet2!A1:A3)', () => {
    const doc = multiDoc(
      { Sheet1: { A1: null }, Sheet2: { A1: 1, A2: 2, A3: 3 } },
      { Sheet1: { A1: 'SUM(Sheet2!A1:A3)+1' } },
    )
    expect(evIn(doc, 'Sheet1', 'A1')).toBe(7)
  })

  it('带空格的表名用单引号；不存在的表 → #REF!', () => {
    const doc = multiDoc(
      { Sheet1: { A1: null, B1: null }, '我的 表': { A1: 9 } },
      { Sheet1: { A1: "'我的 表'!A1", B1: 'Nope!A1' } },
    )
    expect(evIn(doc, 'Sheet1', 'A1')).toBe(9)
    expect(evIn(doc, 'Sheet1', 'B1')).toBe('#REF!')
  })

  it('跨表链式引用与跨表循环检测', () => {
    const chain = multiDoc(
      { Sheet1: { A1: null }, Sheet2: { A1: 1 } },
      { Sheet1: { A1: 'Sheet2!C1' }, Sheet2: { C1: 'A1+1' } },
    )
    expect(evIn(chain, 'Sheet1', 'A1')).toBe(2)

    const cycle = multiDoc({ Sheet1: { A1: null }, Sheet2: { A1: null } }, {
      Sheet1: { A1: 'Sheet2!A1' },
      Sheet2: { A1: 'Sheet1!A1' },
    })
    expect(evIn(cycle, 'Sheet1', 'A1')).toBe('#CYCLE!')
  })

  it('整列 A:A 与整行 1:1（按表尺寸展开）', () => {
    // 公式放在第 5 行：既不会被 SUM(1:1) 算进去，也不会因 SUM(A:A) 自引用成环
    const doc = multiDoc(
      { Sheet1: { A1: 1, A2: 2, A3: 3, B1: 10, C1: 20, D5: null, D6: null } },
      {
        Sheet1: {
          D5: 'SUM(A:A)',
          // 整行只算第一行：A1+B1+C1 = 31（不含 A2/A3）
          D6: 'SUM(1:1)',
        },
      },
    )
    expect(evIn(doc, 'Sheet1', 'D5')).toBe(6)
    expect(evIn(doc, 'Sheet1', 'D6')).toBe(31)
  })

  it('跨表整列 Sheet2!A:A', () => {
    const doc = multiDoc(
      { Sheet1: { A1: null }, Sheet2: { A1: 1, A5: 4 } },
      { Sheet1: { A1: 'SUM(Sheet2!A:A)' } },
    )
    expect(evIn(doc, 'Sheet1', 'A1')).toBe(5)
  })

  it('子集外公式带导入缓存值 → 显示缓存值而非 #NAME?', () => {
    const doc = multiDoc({ Sheet1: { A1: 7 } }, { Sheet1: { A1: 'NOT_A_FUNCTION(1)' } })
    const sh = doc.sheets[0]!
    // 模拟导入：公式格带 Excel 缓存值
    sh.cells[a1Key('A1')]!.v = 7
    expect(evIn(doc, 'Sheet1', 'A1')).toBe(7)
  })
})

describe('sxl 公式 / 解析器', () => {
  it('字符串字面量 "-"/"+"/"%"/":" 不当作运算符（历史缺陷回归）', () => {
    // 曾只比对 token 的 value，字符串 "-" 被当成一元负号 → 整条公式 #VALUE!
    expect(ev('SUBSTITUTE("a-b","-","+")')).toBe('a+b')
    expect(ev('CONCAT("a","-")')).toBe('a-')
    expect(ev('IF("-"="-","y","n")')).toBe('y')
    expect(ev('FIND("-","a-b")')).toBe(2)
    expect(ev('LEN("a-b")')).toBe(3)
  })
})

describe('sxl 公式 / 条件统计', () => {
  it('SUMIF：数值条件与文本条件', () => {
    const data = { A1: 1, A2: 2, A3: 3, A4: 4 }
    expect(ev('SUMIF(A1:A4,">2")', data)).toBe(7)
    expect(ev('SUMIF(A1:A4,">=2")', data)).toBe(9)
    expect(ev('SUMIF(A1:A4,1)', data)).toBe(1)
  })

  it('SUMIF：条件区与求和区分离', () => {
    const data = { A1: '甲', A2: '乙', A3: '甲', B1: 10, B2: 20, B3: 30 }
    expect(ev('SUMIF(A1:A3,"甲",B1:B3)', data)).toBe(40)
  })

  it('COUNTIF：文本相等与通配', () => {
    const data = { A1: '苹果', A2: '香蕉', A3: '苹果', A4: '' }
    expect(ev('COUNTIF(A1:A4,"苹果")', data)).toBe(2)
    expect(ev('COUNTIF(A1:A4,"苹*")', data)).toBe(2)
    expect(ev('COUNTIF(A1:A4,"<>苹果")', data)).toBe(2) // 香蕉 + 空格
  })

  it('AVERAGEIF / COUNTBLANK', () => {
    const data = { A1: '甲', A2: '乙', A3: '甲', B1: 10, B2: 20, B3: 40 }
    expect(ev('AVERAGEIF(A1:A3,"甲",B1:B3)', data)).toBe(25)
    expect(ev('COUNTBLANK(A1:A4)', { A1: 1, A2: null, A3: '', A4: 2 })).toBe(2)
  })
})

describe('sxl 公式 / 查找引用', () => {
  const table = { A1: 'a', A2: 'b', A3: 'c', B1: 1, B2: 2, B3: 3 }

  it('VLOOKUP 精确匹配（含缺失 → #N/A）', () => {
    expect(ev('VLOOKUP("b",A1:B3,2,0)', table)).toBe(2)
    expect(ev('VLOOKUP("z",A1:B3,2,0)', table)).toBe('#N/A')
    expect(ev('VLOOKUP("b",A1:B3,3,0)', table)).toBe('#REF!')
  })

  it('INDEX / MATCH', () => {
    expect(ev('INDEX(A1:B3,2,1)', table)).toBe('b')
    expect(ev('MATCH("c",A1:A3)', table)).toBe(3)
    expect(ev('MATCH(9,A1:A3)', table)).toBe('#N/A')
  })
})

describe('sxl 公式 / 逻辑与信息', () => {
  it('IFERROR 兜住错误值', () => {
    expect(ev('IFERROR(1/0,"兜底")')).toBe('兜底')
    expect(ev('IFERROR(2+3,"兜底")')).toBe(5)
    expect(ev('IFERROR(VLOOKUP("z",A1:A2,1,0),"无")', { A1: 1, A2: 2 })).toBe('无')
  })

  it('IS* 系列', () => {
    const data = { A1: 3, A2: 'x', A3: null }
    expect(ev('ISBLANK(A3)', data)).toBe(true)
    expect(ev('ISBLANK(A1)', data)).toBe(false)
    expect(ev('ISNUMBER(A1)', data)).toBe(true)
    expect(ev('ISTEXT(A2)', data)).toBe(true)
    expect(ev('ISERROR(1/0)')).toBe(true)
    expect(ev('ISERROR(1+1)')).toBe(false)
  })
})

describe('sxl 公式 / 统计与数学', () => {
  const data = { A1: 1, A2: 2, A3: 3, A4: 4 }

  it('MEDIAN / STDEV / LARGE / SMALL / RANK', () => {
    expect(ev('MEDIAN(A1:A4)', data)).toBe(2.5)
    expect(ev('STDEV(A1:A4)', data)).toBeCloseTo(1.29099, 4)
    expect(ev('LARGE(A1:A4,2)', data)).toBe(3)
    expect(ev('SMALL(A1:A4,2)', data)).toBe(2)
    expect(ev('RANK(3,A1:A4)', data)).toBe(2) // 降序
    expect(ev('RANK(3,A1:A4,1)', data)).toBe(3) // 升序
  })

  it('MOD / INT / ROUNDUP / ROUNDDOWN / POWER', () => {
    expect(ev('MOD(7,3)')).toBe(1)
    expect(ev('MOD(-3,2)')).toBe(1) // 符号随除数
    expect(ev('INT(-1.5)')).toBe(-2)
    expect(ev('ROUNDUP(1.234,2)')).toBe(1.24)
    expect(ev('ROUNDDOWN(1.239,2)')).toBe(1.23)
    expect(ev('ROUNDUP(-1.5,0)')).toBe(-2)
    expect(ev('POWER(2,10)')).toBe(1024)
  })
})

describe('sxl 公式 / 日期与文本', () => {
  it('DATE / YEAR / MONTH / DAY / WEEKDAY', () => {
    expect(ev('DATE(2024,13,1)')).toBe('2025-01-01') // 月份溢出滚动
    expect(ev('YEAR("2024-03-05")')).toBe(2024)
    expect(ev('MONTH("2024-03-05")')).toBe(3)
    expect(ev('DAY("2024-03-05")')).toBe(5)
    expect(ev('WEEKDAY("2024-01-01")')).toBe(2) // 周一（1=周日）
  })

  it('DATEDIF：Y / M / D / YM', () => {
    expect(ev('DATEDIF("2020-01-01","2023-05-20","Y")')).toBe(3)
    expect(ev('DATEDIF("2020-01-01","2023-05-20","M")')).toBe(40)
    expect(ev('DATEDIF("2020-01-01","2023-05-20","YM")')).toBe(4)
    expect(ev('DATEDIF("2024-01-01","2024-01-11","D")')).toBe(10)
  })

  it('MID / SUBSTITUTE / VALUE / FIND / SEARCH', () => {
    expect(ev('MID("abcdef",2,3)')).toBe('bcd')
    expect(ev('SUBSTITUTE("a-b-c","-","+")')).toBe('a+b+c')
    expect(ev('VALUE("12.5")')).toBe(12.5)
    expect(ev('FIND("b","abc")')).toBe(2)
    expect(ev('SEARCH("B","abc")')).toBe(2) // 忽略大小写
    expect(ev('FIND("x","abc")')).toBe('#VALUE!')
  })
})
