/**
 * sxl 数据模型单元测试：公式求值 + 行列结构操作。
 *
 * 结构操作（增删 / 移动 / 合并 / 排序）必须同时维护 cells、merges、行高列宽，
 * 否则渲染层会拿到不自洽的几何（悬空 rowspan、错位合并）。这里锁定这些不变式。
 *
 * @see frontend/src/lib/office/sheet-model.ts
 */
import { describe, expect, it } from 'vitest'
import {
  SheetEvaluator,
  cellKey,
  computeFilterHiddenRows,
  deleteCols,
  deleteRows,
  displayValue,
  filterRange,
  insertCols,
  insertRefIntoFormula,
  insertRows,
  mergeRange,
  moveCol,
  moveRow,
  shiftFormulaRefs,
  sortRows,
  uniqueFilterValues,
  unmergeRange,
  type FilterValue,
  type SxlSheet,
} from '@/lib/office/sheet-model'

function sheet(overrides: Partial<SxlSheet> = {}): SxlSheet {
  return { name: 'Sheet1', rows: 5, cols: 4, cells: {}, ...overrides }
}

describe('公式求值', () => {
  it('聚合函数跳过区域内的文本（Excel 语义，不报 #VALUE!）', () => {
    const s = sheet({
      cells: {
        [cellKey(0, 0)]: { v: '品名' },
        [cellKey(1, 0)]: { v: 10 },
        [cellKey(2, 0)]: { v: 20 },
        [cellKey(3, 0)]: { f: 'SUM(A2:A3)' },
      },
    })
    const ev = new SheetEvaluator(s)
    expect(ev.value(3, 0)).toBe(30)
  })

  it('除零与错误值沿引用链传播', () => {
    const s = sheet({
      cells: {
        [cellKey(0, 0)]: { f: '1/0' },
        [cellKey(1, 0)]: { f: 'A1+1' },
      },
    })
    const ev = new SheetEvaluator(s)
    expect(ev.value(0, 0)).toBe('#DIV/0!')
    expect(ev.value(1, 0)).toBe('#DIV/0!')
  })

  it('循环引用返回 #CYCLE! 而不是栈溢出', () => {
    const s = sheet({
      cells: {
        [cellKey(0, 0)]: { f: 'B1' },
        [cellKey(0, 1)]: { f: 'A1' },
      },
    })
    const ev = new SheetEvaluator(s)
    expect(ev.value(0, 0)).toBe('#CYCLE!')
  })

  it('编辑后 invalidate 才重算（缓存语义）', () => {
    const s = sheet({ cells: { [cellKey(0, 0)]: { v: 1 }, [cellKey(0, 1)]: { f: 'A1*2' } } })
    const ev = new SheetEvaluator(s)
    expect(ev.value(0, 1)).toBe(2)
    s.cells[cellKey(0, 0)] = { v: 5 }
    ev.invalidate()
    expect(ev.value(0, 1)).toBe(10)
  })
})

describe('行结构操作', () => {
  it('插入行：下方单元格整体下移，行高同步平移', () => {
    const s = sheet({
      cells: { [cellKey(0, 0)]: { v: 'a' }, [cellKey(1, 0)]: { v: 'b' } },
      rowHeights: { '0': 40 },
    })
    insertRows(s, 1)
    expect(s.rows).toBe(6)
    expect(s.cells[cellKey(0, 0)]?.v).toBe('a')
    expect(s.cells[cellKey(1, 0)]).toBeUndefined()
    expect(s.cells[cellKey(2, 0)]?.v).toBe('b')
    expect(s.rowHeights?.['0']).toBe(40) // 插入点之前不动
    expect(s.rowHeights?.['1']).toBeUndefined()
  })

  it('插入行：跨越插入点的合并区随之展开', () => {
    const s = sheet({ merges: ['A1:A3'] })
    insertRows(s, 2)
    expect(s.merges).toEqual(['A1:A4'])
  })

  it('删除行：行内单元格随行消失，下方上移', () => {
    const s = sheet({
      cells: { [cellKey(0, 0)]: { v: 'a' }, [cellKey(1, 0)]: { v: 'b' }, [cellKey(2, 0)]: { v: 'c' } },
      rowHeights: { '2': 60 },
    })
    deleteRows(s, 1)
    expect(s.rows).toBe(4)
    expect(s.cells[cellKey(1, 0)]?.v).toBe('c')
    expect(s.rowHeights?.['1']).toBe(60)
  })

  it('删除行：跨越删除点的合并区收缩，整行落在删除区的合并区丢弃', () => {
    // A1:A3 覆盖 0..2，删掉第 2 行后收缩为 A1:A2；B2:B2 整行被删 → 丢弃
    const s = sheet({ merges: ['A1:A3', 'B2:B2'] })
    deleteRows(s, 1)
    expect(s.merges).toEqual(['A1:A2'])
  })

  it('不会把表删空（rows 至少为 1）', () => {
    const s = sheet({ rows: 2 })
    deleteRows(s, 0, 2)
    expect(s.rows).toBe(2)
  })

  it('行移动：两行内容与行高整体互换', () => {
    const s = sheet({
      cells: { [cellKey(0, 0)]: { v: 'a' }, [cellKey(1, 0)]: { v: 'b' } },
      rowHeights: { '0': 40, '1': 80 },
    })
    moveRow(s, 0, 1)
    expect(s.cells[cellKey(0, 0)]?.v).toBe('b')
    expect(s.cells[cellKey(1, 0)]?.v).toBe('a')
    expect(s.rowHeights?.['0']).toBe(80)
    expect(s.rowHeights?.['1']).toBe(40)
  })
})

describe('列结构操作', () => {
  it('插入列：右侧单元格右移，列宽同步平移', () => {
    const s = sheet({
      cells: { [cellKey(0, 0)]: { v: 'a' }, [cellKey(0, 1)]: { v: 'b' } },
      colWidths: { '1': 200 },
    })
    insertCols(s, 1)
    expect(s.cols).toBe(5)
    expect(s.cells[cellKey(0, 2)]?.v).toBe('b')
    expect(s.colWidths?.['2']).toBe(200)
  })

  it('删除列：列内单元格消失，右侧左移', () => {
    const s = sheet({ cells: { [cellKey(0, 0)]: { v: 'a' }, [cellKey(0, 1)]: { v: 'b' } } })
    deleteCols(s, 0)
    expect(s.cols).toBe(3)
    expect(s.cells[cellKey(0, 0)]?.v).toBe('b')
  })

  it('列移动：两列内容互换', () => {
    const s = sheet({ cells: { [cellKey(0, 0)]: { v: 'a' }, [cellKey(0, 1)]: { v: 'b' } } })
    moveCol(s, 0, 1)
    expect(s.cells[cellKey(0, 0)]?.v).toBe('b')
    expect(s.cells[cellKey(0, 1)]?.v).toBe('a')
  })
})

describe('合并与排序', () => {
  it('合并保留左上角并清理被覆盖格', () => {
    const s = sheet({
      cells: {
        [cellKey(0, 0)]: { v: 'keep' },
        [cellKey(0, 1)]: { v: 'drop' },
        [cellKey(1, 0)]: { v: 'drop' },
        [cellKey(1, 1)]: { v: 'drop' },
      },
    })
    expect(mergeRange(s, 0, 0, 1, 1)).toBe(true)
    expect(s.merges).toEqual(['A1:B2'])
    expect(s.cells[cellKey(0, 0)]?.v).toBe('keep')
    expect(s.cells[cellKey(1, 1)]).toBeUndefined()
  })

  it('单格选区不构成合并', () => {
    const s = sheet()
    expect(mergeRange(s, 2, 2, 2, 2)).toBe(false)
    expect(s.merges).toBeUndefined()
  })

  it('取消合并只影响相交区域', () => {
    const s = sheet({ merges: ['A1:B2', 'D1:D2'] })
    unmergeRange(s, 0, 0, 0, 0)
    expect(s.merges).toEqual(['D1:D2'])
  })

  it('升序排序：数值优先，空值恒排末尾', () => {
    const s = sheet({
      cells: {
        [cellKey(0, 0)]: { v: 3 },
        [cellKey(1, 0)]: { v: '苹果' },
        [cellKey(2, 0)]: { v: 1 },
      },
    })
    sortRows(s, 0, 0, 2, 0, 'asc')
    expect(s.cells[cellKey(0, 0)]?.v).toBe(1)
    expect(s.cells[cellKey(1, 0)]?.v).toBe(3)
    expect(s.cells[cellKey(2, 0)]?.v).toBe('苹果')
  })

  it('降序排序是升序的逆序（同列整行搬移）', () => {
    const s = sheet({
      cells: {
        [cellKey(0, 0)]: { v: 1 }, [cellKey(0, 1)]: { v: '一' },
        [cellKey(1, 0)]: { v: 2 }, [cellKey(1, 1)]: { v: '二' },
      },
    })
    sortRows(s, 0, 0, 1, 1, 'desc')
    expect(s.cells[cellKey(0, 0)]?.v).toBe(2)
    expect(s.cells[cellKey(0, 1)]?.v).toBe('二')
    expect(s.cells[cellKey(1, 0)]?.v).toBe(1)
    expect(s.cells[cellKey(1, 1)]?.v).toBe('一')
  })
})

describe('填充时的公式引用平移', () => {
  it('区域与单格引用按位移平移', () => {
    expect(shiftFormulaRefs('SUM(A1:A3)', 1, 0)).toBe('SUM(A2:A4)')
    expect(shiftFormulaRefs('B2*2', 0, 1)).toBe('C2*2')
    expect(shiftFormulaRefs('SUM(B2:B4)+1', 2, 0)).toBe('SUM(B4:B6)+1')
  })

  it('$ 绝对引用部分不平移', () => {
    expect(shiftFormulaRefs('$A$1', 3, 3)).toBe('$A$1')
    expect(shiftFormulaRefs('$A1', 1, 5)).toBe('$A2')
    expect(shiftFormulaRefs('A$1', 1, 1)).toBe('B$1')
  })

  it('字符串字面量与函数名不被误替换', () => {
    // "A1" 是文本不是引用；LOG10 是函数名（跟着左括号）
    expect(shiftFormulaRefs('CONCAT("A1","B2")', 1, 1)).toBe('CONCAT("A1","B2")')
    expect(shiftFormulaRefs('LOG10(2)', 1, 1)).toBe('LOG10(2)')
  })

  it('越界引用保留原样（交给求值报 #REF!）', () => {
    expect(shiftFormulaRefs('A1', -1, 0)).toBe('A1')
  })

  it('零位移直接返回原文', () => {
    expect(shiftFormulaRefs('SUM(A1:A3)', 0, 0)).toBe('SUM(A1:A3)')
  })
})

describe('引用拾取的插入规则', () => {
  it('空公式 / 未闭合括号：插到插入点', () => {
    expect(insertRefIntoFormula('=', 1, 1, 'A1')).toEqual({ value: '=A1', caret: 3 })
    expect(insertRefIntoFormula('=SUM(', 5, 5, 'A1:B3')).toEqual({ value: '=SUM(A1:B3', caret: 10 })
  })

  it('紧邻在前的引用被覆盖（连点两格 = 改引用，不拼成 A1B2）', () => {
    expect(insertRefIntoFormula('=SUM(A1', 7, 7, 'B2')).toEqual({ value: '=SUM(B2', caret: 7 })
    // 运算符之后是"新增"而不是覆盖
    expect(insertRefIntoFormula('=A1+', 4, 4, 'C3')).toEqual({ value: '=A1+C3', caret: 6 })
    // 整个区间也算一个 token
    expect(insertRefIntoFormula('A1:B2', 5, 5, 'D4:E5')).toEqual({ value: 'D4:E5', caret: 5 })
  })

  it('函数名不被当成引用吃掉', () => {
    expect(insertRefIntoFormula('=SUM', 4, 4, 'A1')).toEqual({ value: '=SUMA1', caret: 6 })
  })

  it('有选中内容时替换选区（进编辑默认全选，否则插入点会落在 0 位）', () => {
    expect(insertRefIntoFormula('=SUM(A1:A3)', 0, 11, 'B2')).toEqual({ value: 'B2', caret: 2 })
    expect(insertRefIntoFormula('=A1+', 1, 3, 'B2')).toEqual({ value: '=B2+', caret: 3 })
  })

  it('插入点越界时夹取到文本长度内', () => {
    // 夹取到末尾（末尾不是引用 token → 追加）
    expect(insertRefIntoFormula('=SUM(', 99, 99, 'A1')).toEqual({ value: '=SUM(A1', caret: 7 })
    // 末尾正好是引用时按"覆盖末端引用"处理，与是否越界无关
    expect(insertRefIntoFormula('=A1', 99, 99, 'B2')).toEqual({ value: '=B2', caret: 3 })
    // 负数插入点夹到 0
    expect(insertRefIntoFormula('=A1', -5, -5, 'B2')).toEqual({ value: 'B2=A1', caret: 2 })
  })
})

describe('自动筛选', () => {
  /** 字面值表 → FilterValue 读取器（不跑公式求值器，锁定纯比较语义） */
  const reader =
    (cells: Record<string, string | number>) =>
    (r: number, c: number): FilterValue | null => {
      const v = cells[cellKey(r, c)]
      return v === undefined ? null : { raw: v, text: String(v) }
    }
  const range = { r1: 0, c1: 0, r2: 4, c2: 1 }

  it('filterRange 解析 A1 记法，非法 ref → null', () => {
    expect(filterRange({ ref: 'B2:D9' })).toEqual({ r1: 1, c1: 1, r2: 8, c2: 3 })
    expect(filterRange({ ref: '' })).toBeNull()
    expect(filterRange(undefined)).toBeNull()
  })

  it('值列表按显示文本比对（首行是表头，不参与判定）', () => {
    const cells = {
      [cellKey(0, 0)]: '品名',
      [cellKey(1, 0)]: '苹果',
      [cellKey(2, 0)]: '香蕉',
      [cellKey(3, 0)]: '苹果',
      [cellKey(4, 0)]: '梨',
    }
    const hidden = computeFilterHiddenRows(
      range,
      { '0': { kind: 'values', values: ['苹果'] } },
      reader(cells),
    )
    expect(hidden).toEqual([2, 4])
    // 全选 = 不过滤
    expect(
      computeFilterHiddenRows(
        range,
        { '0': { kind: 'values', values: ['苹果', '香蕉', '梨'] } },
        reader(cells),
      ),
    ).toEqual([])
  })

  it('文本条件大小写不敏感；为空 / 非空按文本判', () => {
    const cells = {
      [cellKey(0, 0)]: 'x',
      [cellKey(1, 0)]: 'Alpha',
      [cellKey(2, 0)]: 'beta',
    }
    const r = reader(cells)
    expect(computeFilterHiddenRows(range, { '0': { kind: 'text', op: 'contains', value: 'ALP' } }, r)).toEqual([2, 3, 4])
    expect(computeFilterHiddenRows(range, { '0': { kind: 'text', op: 'beginsWith', value: 'be' } }, r)).toEqual([1, 3, 4])
    // 「为空」隐藏的是**有内容**的行（3 / 4 行没有单元格 → 视为空白，保留）
    expect(computeFilterHiddenRows(range, { '0': { kind: 'text', op: 'empty' } }, r)).toEqual([1, 2])
    expect(computeFilterHiddenRows(range, { '0': { kind: 'text', op: 'notEmpty' } }, r)).toEqual([3, 4])
  })

  it('数值条件：非数值单元格一律不满足（Excel 同）', () => {
    const cells = {
      [cellKey(0, 0)]: 'n',
      [cellKey(1, 0)]: 10,
      [cellKey(2, 0)]: 'abc',
      [cellKey(3, 0)]: 30,
    }
    const r = reader(cells)
    expect(computeFilterHiddenRows(range, { '0': { kind: 'number', op: 'gt', value: 20 } }, r)).toEqual([1, 2, 4])
    expect(computeFilterHiddenRows(range, { '0': { kind: 'number', op: 'between', value: 30, value2: 5 } }, r)).toEqual([2, 4])
  })

  it('多列条件是 AND；没有条件的列不参与', () => {
    const cells = {
      [cellKey(0, 0)]: 'a',
      [cellKey(0, 1)]: 'b',
      [cellKey(1, 0)]: 'x',
      [cellKey(1, 1)]: 1,
      [cellKey(2, 0)]: 'y',
      [cellKey(2, 1)]: 2,
    }
    const hidden = computeFilterHiddenRows(
      range,
      {
        '0': { kind: 'text', op: 'equals', value: 'x' },
        '1': { kind: 'number', op: 'gt', value: 0 },
      },
      reader(cells),
    )
    expect(hidden).toEqual([2, 3, 4])
  })

  it('条件列号落在筛选区外时忽略（不误伤整表）', () => {
    const cells = { [cellKey(0, 0)]: 'h', [cellKey(1, 0)]: 'a' }
    expect(
      computeFilterHiddenRows(range, { '9': { kind: 'values', values: ['zzz'] } }, reader(cells)),
    ).toEqual([])
  })

  it('去重值列表按文本序并带计数', () => {
    const cells = {
      [cellKey(0, 0)]: 'h',
      [cellKey(1, 0)]: 'b',
      [cellKey(2, 0)]: 'a',
      [cellKey(3, 0)]: 'b',
      [cellKey(4, 0)]: 'b',
    }
    expect(uniqueFilterValues(range, 0, reader(cells))).toEqual([
      { text: 'a', count: 1 },
      { text: 'b', count: 3 },
    ])
  })

  it('增删行后筛选区与隐藏行记录同步平移，被删行的记录丢弃', () => {
    const s = sheet({
      autoFilter: {
        ref: 'A1:B3',
        criteria: { '1': { kind: 'values', values: ['x'] } },
        hiddenRows: [2],
      },
    })
    insertRows(s, 1, 2)
    expect(s.autoFilter?.ref).toBe('A1:B5')
    expect(s.autoFilter?.hiddenRows).toEqual([4])
    // 删掉被筛选隐藏的那一行：记录必须丢弃，否则会指向顶上来的另一行
    deleteRows(s, 4, 1)
    expect(s.autoFilter?.hiddenRows).toBeUndefined()
    expect(s.autoFilter?.ref).toBe('A1:B5')
  })

  it('增删列后条件列号平移，被删列的条件丢弃', () => {
    const s = sheet({ autoFilter: { ref: 'A1:D5', criteria: { '2': { kind: 'text', op: 'empty' } } } })
    insertCols(s, 0, 1)
    expect(s.autoFilter?.ref).toBe('B1:E5')
    expect(Object.keys(s.autoFilter?.criteria ?? {})).toEqual(['3'])
    deleteCols(s, 3, 1)
    expect(s.autoFilter?.criteria).toEqual({})
    expect(s.autoFilter?.ref).toBe('B1:D5')
  })

  it('列移动后条件跟着列走', () => {
    const s = sheet({ autoFilter: { ref: 'A1:C5', criteria: { '1': { kind: 'text', op: 'notEmpty' } } } })
    moveCol(s, 1, 2)
    expect(Object.keys(s.autoFilter?.criteria ?? {})).toEqual(['2'])
  })

  it('行移动后隐藏行记录跟着行走', () => {
    const s = sheet({ autoFilter: { ref: 'A1:B5', hiddenRows: [1, 3] } })
    // 1 ↔ 3 互换：集合本身不变
    moveRow(s, 1, 3)
    expect(s.autoFilter?.hiddenRows).toEqual([1, 3])
    // 3 → 0 互换：原来的第 3 行（隐藏）跑到第 0 行
    moveRow(s, 3, 0)
    expect(s.autoFilter?.hiddenRows).toEqual([0, 1])
  })
})

describe('显示格式化', () => {
  it('numFmt 感知（百分比 / 千分位 / 货币）', () => {
    expect(displayValue(0.5, { numFmt: 'percent' })).toBe('50%')
    expect(displayValue(1234.5, { numFmt: 'thousands' })).toBe('1,234.50')
    expect(displayValue(1234.5, { numFmt: 'currency' })).toBe('¥1,234.50')
    expect(displayValue(null)).toBe('')
  })
})
