/**
 * sxl / spt 模型 ↔ Y.Doc 编解码单测（**不需要服务端**）。
 *
 * 锁定的核心性质（协作能否用的判据都在这里）：
 * 1. 往返保真：seed → read 得到等价模型（容器落盘前的内容不能变形）；
 * 2. **合并粒度**：sxl 改不同单元格、spt 改不同页时，两端各自的改动都保留 ——
 *    这是"两个人能同时干活"的充要条件，粒度选粗了就会静默丢改动；
 * 3. 差分最小化：prime 之后只写变化的键（否则每次键入都全表重传）；
 * 4. 结构变更正确：增删单元格 / 增删工作表 / 增删页后仍自洽。
 *
 * @see frontend/src/components/office/collab-codec.ts
 */
import * as Y from 'yjs'
import { describe, expect, it } from 'vitest'

import {
  createSptModelPublisher,
  createSxlModelPublisher,
  type ModelPublisher,
} from '@/components/office/collab-codec'
import type { SxlDoc } from '@/lib/office/sheet-model'
import type { SptDoc } from '@/lib/office/slide-model'

/** 样例 sxl（与测试台上传的容器同构） */
function sampleSxl(): SxlDoc {
  return {
    format: 'sxl',
    version: 1,
    sheets: [
      {
        name: 'Sheet1',
        rows: 20,
        cols: 10,
        cells: {
          '0:0': { v: '项目' },
          '0:1': { v: '数量' },
          '1:0': { v: '甲' },
          '1:1': { v: 3 },
          '2:1': { f: 'SUM(B2:B3)' },
        },
        colWidths: { '0': 120 },
        freeze: { rows: 1, cols: 0 },
      },
    ],
    active: 0,
  }
}

/** 样例 spt：两页，第 2 页含图片块 */
function sampleSpt(): SptDoc {
  return {
    format: 'spt',
    version: 1,
    width: 960,
    height: 540,
    slides: [
      { bg: '#ffffff', blocks: [{ type: 'shape', shape: 'rect', x: 0, y: 0, w: 10, h: 10 }] },
      {
        blocks: [
          { type: 'text', x: 10, y: 10, w: 100, h: 20, lines: [{ spans: [{ text: '页2' }] }] },
          { type: 'image', x: 200, y: 200, w: 64, h: 64, src: 'assets/pic.png' },
        ],
      },
    ],
  }
}

/** 建一个已播种的 Y.Doc + 发布器 */
function seededSxl(model: SxlDoc): {
  doc: Y.Doc
  publisher: ReturnType<typeof createSxlModelPublisher>
} {
  const doc = new Y.Doc()
  const publisher = createSxlModelPublisher()
  doc.transact(() => publisher.seed(doc, model))
  return { doc, publisher }
}

function seededSpt(model: SptDoc): {
  doc: Y.Doc
  publisher: ReturnType<typeof createSptModelPublisher>
} {
  const doc = new Y.Doc()
  const publisher = createSptModelPublisher()
  doc.transact(() => publisher.seed(doc, model))
  return { doc, publisher }
}

/** 深拷贝（避免用例之间共享模型对象） */
function clone<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T
}

/**
 * 交换两端自基线以来的全部增量（模拟两端各自离线改完后重连）。
 * 调用前两端必须**共享同一份基线**（见 joinRoom）。
 */
function exchange(a: Y.Doc, b: Y.Doc): void {
  const svA = Y.encodeStateVector(a)
  const svB = Y.encodeStateVector(b)
  const updA = Y.encodeStateAsUpdate(a, svB)
  const updB = Y.encodeStateAsUpdate(b, svA)
  Y.applyUpdate(a, updB)
  Y.applyUpdate(b, updA)
}

/**
 * 后加入的一端：采纳房间已有状态并建立发布基线。
 *
 * **不能各自 seed**：两个 Y.Doc 独立播种同一份内容会得到两套独立的结构
 * （Y.Array 里两张表并存），合并后内容翻倍 —— 这正是生产里"随机退避 +
 * 二次确认"要防的播种竞态。真实流程永远只有一个播种者。
 */
function joinRoom<T>(
  source: Y.Doc,
  makePublisher: () => ModelPublisher<T>,
): { doc: Y.Doc; publisher: ModelPublisher<T> } {
  const doc = new Y.Doc()
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(source))
  const publisher = makePublisher()
  publisher.prime(publisher.read(doc))
  return { doc, publisher }
}

describe('sxl 模型编解码（单元格粒度）', () => {
  // 说明：真实协作里只有一个播种者，其余端加入房间后采纳房间状态
  // （见 helpers 的 joinRoom 与 collab-model 的播种抖动 + 二次确认）。
  it('空房间判定：未播种为空，播种后非空', () => {
    const publisher = createSxlModelPublisher()
    expect(publisher.isEmpty(new Y.Doc())).toBe(true)
    const { doc } = seededSxl(sampleSxl())
    expect(publisher.isEmpty(doc)).toBe(false)
  })

  it('未播种时 read 抛错（调用方据此回退单机）', () => {
    const publisher = createSxlModelPublisher()
    expect(() => publisher.read(new Y.Doc())).toThrow(/empty/)
  })

  it('往返保真：值 / 公式 / 样式 / 结构字段都不丢', () => {
    const model = sampleSxl()
    const sheet = model.sheets[0]!
    sheet.cells['0:0'] = { v: '项目', s: { bold: true, numFmt: 'currency', border: { top: true } } }
    sheet.merges = ['A5:B6']
    sheet.autoFilter = {
      ref: 'A1:B3',
      criteria: { '1': { kind: 'text', op: 'contains', value: '甲' } },
    }
    const { doc, publisher } = seededSxl(model)
    const read = publisher.read(doc)
    expect(read.sheets).toEqual(model.sheets)
    // active 是**每端自己的 UI 状态**（打开时停在哪张表），刻意不进 Y.Doc：
    // 同步它会让 A 切表把 B 的视图也拽走。
    expect(read).not.toHaveProperty('active')
  })

  it('单元格粒度：两端各改不同单元格，互不覆盖（协作的核心性质）', () => {
    const base = sampleSxl()
    // A 是播种者，B 后加入采纳房间状态（生产里只有一个播种者）
    const a = seededSxl(clone(base))
    const b = joinRoom<SxlDoc>(a.doc, createSxlModelPublisher)
    const modelA = clone(base)
    modelA.sheets[0]!.cells['1:0'] = { v: '甲改' }
    a.publisher.publish(a.doc, modelA)
    const modelB = clone(base)
    modelB.sheets[0]!.cells['1:1'] = { v: 99 }
    b.publisher.publish(b.doc, modelB)
    exchange(a.doc, b.doc)
    // 收敛且两处改动都在
    expect(a.publisher.read(a.doc)).toEqual(b.publisher.read(b.doc))
    const merged = a.publisher.read(a.doc)
    expect(merged.sheets).toHaveLength(1)
    expect(merged.sheets[0]!.cells['1:0']).toEqual({ v: '甲改' })
    expect(merged.sheets[0]!.cells['1:1']).toEqual({ v: 99 })
  })

  it('同一单元格并发写：按 CRDT 收敛到同一值（不产生两份）', () => {
    const base = sampleSxl()
    const a = seededSxl(clone(base))
    const b = joinRoom<SxlDoc>(a.doc, createSxlModelPublisher)
    const mA = clone(base)
    mA.sheets[0]!.cells['1:1'] = { v: 'A' }
    a.publisher.publish(a.doc, mA)
    const mB = clone(base)
    mB.sheets[0]!.cells['1:1'] = { v: 'B' }
    b.publisher.publish(b.doc, mB)
    exchange(a.doc, b.doc)
    const merged = a.publisher.read(a.doc)
    expect(['A', 'B']).toContain(merged.sheets[0]!.cells['1:1']!.v)
    expect(Object.keys(merged.sheets[0]!.cells).filter((k) => k === '1:1')).toHaveLength(1)
  })

  it('删除单元格会真正删键（不会残留旧值）', () => {
    const model = sampleSxl()
    const { doc, publisher } = seededSxl(model)
    const next = clone(model)
    delete next.sheets[0]!.cells['1:0']
    doc.transact(() => publisher.publish(doc, next))
    expect(publisher.read(doc).sheets[0]!.cells['1:0']).toBeUndefined()
  })

  it('prime 之后的发布只写变化的单元格键（不重传全表）', () => {
    const model = sampleSxl()
    const source = seededSxl(clone(model))
    // 目标端从源端同步全量并建立基线（模拟"加入已有房间"）
    const target = joinRoom<SxlDoc>(source.doc, createSxlModelPublisher)
    // 直接观察单元格表：本次发布只应触碰被改的那一个键
    const cellsMap = target.doc.getArray<Y.Map<unknown>>('sxlSheets').get(0)!.get('cells') as Y.Map<string>
    const touched: string[] = []
    cellsMap.observe((e) => {
      touched.push(...e.keysChanged)
    })
    const next = clone(model)
    next.sheets[0]!.cells['1:1'] = { v: 42 }
    target.doc.transact(() => target.publisher.publish(target.doc, next))
    expect(touched).toEqual(['1:1'])
  })

  it('增删工作表触发整表重建且内容正确', () => {
    const model = sampleSxl()
    const { doc, publisher } = seededSxl(model)
    const next = clone(model)
    next.sheets.push({ name: 'Sheet2', rows: 5, cols: 5, cells: { '0:0': { v: '新表' } } })
    doc.transact(() => publisher.publish(doc, next))
    let read = publisher.read(doc)
    expect(read.sheets).toHaveLength(2)
    expect(read.sheets[1]!.cells['0:0']).toEqual({ v: '新表' })
    next.sheets.pop()
    doc.transact(() => publisher.publish(doc, next))
    read = publisher.read(doc)
    expect(read.sheets).toHaveLength(1)
    expect(read.sheets[0]!.cells['1:1']).toEqual({ v: 3 })
  })

  it('结构字段（行高 / 冻结 / 合并 / 保护）随发布同步', () => {
    const model = sampleSxl()
    const { doc, publisher } = seededSxl(model)
    const next = clone(model)
    next.sheets[0]!.rowHeights = { '0': 40 }
    next.sheets[0]!.freeze = { rows: 2, cols: 1 }
    next.sheets[0]!.merges = ['A1:B1']
    next.sheets[0]!.protected = true
    doc.transact(() => publisher.publish(doc, next))
    const sheet = publisher.read(doc).sheets[0]!
    expect(sheet.rowHeights).toEqual({ '0': 40 })
    expect(sheet.freeze).toEqual({ rows: 2, cols: 1 })
    expect(sheet.merges).toEqual(['A1:B1'])
    expect(sheet.protected).toBe(true)
  })

  it('sxl 不引用任何资产', () => {
    expect(createSxlModelPublisher().assetNames(sampleSxl())).toEqual([])
  })
})

describe('spt 模型编解码（按页粒度）', () => {
  it('空房间判定与 read 抛错', () => {
    const publisher = createSptModelPublisher()
    expect(publisher.isEmpty(new Y.Doc())).toBe(true)
    expect(() => publisher.read(new Y.Doc())).toThrow(/empty/)
    const { doc } = seededSpt(sampleSpt())
    expect(publisher.isEmpty(doc)).toBe(false)
  })

  it('往返保真：页 / 块 / 画布尺寸都不丢', () => {
    const model = sampleSpt()
    const { doc, publisher } = seededSpt(model)
    expect(publisher.read(doc)).toEqual(model)
  })

  it('按页粒度：两端各改不同页，互不覆盖', () => {
    const base = sampleSpt()
    const a = seededSpt(clone(base))
    const b = joinRoom<SptDoc>(a.doc, createSptModelPublisher)
    const mA = clone(base)
    mA.slides[0]!.blocks.push({ type: 'shape', shape: 'ellipse', x: 5, y: 5, w: 5, h: 5 })
    a.publisher.publish(a.doc, mA)
    const mB = clone(base)
    mB.slides[1]!.blocks.push({ type: 'shape', shape: 'rect', x: 9, y: 9, w: 9, h: 9 })
    b.publisher.publish(b.doc, mB)
    exchange(a.doc, b.doc)
    const merged = a.publisher.read(a.doc)
    expect(merged).toEqual(b.publisher.read(b.doc))
    expect(merged.slides).toHaveLength(2)
    expect(merged.slides[0]!.blocks).toHaveLength(2)
    expect(merged.slides[1]!.blocks).toHaveLength(3)
  })

  it('增页 / 删页后页序与内容自洽', () => {
    const model = sampleSpt()
    const { doc, publisher } = seededSpt(model)
    const next = clone(model)
    next.slides.push({ blocks: [{ type: 'shape', shape: 'rect', x: 1, y: 1, w: 1, h: 1 }] })
    doc.transact(() => publisher.publish(doc, next))
    expect(publisher.read(doc).slides).toHaveLength(3)
    // 删掉首页（内含图片块的那页留到最后验证是否被正确保留）
    next.slides.shift()
    doc.transact(() => publisher.publish(doc, next))
    const read = publisher.read(doc)
    expect(read.slides).toHaveLength(2)
    // 新的第 1 页应是原第 2 页（含图片块）
    expect(read.slides[0]!.blocks.some((blk) => blk.type === 'image')).toBe(true)
    // 新的第 2 页应是刚追加的空白形状页
    expect(read.slides[1]!.blocks).toHaveLength(1)
  })

  it('调页序：按新顺序还原（Y.Map 迭代序不等于页序）', () => {
    const model = sampleSpt()
    const { doc, publisher } = seededSpt(model)
    const next = clone(model)
    next.slides.reverse()
    doc.transact(() => publisher.publish(doc, next))
    const read = publisher.read(doc)
    expect(read.slides[0]!.blocks.some((b) => b.type === 'image')).toBe(true)
  })

  it('资产名收集：只取 assets/ 前缀的图片块', () => {
    const model = sampleSpt()
    expect(createSptModelPublisher().assetNames(model)).toEqual(['pic.png'])
    model.slides[1]!.blocks.push({ type: 'image', x: 0, y: 0, w: 1, h: 1, src: 'https://x/y.png' })
    expect(createSptModelPublisher().assetNames(model)).toEqual(['pic.png'])
  })
})


