/**
 * 文档模型 ↔ Y.Doc 的映射（sxl / spt 协作用）。
 *
 * swd 走 y-prosemirror（正文按 ProseMirror 节点做细粒度 CRDT），而 sxl / spt
 * 是自研 canvas 模型、没有可映射的节点结构，只能自行决定 CRDT 粒度：
 *
 * | 格式 | 粒度 | Y.Doc 键 |
 * |---|---|---|
 * | sxl | **单元格**（值 / 公式 / 样式各自一个键） + 表级结构字段 | `sxlSheets`（Y.Array<Y.Map>） |
 * | spt | **页**（一页一个键） + 画布尺寸 | `sptSlides` / `sptCanvas`（Y.Map） |
 *
 * 粒度取舍：
 * - sxl 落到单元格是刚需：两个人各改不同单元格是最典型的协作场景，整表 LWW
 *   会让其中一人的输入凭空消失。表级结构（行列数 / 合并 / 行高列宽 / 筛选 /
 *   保护）粒度较粗 —— 结构操作（插行、排序）仍会整表重写；相对低频，且此时
 *   "谁的意图正确"本就难判定，粗粒度是合理取舍。
 * - spt 落到页：同一页内两个形状同时被拖动仍会互相覆盖（块没有稳定 id，按块
 *   做键要改模型与 pptx 导入导出，代价远大于收益）。不同页互不干扰，已能覆盖
 *   "一份演示多人同时翻页 / 改不同章节"的常见场景。
 *
 * 无论哪种粒度，写入都走**影子快照差分**（shadow）：发布时只写与上次发布
 * 不同的键。影子存**字符串**而非模型引用 —— 编辑器会原地改模型对象
 * （`sheet.cells[k].s = …`），影子若持有同一引用就再也发现不了改动。
 */
import * as Y from 'yjs'

import type { SxlCell, SxlDoc, SxlSheet } from '@/lib/office/sheet-model'
import type { SptDoc, SptSlide } from '@/lib/office/slide-model'

/** 资产引用前缀（与 doc / slide 一致：'assets/<名>'） */
const ASSET_PREFIX = 'assets/'

/**
 * 模型发布器：把本地模型映射进 Y.Doc，并读回房间内的权威模型。
 *
 * 生命周期由 collab-model 驱动：`seed`（房间为空时播种容器内容）→
 * `prime`（加入已有房间后建立基线）→ 反复 `publish`（本地变更）。
 */
export interface ModelPublisher<T> {
  /** 房间是否为空（尚未播种） */
  isEmpty(ydoc: Y.Doc): boolean
  /** 完整写入模型（播种；调用方已开启事务） */
  seed(ydoc: Y.Doc, model: T): void
  /** 增量发布本地模型（与影子快照差分；调用方已开启事务） */
  publish(ydoc: Y.Doc, model: T): void
  /** 读出房间内当前权威模型（房间为空时抛错） */
  read(ydoc: Y.Doc): T
  /** 建立 / 重建基线：使下一次 publish 只发改动部分 */
  prime(model: T): void
  /** 模型引用的资产名（用于同步 Y.Map 'assets'；无图片的格式返回空数组） */
  assetNames(model: T): string[]
}

// ============================================================================
// sxl：单元格粒度
// ============================================================================

/** 工作表数组：每个元素是一张表的 Y.Map */
const SXL_SHEETS = 'sxlSheets'
/** 表内单元格表键名（值类型 Y.Map<string>） */
const SXL_CELLS = 'cells'
/**
 * 表级 Y.Map 的值类型：结构字段是字符串，`cells` 键上挂的是一个嵌套 Y.Map，
 * 故取值类型必须放宽到 unknown（读取处再按字段收窄）。
 */
type SxlSheetMap = Y.Map<unknown>
/** 表级结构字段（值为字符串；对象字段存 JSON，缺省存空串） */
const SXL_STRUCT_KEYS = [
  'name',
  'rows',
  'cols',
  'color',
  'hidden',
  'protected',
  'merges',
  'colWidths',
  'rowHeights',
  'freeze',
  'autoFilter',
] as const

/** 表级结构字段的字符串快照（差分与写入共用同一份口径） */
function sxlStruct(sheet: SxlSheet): Record<string, string> {
  return {
    name: sheet.name,
    rows: String(sheet.rows),
    cols: String(sheet.cols),
    color: sheet.color ?? '',
    hidden: sheet.hidden ? '1' : '',
    protected: sheet.protected ? '1' : '',
    merges: sheet.merges ? JSON.stringify(sheet.merges) : '',
    colWidths: sheet.colWidths ? JSON.stringify(sheet.colWidths) : '',
    rowHeights: sheet.rowHeights ? JSON.stringify(sheet.rowHeights) : '',
    freeze: sheet.freeze ? JSON.stringify(sheet.freeze) : '',
    autoFilter: sheet.autoFilter ? JSON.stringify(sheet.autoFilter) : '',
  }
}

/** 建一张新表的 Y.Map（播种 / 整表重建用） */
function sxlWriteSheet(sheet: SxlSheet): SxlSheetMap {
  const map = new Y.Map<unknown>()
  const struct = sxlStruct(sheet)
  for (const key of SXL_STRUCT_KEYS) map.set(key, struct[key])
  const cells = new Y.Map<string>()
  for (const [key, cell] of Object.entries(sheet.cells)) cells.set(key, JSON.stringify(cell))
  map.set(SXL_CELLS, cells)
  return map
}

/** 解析结构字段的 JSON 文本；空串 / 非法 JSON → undefined（宁可缺字段也不整体崩） */
function parseJsonField<T>(raw: string | undefined): T | undefined {
  if (!raw) return undefined
  try {
    return JSON.parse(raw) as T
  } catch {
    return undefined
  }
}

function sxlReadSheet(map: SxlSheetMap): SxlSheet {
  // 结构字段都是字符串；非字符串（脏数据 / 旧版本残留）一律当缺省处理
  const field = (key: string): string => {
    const raw = map.get(key)
    return typeof raw === 'string' ? raw : ''
  }
  const struct: Record<string, string> = {}
  for (const key of SXL_STRUCT_KEYS) struct[key] = field(key)

  const cells: Record<string, SxlCell> = {}
  const cellsMap = map.get(SXL_CELLS) as Y.Map<string> | undefined
  if (cellsMap) {
    cellsMap.forEach((json, key) => {
      const cell = parseJsonField<SxlCell>(json)
      if (cell) cells[key] = cell
    })
  }

  const merges = parseJsonField<string[]>(struct.merges)
  const colWidths = parseJsonField<Record<string, number>>(struct.colWidths)
  const rowHeights = parseJsonField<Record<string, number>>(struct.rowHeights)
  const freeze = parseJsonField<{ rows: number; cols: number }>(struct.freeze)
  const autoFilter = parseJsonField<SxlSheet['autoFilter']>(struct.autoFilter)

  return {
    name: struct.name,
    rows: Number(struct.rows) || 0,
    cols: Number(struct.cols) || 0,
    cells,
    ...(merges ? { merges } : {}),
    ...(colWidths ? { colWidths } : {}),
    ...(rowHeights ? { rowHeights } : {}),
    ...(freeze ? { freeze } : {}),
    ...(autoFilter ? { autoFilter } : {}),
    ...(struct.color ? { color: struct.color } : {}),
    ...(struct.hidden ? { hidden: true } : {}),
    ...(struct.protected ? { protected: true } : {}),
  }
}

/** 影子：每张表的结构快照 + 单元格 JSON 快照 */
interface SxlShadow {
  sheets: { struct: Record<string, string>; cells: Record<string, string> }[]
}

function sxlTakeShadow(model: SxlDoc): SxlShadow {
  return {
    sheets: model.sheets.map((sheet) => {
      const cells: Record<string, string> = {}
      for (const [key, cell] of Object.entries(sheet.cells)) cells[key] = JSON.stringify(cell)
      return { struct: sxlStruct(sheet), cells }
    }),
  }
}

/** sxl 发布器（单元格粒度） */
export function createSxlModelPublisher(): ModelPublisher<SxlDoc> {
  let shadow: SxlShadow | null = null

  /** 工作表数量或顺序（以表名为身份）变化 → 整表重建 */
  const needsRebuild = (model: SxlDoc): boolean => {
    if (!shadow || shadow.sheets.length !== model.sheets.length) return true
    for (let i = 0; i < model.sheets.length; i++) {
      if (shadow.sheets[i]!.struct.name !== model.sheets[i]!.name) return true
    }
    return false
  }

  const seed = (ydoc: Y.Doc, model: SxlDoc): void => {
    const sheets = ydoc.getArray<SxlSheetMap>(SXL_SHEETS)
    if (sheets.length > 0) sheets.delete(0, sheets.length)
    sheets.push(model.sheets.map(sxlWriteSheet))
    shadow = sxlTakeShadow(model)
  }

  return {
    isEmpty(ydoc): boolean {
      return ydoc.getArray<SxlSheetMap>(SXL_SHEETS).length === 0
    },

    seed,

    publish(ydoc, model): void {
      if (!shadow || needsRebuild(model)) {
        seed(ydoc, model)
        return
      }
      const sheets = ydoc.getArray<SxlSheetMap>(SXL_SHEETS)
      for (let i = 0; i < model.sheets.length; i++) {
        const target = sheets.get(i)
        const sheet = model.sheets[i]!
        const prev = shadow.sheets[i]!
        if (!target) continue
        // 结构字段：逐字段比对，只写变化的
        const struct = sxlStruct(sheet)
        for (const key of SXL_STRUCT_KEYS) {
          if (prev.struct[key] !== struct[key]) target.set(key, struct[key])
        }
        // 单元格：逐键差分（删掉的清空，新增 / 修改的写入）
        const cells = target.get(SXL_CELLS) as Y.Map<string> | undefined
        if (!cells) continue
        for (const key of Object.keys(prev.cells)) {
          if (!(key in sheet.cells)) cells.delete(key)
        }
        for (const [key, cell] of Object.entries(sheet.cells)) {
          const json = JSON.stringify(cell)
          if (prev.cells[key] === json) continue
          cells.set(key, json)
        }
      }
      shadow = sxlTakeShadow(model)
    },

    read(ydoc): SxlDoc {
      const sheets = ydoc.getArray<SxlSheetMap>(SXL_SHEETS)
      if (sheets.length === 0) throw new Error('sxl room is empty')
      const out: SxlSheet[] = []
      sheets.forEach((map) => out.push(sxlReadSheet(map)))
      return { format: 'sxl', version: 1, sheets: out }
    },

    prime(model): void {
      shadow = sxlTakeShadow(model)
    },

    assetNames(): string[] {
      return []
    },
  }
}

// ============================================================================
// spt：按页粒度
// ============================================================================

/** 页表：键 = 页下标的十进制字符串，值 = 页 JSON */
const SPT_SLIDES = 'sptSlides'
/** 画布尺寸：键 = 'width' / 'height' */
const SPT_CANVAS = 'sptCanvas'

interface SptShadow {
  /** 页下标 → 页 JSON */
  slides: Record<string, string>
  width: number
  height: number
}

/** spt 发布器（按页粒度） */
export function createSptModelPublisher(): ModelPublisher<SptDoc> {
  let shadow: SptShadow | null = null

  const takeShadow = (model: SptDoc): SptShadow => {
    const slides: Record<string, string> = {}
    model.slides.forEach((slide, i) => {
      slides[String(i)] = JSON.stringify(slide)
    })
    return { slides, width: model.width, height: model.height }
  }

  const seed = (ydoc: Y.Doc, model: SptDoc): void => {
    const slides = ydoc.getMap<string>(SPT_SLIDES)
    const canvas = ydoc.getMap<number>(SPT_CANVAS)
    for (const key of [...slides.keys()]) slides.delete(key)
    for (const [key, json] of Object.entries(takeShadow(model).slides)) slides.set(key, json)
    canvas.set('width', model.width)
    canvas.set('height', model.height)
    shadow = takeShadow(model)
  }

  return {
    isEmpty(ydoc): boolean {
      return ydoc.getMap<string>(SPT_SLIDES).size === 0
    },

    seed,

    publish(ydoc, model): void {
      if (!shadow) {
        seed(ydoc, model)
        return
      }
      const current = takeShadow(model)
      const slides = ydoc.getMap<string>(SPT_SLIDES)
      const canvas = ydoc.getMap<number>(SPT_CANVAS)
      if (canvas.get('width') !== current.width) canvas.set('width', current.width)
      if (canvas.get('height') !== current.height) canvas.set('height', current.height)
      // 页增删：多出来的键删掉
      for (const key of Object.keys(shadow.slides)) {
        if (!(key in current.slides)) slides.delete(key)
      }
      // 页内容 / 顺序变化：只写变了的页
      for (const [key, json] of Object.entries(current.slides)) {
        if (shadow.slides[key] !== json) slides.set(key, json)
      }
      shadow = current
    },

    read(ydoc): SptDoc {
      const slidesMap = ydoc.getMap<string>(SPT_SLIDES)
      if (slidesMap.size === 0) throw new Error('spt room is empty')
      const canvas = ydoc.getMap<number>(SPT_CANVAS)
      // Y.Map 的迭代顺序是插入顺序，页序必须按数值下标还原
      const entries = [...slidesMap.entries()].sort((a, b) => Number(a[0]) - Number(b[0]))
      const slides: SptSlide[] = []
      for (const [, json] of entries) {
        const slide = parseJsonField<SptSlide>(json)
        if (slide) slides.push(slide)
      }
      if (slides.length === 0) throw new Error('spt room has no valid slide')
      return {
        format: 'spt',
        version: 1,
        width: canvas.get('width') ?? 960,
        height: canvas.get('height') ?? 540,
        slides,
      }
    },

    prime(model): void {
      shadow = takeShadow(model)
    },

    /** 图片块引用的资产名（图片块可能落在任意页） */
    assetNames(model): string[] {
      const names: string[] = []
      for (const slide of model.slides) {
        for (const block of slide.blocks) {
          if (block.type !== 'image') continue
          const src = block.src ?? ''
          if (src.startsWith(ASSET_PREFIX)) names.push(src.slice(ASSET_PREFIX.length))
        }
      }
      return names
    },
  }
}
