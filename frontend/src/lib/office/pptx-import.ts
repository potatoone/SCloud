/**
 * pptx → spt 导入器（jszip + 原生 DOMParser，零新依赖）。
 *
 * 保留子集：幻灯片顺序、纯色背景、文本框（段落/行内样式：加粗/斜体/字号/
 * 颜色/对齐；占位符用标准版式位置回退）、图片（位图/SVG → assets）、
 * 基本形状（矩形/椭圆 + 纯色填充）。坐标按演示页尺寸归一化到 960×540。
 *
 * 丢失清单：表格/图表/SmartArt（graphicFrame）、动画（p:timing）、
 * 无法渲染的媒体（EMF/WMF/TIFF）、母版/版式装饰（按白底处理）。
 */
import JSZip from 'jszip'
import type { LostFeature } from './types'
import {
  SPT_CANVAS_H,
  SPT_CANVAS_W,
  emuToPx,
  type SptDoc,
  type SptLine,
  type SptSlide,
  type SptSpan,
} from './slide-model'

const LOST_IMAGE = 'office.lost.image'
const LOST_SHAPE = 'office.lost.shape'
const LOST_ANIMATION = 'office.lost.animation'

const SUPPORTED_IMAGE_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  bmp: 'image/bmp',
  svg: 'image/svg+xml',
  webp: 'image/webp',
}

export interface PptxImportResult {
  doc: SptDoc
  lost: LostFeature[]
  assets: Map<string, Blob>
}

interface ImportCtx {
  lost: Map<string, number>
  assets: Map<string, Blob>
  mediaNames: Map<string, string>
  /** slide rels：rId → zip 内路径 */
  rels: Map<string, string>
}

function addLost(ctx: ImportCtx, key: string, count = 1): void {
  ctx.lost.set(key, (ctx.lost.get(key) ?? 0) + count)
}

function parseXml(xml: string): Document {
  const doc = new DOMParser().parseFromString(xml, 'application/xml')
  if (doc.getElementsByTagName('parsererror').length > 0) throw new Error('xml parse error')
  return doc
}

/** rels XML → rId → Target（全部，含相对路径） */
function parseRels(xml: string | null): Map<string, string> {
  const out = new Map<string, string>()
  if (!xml) return out
  for (const rel of parseXml(xml).getElementsByTagName('Relationship')) {
    const id = rel.getAttribute('Id')
    const target = rel.getAttribute('Target')
    if (id && target && rel.getAttribute('TargetMode') !== 'External') out.set(id, target)
  }
  return out
}

/** slide rels 的内部 Target（相对 ppt/slides/）→ zip 路径 */
function resolveMediaPath(target: string): string {
  let p = target.replace(/^\//, '')
  if (!p.startsWith('ppt/')) p = `ppt/slides/${p}`
  const parts: string[] = []
  for (const seg of p.split('/')) {
    if (seg === '..') parts.pop()
    else if (seg !== '.' && seg) parts.push(seg)
  }
  return parts.join('/')
}

/** 提取图片（白名单/MIME 重建/去重复用 docx 同款策略） */
async function extractImage(zip: JSZip, rId: string, ctx: ImportCtx): Promise<{ src: string } | null> {
  const target = ctx.rels.get(rId)
  if (!target) return null
  const path = resolveMediaPath(target)
  const cached = ctx.mediaNames.get(path)
  if (cached) return { src: `assets/${cached}` }
  const ext = (path.split('.').pop() || '').toLowerCase()
  const mime = SUPPORTED_IMAGE_MIME[ext]
  if (!mime) return null
  const entry = zip.file(path)
  if (!entry) return null
  const raw = await entry.async('blob')
  const blob = raw.type === mime ? raw : new Blob([raw.slice(0)], { type: mime })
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

/** 十六进制色 → #RRGGBB（处理 ARGB 8 位） */
function srgbOf(el: Element | null): string | undefined {
  const v = el?.getAttribute('val')
  if (!v) return undefined
  const s6 = v.length === 8 ? v.slice(2) : v
  return /^[0-9A-Fa-f]{6}$/.test(s6) ? `#${s6.toUpperCase()}` : undefined
}

/** a:rPr → SptSpan 样式 */
function spanFromRun(r: Element): SptSpan {
  const rPr = r.getElementsByTagName('a:rPr')[0]
  const text = Array.from(r.getElementsByTagName('a:t')).map((t) => t.textContent ?? '').join('')
  const out: SptSpan = { text }
  if (rPr) {
    if (rPr.getAttribute('b') === '1') out.bold = true
    if (rPr.getAttribute('i') === '1') out.italic = true
    const color = srgbOf(rPr.getElementsByTagName('a:solidFill')[0]?.getElementsByTagName('a:srgbClr')[0] ?? null)
    if (color) out.color = color
    const sz = Number(rPr.getAttribute('sz'))
    if (Number.isFinite(sz) && sz > 0) out.size = Math.round((sz / 100) * (96 / 72))
  }
  return out
}

/** a:txBody → 文本行（a:br 分行；a:p 为段落边界） */
function linesFromTxBody(txBody: Element): SptLine[] {
  const lines: SptLine[] = []
  for (const p of Array.from(txBody.children).filter((el) => el.localName === 'p')) {
    const pPr = p.getElementsByTagName('a:pPr')[0]
    const algn = pPr?.getAttribute('algn')
    // OOXML → 模型：ctr / r / just（两端）/ dist（分散），其余按左对齐
    const ALIGN_FROM_ALGN: Record<string, 'center' | 'right' | 'justify' | 'distributed'> = {
      ctr: 'center',
      r: 'right',
      just: 'justify',
      dist: 'distributed',
    }
    const align = (algn && ALIGN_FROM_ALGN[algn]) || 'left'
    // 注意：flush 必须存入数组**副本**。原实现 push 的是 spans 引用、
    // 随后 spans.length = 0 清空同一数组 → 每一行的 spans 最终都是空数组，
    // 导入后所有文字消失（曾导致 pptx 转换后只剩图片/形状）。
    let spans: SptSpan[] = []
    const flush = (): void => {
      lines.push({ spans: [...spans], ...(align !== 'left' ? { align } : {}) })
      spans = []
    }
    for (const child of Array.from(p.children)) {
      if (child.localName === 'r') {
        const span = spanFromRun(child)
        if (span.text) spans.push(span)
      } else if (child.localName === 'br') {
        flush()
      } else if (child.localName === 'fld') {
        const span = spanFromRun(child)
        if (span.text) spans.push(span)
      }
    }
    flush() // 段落收尾（含空行）
  }
  // 兜底：无行时给一行空 span（渲染占位高度）
  if (lines.length === 0) lines.push({ spans: [{ text: '' }] })
  return lines
}

/** 解析单页 → SptSlide（ctx.rels 需已指向该页的 rels） */
async function parseSlide(
  slideXml: string,
  zip: JSZip,
  ctx: ImportCtx,
  fit: { scale: number; dx: number; dy: number },
): Promise<SptSlide> {
  const root = parseXml(slideXml)
  const slide: SptSlide = { blocks: [] }

  // 纯色背景
  const bgClr = root
    .getElementsByTagName('p:bg')[0]
    ?.getElementsByTagName('a:srgbClr')[0]
  const bg = srgbOf(bgClr)
  if (bg) slide.bg = bg

  const spTree = root.getElementsByTagName('p:spTree')[0]
  if (!spTree) return slide

  /**
   * xfrm → 坐标 + 旋转 / 翻转（缺省回退占位布局）。单一比例等比缩放 + 居中偏移。
   * 此前 rot/flip 被静默丢弃 → 导入后"位置对、角度错"，且丢失清单不报。
   */
  const geomOf = (
    sp: Element,
    phType: string,
  ): { x: number; y: number; w: number; h: number; rot?: number; flipH?: boolean; flipV?: boolean } => {
    const off = sp.getElementsByTagName('a:off')[0]
    const ext = sp.getElementsByTagName('a:ext')[0]
    const xfrm = sp.getElementsByTagName('a:xfrm')[0]
    // a:xfrm@rot 单位是 1/60000 度
    const rotRaw = Number(xfrm?.getAttribute('rot') ?? 0)
    const rot = Number.isFinite(rotRaw) && rotRaw ? Math.round(rotRaw / 60000) : undefined
    const flipH = xfrm?.getAttribute('flipH') === '1' ? true : undefined
    const flipV = xfrm?.getAttribute('flipV') === '1' ? true : undefined
    if (off && ext) {
      return {
        x: Math.round(emuToPx(Number(off.getAttribute('x') ?? 0)) * fit.scale + fit.dx),
        y: Math.round(emuToPx(Number(off.getAttribute('y') ?? 0)) * fit.scale + fit.dy),
        w: Math.round(emuToPx(Number(ext.getAttribute('cx') ?? 0)) * fit.scale),
        h: Math.round(emuToPx(Number(ext.getAttribute('cy') ?? 0)) * fit.scale),
        ...(rot ? { rot } : {}),
        ...(flipH ? { flipH } : {}),
        ...(flipV ? { flipV } : {}),
      }
    }
    // 占位符缺省布局（无 xfrm：母版继承，按类型给标准位置）
    if (phType === 'title') return { x: 76, y: 43, w: 808, h: 81 }
    if (phType === 'body' || phType === 'subTitle') return { x: 96, y: 151, w: 768, h: 324 }
    return { x: 96, y: 96, w: 768, h: 162 }
  }

  for (const el of Array.from(spTree.children)) {
    if (el.localName === 'sp') {
      const phType =
        el.getElementsByTagName('p:ph')[0]?.getAttribute('type') ?? ''
      const txBody = el.getElementsByTagName('p:txBody')[0]
      const hasText = !!txBody && txBody.getElementsByTagName('a:t').length > 0
      const g = geomOf(el, phType)
      if (hasText && txBody) {
        slide.blocks.push({ type: 'text', ...g, lines: linesFromTxBody(txBody) })
      } else {
        // 纯形状（rect/ellipse + 纯色填充）
        const prst = el.getElementsByTagName('a:prstGeom')[0]?.getAttribute('prst') ?? 'rect'
        if (prst !== 'rect' && prst !== 'ellipse') {
          addLost(ctx, LOST_SHAPE)
          continue
        }
        const spPr = el.getElementsByTagName('p:spPr')[0]
        const fillEl = spPr?.getElementsByTagName('a:solidFill')[0]?.getElementsByTagName('a:srgbClr')[0] ?? null
        const fill = srgbOf(fillEl)
        // 不透明度：a:alpha（0-100000）→ 0-1；缺省视为不透明
        const alphaVal = Number(fillEl?.getElementsByTagName('a:alpha')[0]?.getAttribute('val'))
        const opacity =
          Number.isFinite(alphaVal) && alphaVal < 100000 ? Math.min(1, Math.max(0, alphaVal / 100000)) : undefined
        // 描边（a:ln）：此前 rect/ellipse 的线条被静默丢弃（丢失清单也不报）
        const ln = spPr?.getElementsByTagName('a:ln')[0]
        const line = srgbOf(ln?.getElementsByTagName('a:srgbClr')[0] ?? null)
        const lineWidth = ln?.getAttribute('w') ? Math.max(1, Math.round(emuToPx(Number(ln.getAttribute('w'))))) : undefined
        slide.blocks.push({
          type: 'shape',
          ...g,
          shape: prst as 'rect' | 'ellipse',
          ...(fill ? { fill } : {}),
          ...(line ? { line, ...(lineWidth ? { lineWidth } : {}) } : {}),
          ...(opacity != null ? { opacity } : {}),
        })
      }
    } else if (el.localName === 'pic') {
      const blip = el.getElementsByTagName('a:blip')[0]
      const rId = blip?.getAttribute('r:embed') ?? null
      const img = rId ? await extractImage(zip, rId, ctx) : null
      if (!img) {
        addLost(ctx, LOST_IMAGE)
        continue
      }
      const off = el.getElementsByTagName('a:off')[0]
      const ext = el.getElementsByTagName('a:ext')[0]
      const picRot = Number(el.getElementsByTagName('a:xfrm')[0]?.getAttribute('rot') ?? 0)
      slide.blocks.push({
        type: 'image',
        src: img.src,
        ...(Number.isFinite(picRot) && picRot ? { rot: Math.round(picRot / 60000) } : {}),
        x: Math.round(emuToPx(Number(off?.getAttribute('x') ?? 0)) * fit.scale + fit.dx),
        y: Math.round(emuToPx(Number(off?.getAttribute('y') ?? 0)) * fit.scale + fit.dy),
        w: Math.round(emuToPx(Number(ext?.getAttribute('cx') ?? 0)) * fit.scale),
        h: Math.round(emuToPx(Number(ext?.getAttribute('cy') ?? 0)) * fit.scale),
      })
    } else if (el.localName === 'graphicFrame') {
      // 表格 / 图表 / SmartArt（可作进一步区分，当前统一计入图形丢失）
      addLost(ctx, LOST_SHAPE)
    } else if (el.localName === 'grpSp') {
      // 组合形状：内部含文本/图片，整组丢弃需计入丢失清单（原实现静默忽略）
      addLost(ctx, LOST_SHAPE)
    } else if (el.localName === 'cxnSp') {
      addLost(ctx, LOST_SHAPE) // 连接线
    }
  }

  if (root.getElementsByTagName('p:timing').length > 0) addLost(ctx, LOST_ANIMATION)
  return slide
}

/**
 * 导入 pptx → spt 文档、资产与丢失清单。
 * （转换弹窗预扫描共用此遍历）
 */
export async function importPptx(data: ArrayBuffer): Promise<PptxImportResult> {
  const zip = await JSZip.loadAsync(data)
  const presXml = zip.file('ppt/presentation.xml')
  if (!presXml) throw new Error('not a pptx file')
  const pres = parseXml(await presXml.async('string'))

  const ctx: ImportCtx = {
    lost: new Map(),
    assets: new Map(),
    mediaNames: new Map(),
    rels: new Map(),
  }

  // 页面尺寸 → 等比缩放到 960×540 并居中（按轴独立缩放会拉伸非 16:9 页面）
  const sldSz = pres.getElementsByTagName('p:sldSz')[0]
  const pageW = emuToPx(Number(sldSz?.getAttribute('cx') ?? 9144000)) || 960
  const pageH = emuToPx(Number(sldSz?.getAttribute('cy') ?? 5143500)) || 540
  const fit = (() => {
    const scale = Math.min(SPT_CANVAS_W / pageW, SPT_CANVAS_H / pageH)
    return {
      scale,
      dx: Math.round((SPT_CANVAS_W - pageW * scale) / 2),
      dy: Math.round((SPT_CANVAS_H - pageH * scale) / 2),
    }
  })()

  // 演示 rels：sldId r:id → slides/slideN.xml（顺序）
  const presRels = parseRels(
    (await zip.file('ppt/_rels/presentation.xml.rels')?.async('string')) ?? null,
  )
  const slidePaths: string[] = []
  for (const sldId of pres.getElementsByTagName('p:sldId')) {
    const rId = sldId.getAttribute('r:id')
    const target = rId ? presRels.get(rId) : undefined
    if (!target) continue
    let p = target.replace(/^\//, '')
    if (!p.startsWith('ppt/')) p = `ppt/${p}`
    slidePaths.push(p)
  }
  if (slidePaths.length === 0) {
    // 兜底：按文件名排序取全部 slideN.xml
    slidePaths.push(
      ...Object.keys(zip.files)
        .filter((p) => /^ppt\/slides\/slide\d+\.xml$/.test(p))
        .sort((a, b) => {
          const n = (s: string): number => Number(/slide(\d+)\.xml$/.exec(s)?.[1] ?? 0)
          return n(a) - n(b)
        }),
    )
  }

  const slides: SptSlide[] = []
  for (const path of slidePaths) {
    const xmlFile = zip.file(path)
    if (!xmlFile) continue
    // 每页的 rels（图片引用）
    const relPath = path.replace('ppt/slides/', 'ppt/slides/_rels/') + '.rels'
    ctx.rels = parseRels((await zip.file(relPath)?.async('string')) ?? null)
    try {
      slides.push(await parseSlide(await xmlFile.async('string'), zip, ctx, fit))
    } catch (err) {
      // 单页损坏不应让整份 pptx 打不开：降级为空页并提示
      console.error(`[pptx-import] slide parse failed: ${path}`, err)
      addLost(ctx, LOST_SHAPE)
      slides.push({ blocks: [] })
    }
  }
  if (slides.length === 0) slides.push({ blocks: [] })

  return {
    doc: { format: 'spt', version: 1, width: SPT_CANVAS_W, height: SPT_CANVAS_H, slides },
    lost: [...ctx.lost].map(([key, count]) => ({ key, count })),
    assets: ctx.assets,
  }
}

/** 转换弹窗预扫描 */
export async function scanPptx(data: ArrayBuffer): Promise<LostFeature[]> {
  return (await importPptx(data)).lost
}
