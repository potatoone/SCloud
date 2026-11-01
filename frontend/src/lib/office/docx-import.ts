/**
 * docx 导入器 — 解析 OOXML 子集 → swd 模型（ProseMirror JSON）。
 *
 * 支持子集：段落、标题 1-6、粗/斜/下划线/删除线、颜色、字号、对齐、
 * 超链接、有序/无序列表（numbering.xml 的 numFmt 映射）、软换行、
 * 表格（合并单元格 gridSpan/vMerge → colspan/rowspan、表头行、嵌套表格、
 * 列宽 tblGrid → colWidths、单元格底色 w:shd 与垂直对齐 w:vAlign）、
 * 图片（drawing / pict 内的位图与 SVG → assets/ 资产，含显示尺寸）。
 *
 * 降级项（计入丢失清单，转换弹窗展示）：
 * 图形/文本框/SmartArt、无法在浏览器渲染的图片格式（EMF/WMF/TIFF 等）、
 * 域代码（目录/页码等）、批注、页眉页脚、修订（按「接受修订」处理）。
 *
 * 解析用浏览器原生 DOMParser（零依赖）；docx 的 w:/a:/wp:/v: 前缀在 XML
 * 模式下通过 localName / 带前缀的 getElementsByTagName 定位。
 * 图片提取涉及 zip 异步读取，整条解析管线为 async。
 */
import JSZip from 'jszip'
import type { LostFeature } from './types'
import type { PMJSON, PMMark } from './schema'
import { safeLinkHref } from '@/lib/safe-url'
import {
  PAGE_SIZES,
  matchMarginPreset,
  type PageMargins,
  type PageSizeKey,
  type SwdPageSettings,
} from './page-model'

const LOST_IMAGE = 'office.lost.image'
const LOST_SHAPE = 'office.lost.shape'
const LOST_FIELD = 'office.lost.field'
const LOST_COMMENT = 'office.lost.comment'
const LOST_HEADER_FOOTER = 'office.lost.headerFooter'
const LOST_REVISION = 'office.lost.revision'

/** 浏览器可直接渲染、值得保留的图片格式（扩展名 → MIME） */
const SUPPORTED_IMAGE_EXTS: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  bmp: 'image/bmp',
  svg: 'image/svg+xml',
  webp: 'image/webp',
}

/** EMU → px 换算（96dpi：1px = 9525 EMU） */
const EMU_PER_PX = 9525

export interface DocxImportResult {
  /** swd 内容（ProseMirror JSON doc） */
  content: PMJSON
  /** 丢失/降级特性清单 */
  lost: LostFeature[]
  /** 提取出的图片资源：资产名（assets/ 内文件名）→ 内容 */
  assets: Map<string, Blob>
}

interface ImportContext {
  lost: Map<string, number>
  /** rId → { target, external }（document.xml.rels 全量关系） */
  rels: Map<string, { target: string; external: boolean }>
  /** numId → 列表类型 */
  listTypes: Map<string, 'bullet' | 'ordered'>
  /** 提取出的图片资源：资产名 → 内容 */
  assets: Map<string, Blob>
  /** 媒体部件路径 → 资产名（同一图片多处引用只存一份） */
  mediaNames: Map<string, string>
}

function addLost(ctx: ImportContext, key: string, count = 1): void {
  ctx.lost.set(key, (ctx.lost.get(key) ?? 0) + count)
}

/** 读取 zip 内文本部件（不存在返回 null） */
async function readPart(zip: JSZip, path: string): Promise<string | null> {
  const file = zip.file(path)
  return file ? file.async('string') : null
}

/** 解析 XML（含 parsererror 检测） */
function parseXml(xml: string): Document {
  const doc = new DOMParser().parseFromString(xml, 'application/xml')
  if (doc.getElementsByTagName('parsererror').length > 0) {
    throw new Error('xml parse error')
  }
  return doc
}

/** document.xml.rels → 全量关系（rId → Target / 是否外部链接） */
function parseRels(relsXml: string | null): Map<string, { target: string; external: boolean }> {
  const out = new Map<string, { target: string; external: boolean }>()
  if (!relsXml) return out
  for (const rel of parseXml(relsXml).getElementsByTagName('Relationship')) {
    const id = rel.getAttribute('Id')
    const target = rel.getAttribute('Target')
    if (id && target) {
      out.set(id, { target, external: rel.getAttribute('TargetMode') === 'External' })
    }
  }
  return out
}

/** rels 的内部 Target（相对 word/）→ zip 内部件路径 */
function resolveMediaPath(target: string): string {
  let p = target.replace(/^\//, '')
  if (!p.startsWith('word/')) p = `word/${p}`
  const parts: string[] = []
  for (const seg of p.split('/')) {
    if (seg === '..') parts.pop()
    else if (seg !== '.' && seg) parts.push(seg)
  }
  return parts.join('/')
}

/**
 * 提取 rId 指向的图片：内部引用 → 解压写入 assets（同路径只提取一次）；
 * 外部 http(s) 引用 → 直接用 URL。无法保留时返回 null。
 */
async function extractMedia(
  zip: JSZip,
  rId: string,
  ctx: ImportContext,
): Promise<{ src: string } | null> {
  const rel = ctx.rels.get(rId)
  if (!rel) return null
  if (rel.external) {
    return /^https?:/i.test(rel.target) ? { src: rel.target } : null
  }
  const path = resolveMediaPath(rel.target)
  const cached = ctx.mediaNames.get(path)
  if (cached) return { src: `assets/${cached}` }

  const ext = (path.split('.').pop() || '').toLowerCase()
  const mime = SUPPORTED_IMAGE_EXTS[ext]
  if (!mime) return null // EMF/WMF/TIFF 等无法渲染
  const entry = zip.file(path)
  if (!entry) return null

  // 重建带正确 MIME 的 Blob（JSZip 产物类型缺失，Safari 等严格校验）
  const raw = await entry.async('blob')
  const blob = raw.type === mime ? raw : new Blob([raw], { type: mime })
  const base = path.split('/').pop() || `image.${ext}`
  let name = base
  for (let n = 2; ctx.assets.has(name); n++) {
    const dot = base.lastIndexOf('.')
    name = `${base.slice(0, dot)}-${n}${base.slice(dot)}`
  }
  ctx.assets.set(name, blob)
  ctx.mediaNames.set(path, name)
  return { src: `assets/${name}` }
}

/** 通用图片节点构造（rId → extractMedia → image 节点） */
async function imageNode(
  zip: JSZip,
  rId: string | null,
  ctx: ImportContext,
  alt: string | null,
  width: number | null,
  height: number | null,
): Promise<PMJSON | null> {
  if (!rId) return null
  const media = await extractMedia(zip, rId, ctx)
  if (!media) return null
  const attrs: Record<string, unknown> = { src: media.src }
  if (alt) attrs.alt = alt
  if (width != null) attrs.width = width
  if (height != null) attrs.height = height
  return { type: 'image', attrs }
}

/**
 * w:drawing（现代绘图对象）→ 图片节点。
 * inline 与 anchor（浮动）都只提取位图引用；无位图的（SmartArt/图表）按图形降级。
 */
async function parseDrawing(el: Element, ctx: ImportContext, zip: JSZip): Promise<PMJSON | null> {
  const blip = el.getElementsByTagName('a:blip')[0]
  const extent = el.getElementsByTagName('wp:extent')[0]
  const docPr = el.getElementsByTagName('wp:docPr')[0]
  const cx = extent?.getAttribute('cx')
  const cy = extent?.getAttribute('cy')
  const width = cx ? Math.round(Number(cx) / EMU_PER_PX) : null
  const height = cy ? Math.round(Number(cy) / EMU_PER_PX) : null
  const alt = docPr?.getAttribute('descr') || docPr?.getAttribute('name') || null

  const node = await imageNode(
    zip,
    blip?.getAttribute('r:embed') || blip?.getAttribute('r:link') || null,
    ctx,
    alt,
    width,
    height,
  )
  if (node) return node
  // 无位图引用 → 图形类（SmartArt/图表/文本框）；有引用但提取失败 → 图片降级
  addLost(ctx, blip ? LOST_IMAGE : LOST_SHAPE)
  return null
}

/** numbering.xml → numId → 列表类型（取 ilvl=0 的 numFmt） */
function parseNumbering(numberingXml: string | null): Map<string, 'bullet' | 'ordered'> {
  const out = new Map<string, 'bullet' | 'ordered'>()
  if (!numberingXml) return out
  const doc = parseXml(numberingXml)
  const abstractFmt = new Map<string, 'bullet' | 'ordered'>()
  for (const abs of doc.getElementsByTagName('w:abstractNum')) {
    const id = abs.getAttribute('w:abstractNumId')
    const firstLvl = abs.getElementsByTagName('w:lvl')[0]
    const fmt = firstLvl?.getElementsByTagName('w:numFmt')[0]?.getAttribute('w:val')
    if (id) abstractFmt.set(id, fmt === 'bullet' ? 'bullet' : 'ordered')
  }
  for (const num of doc.getElementsByTagName('w:num')) {
    const numId = num.getAttribute('w:numId')
    const abstractId = num.getElementsByTagName('w:abstractNumId')[0]?.getAttribute('w:val')
    const fmt = abstractId ? abstractFmt.get(abstractId) : undefined
    if (numId && fmt) out.set(numId, fmt)
  }
  return out
}

/** 同类型标记去重（保留后出现者：run 级 rPr 覆盖 hyperlink 上下文） */
function dedupeMarks(marks: PMMark[]): PMMark[] {
  const byType = new Map<string, PMMark>()
  for (const m of marks) byType.set(m.type, m)
  return [...byType.values()]
}

/** 从 rPr 提取内联格式并叠加外层 marks（hyperlink / 修订上下文） */
function runMarks(r: Element, outer: PMMark[]): PMMark[] {
  const marks = outer.map((m) => ({ ...m }))
  const rPr = r.getElementsByTagName('w:rPr')[0]
  if (rPr) {
    const first = (name: string): Element | null => rPr.getElementsByTagName(name)[0] ?? null
    const val = (el: Element | null): string | null => el?.getAttribute('w:val') ?? null

    const b = first('w:b')
    if (b && val(b) !== '0' && val(b) !== 'false') marks.push({ type: 'bold' })
    const i = first('w:i')
    if (i && val(i) !== '0' && val(i) !== 'false') marks.push({ type: 'italic' })
    const u = first('w:u')
    if (u && (val(u) ?? 'single') !== 'none') marks.push({ type: 'underline' })
    const strike = first('w:strike')
    if (strike && val(strike) !== '0' && val(strike) !== 'false') marks.push({ type: 'strike' })
    const color = val(first('w:color'))
    if (color && /^[0-9A-Fa-f]{6}$/.test(color)) {
      marks.push({ type: 'color', attrs: { color: `#${color}` } })
    }
    const sz = val(first('w:sz'))
    const pt = sz ? Number(sz) / 2 : NaN // OOXML 字号为半点
    if (Number.isFinite(pt) && pt > 0) {
      marks.push({ type: 'fontSize', attrs: { pt: `${pt}pt` } })
    }
  }
  return dedupeMarks(marks)
}

function textNode(text: string, marks: PMMark[]): PMJSON {
  const node: PMJSON = { type: 'text', text }
  if (marks.length > 0) node.marks = marks
  return node
}

function emptyParagraph(): PMJSON {
  return { type: 'paragraph', attrs: {}, content: [] }
}

/** 解析单个 run 的内联内容（文本 / 换行 / 制表 / 图片；降级项计数） */
async function parseRun(r: Element, ctx: ImportContext, zip: JSZip, outer: PMMark[]): Promise<PMJSON[]> {
  const out: PMJSON[] = []
  const marks = runMarks(r, outer)
  for (const child of r.children) {
    switch (child.localName) {
      case 't': {
        const text = child.textContent ?? ''
        if (text) out.push(textNode(text, marks))
        break
      }
      case 'br':
      case 'cr':
        // w:br w:type="page" 是**分页符**（块级），此前被当成软换行静默降级
        if (child.getAttribute('w:type') === 'page') out.push({ type: 'pageBreak' })
        else out.push({ type: 'hardBreak' })
        break
      case 'tab':
        out.push(textNode('\t', marks))
        break
      case 'drawing': {
        const node = await parseDrawing(child, ctx, zip)
        if (node) out.push(node)
        break
      }
      case 'pict':
      case 'object': {
        // 旧式 VML 图片（v:imagedata）仍可提取；其余（文本框/OLE）按图形降级
        const img = child.getElementsByTagName('v:imagedata')[0]
        const node = await imageNode(
          zip,
          img?.getAttribute('r:id') || img?.getAttribute('r:link') || null,
          ctx,
          null,
          null,
          null,
        )
        if (node) out.push(node)
        else addLost(ctx, LOST_SHAPE)
        break
      }
      case 'instrText':
        addLost(ctx, LOST_FIELD)
        break
      default:
        break
    }
  }
  return out
}

/**
 * 遍历段落内联内容：run / hyperlink / 修订（ins 接受、del 丢弃）/
 * 内容控件（sdt 透传）/ 域（fldSimple 计数 + 透传显示文本）。
 */
async function parseInline(
  container: Element,
  ctx: ImportContext,
  zip: JSZip,
  outer: PMMark[] = [],
): Promise<PMJSON[]> {
  const out: PMJSON[] = []
  for (const child of container.children) {
    switch (child.localName) {
      case 'r':
        out.push(...(await parseRun(child, ctx, zip, outer)))
        break
      case 'hyperlink': {
        const rId = child.getAttribute('r:id')
        const rel = rId ? ctx.rels.get(rId) : undefined
        // 协议白名单(R8 P1-2):docx 关系里的 Target 是不可信输入,
        // javascript:/data: 等协议直接丢弃链接(文本保留),不进模型。
        const href = rel?.external ? safeLinkHref(rel.target) : null
        const inner = href ? [...outer, { type: 'link', attrs: { href } }] : outer
        out.push(...(await parseInline(child, ctx, zip, inner)))
        break
      }
      case 'ins':
        addLost(ctx, LOST_REVISION)
        out.push(...(await parseInline(child, ctx, zip, outer)))
        break
      case 'del':
        addLost(ctx, LOST_REVISION)
        break // 修订删除：内容丢弃
      case 'sdt': {
        const contentEl = child.getElementsByTagName('w:sdtContent')[0]
        if (contentEl) out.push(...(await parseInline(contentEl, ctx, zip, outer)))
        break
      }
      case 'smartTag':
        out.push(...(await parseInline(child, ctx, zip, outer)))
        break
      case 'fldSimple':
        addLost(ctx, LOST_FIELD)
        out.push(...(await parseInline(child, ctx, zip, outer)))
        break
      case 'fldChar':
        addLost(ctx, LOST_FIELD)
        break
      default:
        break
    }
  }
  return out
}

/** 解析段落 → 段落/标题节点（含分页符时会产出多个块）；返回 numId 供主循环聚合列表 */
async function parseParagraph(
  p: Element,
  ctx: ImportContext,
  zip: JSZip,
): Promise<{ nodes: PMJSON[]; numId?: string }> {
  const pPr = p.getElementsByTagName('w:pPr')[0]
  let kind: 'paragraph' | 'heading' = 'paragraph'
  let level = 1
  const style = pPr?.getElementsByTagName('w:pStyle')[0]?.getAttribute('w:val') ?? ''
  const headingMatch =
    /^(?:Heading|heading|标题)\s*([1-6])$/.exec(style) ?? /^([1-6])$/.exec(style)
  if (headingMatch) {
    kind = 'heading'
    level = Number(headingMatch[1])
  } else if (/^Title$/i.test(style)) {
    kind = 'heading'
    level = 1
  }

  const jc = pPr?.getElementsByTagName('w:jc')[0]?.getAttribute('w:val') ?? null
  // OOXML → 模型：both = 两端对齐、distribute = 分散对齐、left 视为默认（不写属性）
  const ALIGN_FROM_JC: Record<string, string> = { both: 'justify', distribute: 'distributed' }
  const align = jc === 'left' ? null : (ALIGN_FROM_JC[jc ?? ''] ?? jc)

  const content = await parseInline(p, ctx, zip)
  const attrs: Record<string, unknown> = {}
  if (kind === 'heading') attrs.level = level
  if (align) attrs.align = align

  // ---- 段落级格式：缩进 / 行距 / 段前后距（twips → px，1px = 15twips） ----
  const ind = pPr?.getElementsByTagName('w:ind')[0]
  const indentTw = Number(ind?.getAttribute('w:left') || ind?.getAttribute('w:firstLine') || 0)
  if (Number.isFinite(indentTw) && indentTw > 0) attrs.indent = Math.round(indentTw / 15)
  const spacing = pPr?.getElementsByTagName('w:spacing')[0]
  // w:line 240 = 单倍行距（lineRule 缺省/auto 时按 240 归一）
  const lineTw = Number(spacing?.getAttribute('w:line') || 0)
  if (Number.isFinite(lineTw) && lineTw > 0) {
    attrs.lineHeight = Math.round((lineTw / 240) * 100) / 100
  }
  const beforeTw = Number(spacing?.getAttribute('w:before') || 0)
  if (Number.isFinite(beforeTw) && beforeTw > 0) attrs.spaceBefore = Math.round(beforeTw / 15)
  const afterTw = Number(spacing?.getAttribute('w:after') || 0)
  if (Number.isFinite(afterTw) && afterTw > 0) attrs.spaceAfter = Math.round(afterTw / 15)
  const pbEl = pPr?.getElementsByTagName('w:pageBreakBefore')[0]
  const pageBreakBefore = !!pbEl && pbEl.getAttribute('w:val') !== '0'

  // 内联里出现分页符（w:br w:type="page"）→ 拆成「段落 / 分页符 / 段落」
  const mkPara = (c: PMJSON[]): PMJSON => ({ type: kind, attrs: { ...attrs }, content: c })
  const segments: PMJSON[][] = [[]]
  for (const n of content) {
    if (n.type === 'pageBreak') segments.push([])
    else segments[segments.length - 1]!.push(n)
  }
  const nodes: PMJSON[] = []
  for (let i = 0; i < segments.length; i++) {
    if (i > 0) nodes.push({ type: 'pageBreak' })
    const seg = segments[i]!
    // 分页符两侧的空段落不产出：否则「正文 + 分页符 + 正文」往返一次就多两个空段
    if (seg.length === 0 && segments.length > 1) continue
    nodes.push(mkPara(seg))
  }
  if (pageBreakBefore) nodes.unshift({ type: 'pageBreak' })

  const numId =
    pPr
      ?.getElementsByTagName('w:numPr')[0]
      ?.getElementsByTagName('w:numId')[0]
      ?.getAttribute('w:val') ?? undefined
  return { nodes, numId: numId || undefined }
}

/**
 * 解析表格 → table 节点。
 *
 * 布局算法：维护「活跃纵向合并」映射（列 → 占用该列的单元格节点），
 * 逐行从左到右扫 tc（延续格在 OOXML 里是真实 tc，游标按 tc 顺序推进、不跳列）：
 * - vMerge continue（val 缺省亦为 continue）→ 上方格 rowspan+1，本行不产出节点；
 * - restart / 普通格 → 产出 tableCell/tableHeader（表头行/单元格），
 *   gridSpan → colspan，并把列 c..c+span-1 的归属更新为本格；
 * - 整行均为合并延续 → 该行不产出（行数已由 rowspan 表达）。
 * 单元格内容复用 walkBlocks（段落/列表/嵌套表格/图片均可）。
 */
async function parseTable(tbl: Element, ctx: ImportContext, zip: JSZip): Promise<PMJSON> {
  /** 列 → 占用该列的单元格节点（rowspan 起点，rowspan 在其 attrs 上递增） */
  const active = new Map<number, PMJSON>()
  const rows: PMJSON[] = []

  const trs = Array.from(tbl.children).filter((el) => el.localName === 'tr')
  for (const tr of trs) {
    const rowHeader = !!tr
      .getElementsByTagName('w:trPr')[0]
      ?.getElementsByTagName('w:tblHeader')[0]
    const cells: PMJSON[] = []
    let c = 0

    for (const tc of Array.from(tr.children).filter((el) => el.localName === 'tc')) {
      // 纵向合并的**延续格在 OOXML 里是真实存在的 tc**（不是被省略的列），
      // 所以这里不能用 `while (active.has(c)) c++` 提前跳过列：上一行的每个格
      // 都会登记 active，跳过会把游标推到所有列之后 → owner 恒为空，
      // 纵向合并被整体拍平、延续格还会被当成新格追加到行尾（列错位）。
      const tcPr = tc.getElementsByTagName('w:tcPr')[0]
      const span = Number(tcPr?.getElementsByTagName('w:gridSpan')[0]?.getAttribute('w:val')) || 1
      const vMerge = tcPr?.getElementsByTagName('w:vMerge')[0]
      const isContinue = !!vMerge && vMerge.getAttribute('w:val') !== 'restart'
      const owner = active.get(c)

      if (isContinue) {
        if (owner) {
          owner.attrs = owner.attrs ?? {}
          owner.attrs.rowspan = Number(owner.attrs.rowspan ?? 1) + 1
          // 该格占的列继续归属原格；本行不产出节点（由 rowspan 表达）
          for (let k = 0; k < span; k++) active.set(c + k, owner)
          c += span
          continue
        }
        // owner 缺失（畸形文档 / 上方不是合并起点）：退化为普通格继续推进，
        // 保证同行的后续列不错位
      } else {
        // restart / 普通格：解除该列区间上方（若有）的纵向合并归属
        for (let k = 0; k < span; k++) active.delete(c + k)
      }

      const header = rowHeader || !!tcPr?.getElementsByTagName('w:tblHeader')[0]
      let content = await walkBlocks(
        Array.from(tc.children).filter((el) => el.localName === 'p' || el.localName === 'tbl'),
        ctx,
        zip,
      )
      if (content.length === 0) content = [emptyParagraph()]
      // 单元格底色（w:shd fill；auto / 空视为无底纹）与垂直对齐（center ↔ middle）
      const fill = tcPr?.getElementsByTagName('w:shd')[0]?.getAttribute('w:fill') ?? ''
      const vAlign = tcPr?.getElementsByTagName('w:vAlign')[0]?.getAttribute('w:val') ?? ''
      const bg = /^[0-9a-f]{6}$/i.test(fill) ? `#${fill.toUpperCase()}` : undefined
      const valign =
        vAlign === 'center' ? 'middle' : vAlign === 'bottom' ? 'bottom' : vAlign === 'top' ? 'top' : undefined
      const cell: PMJSON = {
        type: header ? 'tableHeader' : 'tableCell',
        attrs: {
          colspan: span,
          rowspan: 1,
          ...(bg ? { bg } : {}),
          ...(valign ? { valign } : {}),
        },
        content,
      }
      for (let k = 0; k < span; k++) active.set(c + k, cell)
      cells.push(cell)
      c += span
    }

    if (cells.length > 0) rows.push({ type: 'tableRow', content: cells })
  }

  if (rows.length === 0) {
    // 空表格兜底：1×1 空表（保持表格语义，内容不丢）
    const cell: PMJSON = {
      type: 'tableCell',
      attrs: { colspan: 1, rowspan: 1 },
      content: [emptyParagraph()],
    }
    return { type: 'table', content: [{ type: 'tableRow', content: [cell] }] }
  }
  // 列宽：w:tblGrid 的 gridCol@w:w（twips）→ px（1px = 15 twips）。
  // 不读它的话，导入的表格会被渲染成等宽（原来就是这样，列宽信息实际上丢了）
  const tblGrid = tbl.getElementsByTagName('w:tblGrid')[0]
  const gridCols = tblGrid
    ? Array.from(tblGrid.children).filter((el) => el.localName === 'gridCol')
    : []
  const colWidths = gridCols
    .map((el) => Math.round((Number(el.getAttribute('w:w')) || 0) / 15))
    .filter((w) => w > 0)
  return {
    type: 'table',
    ...(colWidths.length === gridCols.length && colWidths.length
      ? { attrs: { colWidths } }
      : {}),
    content: rows,
  }
}

/** twips → mm（OOXML 页面单位换算；保留 1 位小数足够换算预设） */
function twipsToMm(tw: number): number {
  return Math.round((tw / 56.693) * 10) / 10
}

/**
 * 读取 body 内的 sectPr → swd 页面设置。
 * pgSz 的 w/h 已是最终方向值（横向时 orient="landscape" 且 w、h 互换），
 * 因此需按 orient 还原后再与标准纸张匹配；页边距匹配预设，未命中记为 custom。
 */
function parsePageSettings(body: Element): SwdPageSettings | null {
  const sects = body.getElementsByTagName('w:sectPr')
  const sect = sects[sects.length - 1]
  if (!sect) return null
  const pgSz = sect.getElementsByTagName('w:pgSz')[0]
  if (!pgSz) return null
  const tw = Number(pgSz.getAttribute('w:w'))
  const th = Number(pgSz.getAttribute('w:h'))
  if (!Number.isFinite(tw) || !Number.isFinite(th) || tw <= 0 || th <= 0) return null

  const landscape = pgSz.getAttribute('w:orient') === 'landscape'
  const wMm = twipsToMm(landscape ? th : tw)
  const hMm = twipsToMm(landscape ? tw : th)

  let size: PageSizeKey = 'A4'
  let best = Number.POSITIVE_INFINITY
  for (const [key, s] of Object.entries(PAGE_SIZES) as [PageSizeKey, { w: number; h: number }][]) {
    const d = Math.abs(s.w - wMm) + Math.abs(s.h - hMm)
    if (d < best) {
      best = d
      size = key
    }
  }

  const pgMar = sect.getElementsByTagName('w:pgMar')[0]
  const attrMm = (name: string, fallbackTwips: number): number => {
    const v = Number(pgMar?.getAttribute(name))
    return twipsToMm(Number.isFinite(v) && v >= 0 ? v : fallbackTwips)
  }
  const margins: PageMargins = {
    top: attrMm('w:top', 1440),
    right: attrMm('w:right', 1440),
    bottom: attrMm('w:bottom', 1440),
    left: attrMm('w:left', 1440),
  }

  return { size, orientation: landscape ? 'landscape' : 'portrait', preset: matchMarginPreset(margins), margins }
}

/**
 * 遍历块级元素序列：段落聚合列表、表格解析、内容控件透传。
 * body 与表格单元格共用（表格在单元格内递归 → 支持嵌套表格）。
 */
async function walkBlocks(
  elements: Element[],
  ctx: ImportContext,
  zip: JSZip,
): Promise<PMJSON[]> {
  const blocks: PMJSON[] = []
  let list: { type: 'bulletList' | 'orderedList'; items: PMJSON[] } | null = null

  const flushList = (): void => {
    if (list && list.items.length > 0) blocks.push({ type: list.type, content: list.items })
    list = null
  }

  for (const el of elements) {
    switch (el.localName) {
      case 'p': {
        const { nodes, numId } = await parseParagraph(el, ctx, zip)
        // 段落内带分页符时会产出多个块：列表聚合只对单块的普通段落生效
        const node = nodes.length === 1 ? nodes[0]! : null
        if (numId && node) {
          const listType = ctx.listTypes.get(numId) ?? 'bullet'
          const blockType = listType === 'ordered' ? 'orderedList' : 'bulletList'
          // 列表项统一为段落（标题样式 + 编号简化为段落）
          const itemParagraph: PMJSON =
            node.type === 'heading'
              ? { type: 'paragraph', attrs: { align: node.attrs?.align ?? null }, content: node.content }
              : node
          if (!list || list.type !== blockType) {
            flushList()
            list = { type: blockType, items: [] }
          }
          list.items.push({ type: 'listItem', content: [itemParagraph] })
        } else {
          flushList()
          blocks.push(...nodes)
        }
        break
      }
      case 'tbl':
        flushList()
        blocks.push(await parseTable(el, ctx, zip))
        break
      case 'sdt': {
        const contentEl = el.getElementsByTagName('w:sdtContent')[0]
        if (contentEl) blocks.push(...(await walkBlocks(Array.from(contentEl.children), ctx, zip)))
        break
      }
      case 'AlternateContent':
        addLost(ctx, LOST_SHAPE)
        break
      default:
        break
    }
  }
  flushList()
  return blocks
}

/**
 * 导入 docx → swd 内容、图片资源与丢失清单。
 * 一次解析同时产出内容与扫描结果（转换弹窗的预扫描也走此函数）。
 */
export async function importDocx(data: ArrayBuffer): Promise<DocxImportResult> {
  const zip = await JSZip.loadAsync(data)
  const documentXml = await readPart(zip, 'word/document.xml')
  if (!documentXml) throw new Error('not a docx file')

  const body = parseXml(documentXml).getElementsByTagName('w:body')[0]
  if (!body) throw new Error('invalid docx')

  const ctx: ImportContext = {
    lost: new Map(),
    rels: parseRels(await readPart(zip, 'word/_rels/document.xml.rels')),
    listTypes: parseNumbering(await readPart(zip, 'word/numbering.xml')),
    assets: new Map(),
    mediaNames: new Map(),
  }

  // 部件级降级项：批注、页眉页脚
  if (zip.file('word/comments.xml')) addLost(ctx, LOST_COMMENT)
  if (Object.keys(zip.files).some((p) => /^word\/(header|footer)\d*\.xml$/.test(p))) {
    addLost(ctx, LOST_HEADER_FOOTER)
  }

  const blocks = await walkBlocks(Array.from(body.children), ctx, zip)
  const page = parsePageSettings(body)
  const doc: PMJSON = {
    type: 'doc',
    ...(page ? { attrs: { page } } : {}),
    content: blocks,
  }
  return { content: doc, lost: lostList(ctx), assets: ctx.assets }
}

function lostList(ctx: ImportContext): LostFeature[] {
  return [...ctx.lost].map(([key, count]) => ({ key, count }))
}

/** 转换弹窗预扫描：仅返回丢失清单（与导入共用同一遍历） */
export async function scanDocx(data: ArrayBuffer): Promise<LostFeature[]> {
  return (await importDocx(data)).lost
}
