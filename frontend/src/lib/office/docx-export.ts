/**
 * swd → docx 导出（jszip 手工构建最小 OOXML Word 包）。
 *
 * 输出子集：段落（对齐）、标题 1-6（pStyle + styles.xml 定义）、
 * 列表（numbering.xml：bullet/decimal，嵌套层级 ilvl）、行内格式
 * （粗/斜/下划线/删除线/颜色/字号/链接→超链接关系）、表格（含
 * gridSpan/vMerge 合并单元格、列宽 → tblGrid + tblLayout fixed、单元格底色
 * → w:shd 与垂直对齐 → w:vAlign）、图片（assets → word/media + inline drawing）。
 * 生成的包可被 Word / WPS / LibreOffice 打开（M4 兼容性实测项）。
 */
import JSZip from 'jszip'
import type { PMJSON } from './schema'
import type { OfficeManifest } from './types'
import { PAGE_SIZES, mmToTwips, normalizePage } from './page-model'

/**
 * px → twips（OOXML 的 1/20 磅单位）。
 * 96 dpi 下 1px = 0.75pt = 15 twips；模型的列宽/行高都是 px。
 */
const PX_TO_TWIPS = 15

/** 页面设置 → sectPr XML（pgSz 含方向，pgMar 为页边距） */
function sectPrXml(page: PMJSON['attrs']): string {
  const p = normalizePage(page?.['page'])
  const base = PAGE_SIZES[p.size]
  const w = p.orientation === 'landscape' ? base.h : base.w
  const h = p.orientation === 'landscape' ? base.w : base.h
  const orient = p.orientation === 'landscape' ? ' w:orient="landscape"' : ''
  const m = p.margins
  return (
    `<w:sectPr><w:pgSz w:w="${mmToTwips(w)}" w:h="${mmToTwips(h)}"${orient}/>` +
    `<w:pgMar w:top="${mmToTwips(m.top)}" w:right="${mmToTwips(m.right)}" ` +
    `w:bottom="${mmToTwips(m.bottom)}" w:left="${mmToTwips(m.left)}" ` +
    `w:header="851" w:footer="992" w:gutter="0"/></w:sectPr>`
  )
}



/** XML 文本转义 */
function esc(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

/** px → EMU（96dpi） */
const pxToEmu = (px: number): number => Math.round(px * 9525)

const IMAGE_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  bmp: 'image/bmp',
  svg: 'image/svg+xml',
  webp: 'image/webp',
}

interface ExportCtx {
  zip: JSZip
  /** assets 名 → Blob */
  assets: Map<string, Blob>
  /** 已写入的媒体：资产名 → { name, rid } */
  mediaRels: Map<string, { name: string; rid: string }>
  nextRid: number
  /** 文档级超链接：url → rid */
  links: Map<string, string>
}

/** run 属性 XML（b/i/u/strike/color/sz） */
function rPrXml(marks: { type: string; attrs?: Record<string, unknown> }[] | undefined): string {
  if (!marks || marks.length === 0) return ''
  let out = '<w:rPr>'
  let color = ''
  let sz = ''
  for (const m of marks) {
    if (m.type === 'bold') out += '<w:b/>'
    else if (m.type === 'italic') out += '<w:i/>'
    else if (m.type === 'underline') out += '<w:u w:val="single"/>'
    else if (m.type === 'strike') out += '<w:strike/>'
    else if (m.type === 'color' && typeof m.attrs?.color === 'string') color = m.attrs.color
    else if (m.type === 'fontSize' && typeof m.attrs?.pt === 'string') {
      const pt = parseFloat(m.attrs.pt)
      if (Number.isFinite(pt) && pt > 0) sz = String(Math.round(pt * 2))
    }
  }
  if (color.startsWith('#')) out += `<w:color w:val="${esc(color.slice(1))}"/>`
  if (sz) out += `<w:sz w:val="${sz}"/><w:szCs w:val="${sz}"/>`
  return out + '</w:rPr>'
}

/** run XML（文本 / 换行 / 图片引用） */
function runXml(node: PMJSON, ctx: ExportCtx, linkRid?: string): string {
  if (node.type === 'text') {
    const text = node.text ?? ''
    const pr = rPrXml(node.marks)
    const inner = `<w:t xml:space="preserve">${esc(text)}</w:t>`
    if (linkRid) {
      return `<w:hyperlink r:id="${linkRid}"><w:r>${pr}${inner}</w:r></w:hyperlink>`
    }
    return `<w:r>${pr}${inner}</w:r>`
  }
  if (node.type === 'hardBreak') {
    return `<w:r>${rPrXml(node.marks)}<w:br/></w:r>`
  }
  if (node.type === 'image') {
    return imageRunXml(node, ctx)
  }
  return ''
}

/** 图片 → 媒体文件 + inline drawing */
function imageRunXml(node: PMJSON, ctx: ExportCtx): string {
  const src = String(node.attrs?.src ?? '')
  if (!src.startsWith('assets/')) return ''
  const assetName = src.slice('assets/'.length)
  const blob = ctx.assets.get(assetName)
  if (!blob) return ''

  let media = ctx.mediaRels.get(assetName)
  if (!media) {
    const ext = (assetName.split('.').pop() || 'png').toLowerCase()
    const name = `image${ctx.mediaRels.size + 1}.${ext}`
    const rid = `rId${ctx.nextRid++}`
    ctx.mediaRels.set(assetName, { name, rid })
    media = { name, rid }
    void ctx.zip.file(`word/media/${name}`, blob)
  }

  const w = typeof node.attrs?.width === 'number' ? node.attrs.width : 300
  const h = typeof node.attrs?.height === 'number' ? node.attrs.height : Math.round(w * 0.66)
  const alt = esc(String(node.attrs?.alt ?? ''))
  return (
    `<w:r><w:drawing>` +
    `<wp:inline distT="0" distB="0" distL="0" distR="0" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing">` +
    `<wp:extent cx="${pxToEmu(w)}" cy="${pxToEmu(h)}"/><wp:docPr id="${ctx.mediaRels.size}" name="${alt || 'Image'}" descr="${alt}"/>` +
    `<a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">` +
    `<a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">` +
    `<pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">` +
    `<pic:nvPicPr><pic:cNvPr id="0" name="${media.name}"/><pic:cNvPicPr/></pic:nvPicPr>` +
    `<pic:blipFill><a:blip r:embed="${media.rid}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>` +
    `<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${pxToEmu(w)}" cy="${pxToEmu(h)}"/></a:xfrm>` +
    `<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>` +
    `</pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>`
  )
}

/** 段落（对齐 / 标题样式 / 列表编号） */
function paragraphXml(node: PMJSON, ctx: ExportCtx, num?: { id: number; ilvl: number }): string {
  let pPr = '<w:pPr>'
  const style = node.type === 'heading' ? `Heading${node.attrs?.level ?? 1}` : null
  if (style) pPr += `<w:pStyle w:val="${style}"/>`
  if (num) pPr += `<w:numPr><w:ilvl w:val="${num.ilvl}"/><w:numId w:val="${num.id}"/></w:numPr>`
  // 段间距 / 缩进（CT_PPr 顺序：numPr → spacing → ind → jc）
  const spacingAttrs: string[] = []
  const lh = Number(node.attrs?.lineHeight)
  if (Number.isFinite(lh) && lh > 0) {
    spacingAttrs.push(`w:line="${Math.round(lh * 240)}"`, 'w:lineRule="auto"')
  }
  const before = Number(node.attrs?.spaceBefore)
  if (Number.isFinite(before) && before > 0) {
    spacingAttrs.push(`w:before="${Math.round(before * PX_TO_TWIPS)}"`)
  }
  const after = Number(node.attrs?.spaceAfter)
  if (Number.isFinite(after) && after > 0) {
    spacingAttrs.push(`w:after="${Math.round(after * PX_TO_TWIPS)}"`)
  }
  if (spacingAttrs.length) pPr += `<w:spacing ${spacingAttrs.join(' ')}/>`
  const indent = Number(node.attrs?.indent)
  if (Number.isFinite(indent) && indent > 0) {
    pPr += `<w:ind w:left="${Math.round(indent * PX_TO_TWIPS)}"/>`
  }
  const align = node.attrs?.align
  if (typeof align === 'string' && align !== 'left') {
    // OOXML 的对齐取值与模型不同名：justify → both、distributed → distribute
    const JC: Record<string, string> = { justify: 'both', distributed: 'distribute' }
    pPr += `<w:jc w:val="${JC[align] ?? esc(align)}"/>`
  }
  pPr += '</w:pPr>'

  // 行内内容：link mark → 超链接关系
  const runs: string[] = []
  for (const child of node.content ?? []) {
    if (child.type === 'text') {
      const linkMark = (child.marks ?? []).find((m) => m.type === 'link')
      let rid: string | undefined
      const href = linkMark?.attrs?.href
      if (linkMark && typeof href === 'string') {
        let link = ctx.links.get(href)
        if (!link) {
          link = `rId${ctx.nextRid++}`
          ctx.links.set(href, link)
        }
        rid = link
      }
      const marks = (child.marks ?? []).filter((m) => m.type !== 'link')
      runs.push(runXml({ ...child, marks }, ctx, rid))
    } else {
      runs.push(runXml(child, ctx))
    }
  }
  return `<w:p>${pPr}${runs.join('')}</w:p>`
}

/** 表格 */
function tableXml(node: PMJSON, ctx: ExportCtx): string {
  const rows = (node.content ?? []).filter((r) => r.type === 'tableRow')
  if (rows.length === 0) return ''
  const colCount = Math.max(...rows.map((r) => (r.content ?? []).reduce((a, c) => a + Number(c.attrs?.colspan ?? 1), 0)))
  // 列宽（px）：模型里有就按它写 tblGrid，没有则退回等分 100% 文本宽（9360 twips）
  const colWidths = Array.isArray(node.attrs?.colWidths) ? (node.attrs!.colWidths as unknown[]) : null
  const pxAt = (i: number): number => {
    const w = colWidths?.[i]
    return typeof w === 'number' && w > 0 ? w : 0
  }
  const anyWidth = colWidths?.length ? colCount > 0 && colWidths.some((w) => typeof w === 'number' && (w as number) > 0) : false
  const sumTw = anyWidth ? Math.round(Array.from({ length: colCount }, (_, i) => pxAt(i)).reduce((a, b) => a + b, 0) * PX_TO_TWIPS) : 0
  let grid = '<w:tblGrid>'
  for (let i = 0; i < colCount; i++) {
    const px = pxAt(i)
    grid += `<w:gridCol w:w="${px ? Math.round(px * PX_TO_TWIPS) : Math.floor(9360 / colCount)}"/>`
  }
  grid += '</w:tblGrid>'

  // 每列待补的 vMerge continue 行数。内部模型里被纵向合并的格子只存在于首行
  // （后续行没有该格），导出必须按列补齐 continue 格；否则该行少一格，
  // Word 会左对齐排布 → 整表列错位
  const openSpans: number[] = Array.from({ length: colCount }, () => 0)

  const trs = rows
    .map((row) => {
      const tcs: string[] = []
      let col = 0
      const emitContinue = (): void => {
        tcs.push('<w:tc><w:tcPr><w:vMerge/></w:tcPr><w:p/></w:tc>')
        openSpans[col] = (openSpans[col] ?? 0) - 1
        col++
      }
      for (const cell of row.content ?? []) {
        // 先补齐上方 rowspan 覆盖到本行的列
        while (col < colCount && (openSpans[col] ?? 0) > 0) emitContinue()
        const colspan = Math.max(1, Number(cell.attrs?.colspan ?? 1))
        const rowspan = Math.max(1, Number(cell.attrs?.rowspan ?? 1))
        // tcPr 子元素必须按 CT_TcPr 的顺序：tcW → gridSpan → vMerge → shd → vAlign
        let tcPr = '<w:tcPr>'
        if (anyWidth) {
          // 本格跨的列宽之和：Word 以 tcW 为准，缺了它会按内容重新分配列宽
          let w = 0
          for (let i = 0; i < colspan; i++) w += pxAt(col + i)
          if (w > 0) tcPr += `<w:tcW w:w="${Math.round(w * PX_TO_TWIPS)}" w:type="dxa"/>`
        }
        if (colspan > 1) tcPr += `<w:gridSpan w:val="${colspan}"/>`
        if (rowspan > 1) tcPr += '<w:vMerge w:val="restart"/>'
        const bg = typeof cell.attrs?.bg === 'string' ? cell.attrs.bg.replace(/^#/, '') : ''
        if (/^[0-9a-f]{6}$/i.test(bg)) tcPr += `<w:shd w:val="clear" w:color="auto" w:fill="${bg.toUpperCase()}"/>`
        const valign = cell.attrs?.valign
        if (valign === 'top' || valign === 'middle' || valign === 'bottom') {
          // 模型用 middle，OOXML 用 center
          tcPr += `<w:vAlign w:val="${valign === 'middle' ? 'center' : valign}"/>`
        }
        tcPr += '</w:tcPr>'
        if (rowspan > 1) {
          for (let i = 0; i < colspan; i++) openSpans[col + i] = rowspan - 1
        }
        // 单元格内容复用 blocksXml：支持列表/嵌套表格
        // （原实现统一走 paragraphXml，单元格里的列表会被整段丢弃）
        const inner = blocksXml(cell.content ?? [], ctx, null)
        tcs.push(`<w:tc>${tcPr}${inner || '<w:p/>'}</w:tc>`)
        col += colspan
      }
      while (col < colCount && (openSpans[col] ?? 0) > 0) emitContinue()
      return `<w:tr>${tcs.join('')}</w:tr>`
    })
    .join('')

  const borders =
    '<w:tblBorders>' +
    ['top', 'left', 'bottom', 'right', 'insideH', 'insideV']
      .map((side) => `<w:${side} w:val="single" w:sz="4" w:color="BFBFBF"/>`)
      .join('') +
    '</w:tblBorders>'
  // CT_TblPr 顺序：tblW → tblBorders → tblLayout；固定布局才能让 tblGrid 的列宽生效
  const tblW = sumTw > 0 ? `<w:tblW w:w="${sumTw}" w:type="dxa"/>` : '<w:tblW w:w="0" w:type="auto"/>'
  const layout = anyWidth ? '<w:tblLayout w:type="fixed"/>' : ''
  return `<w:tbl><w:tblPr>${tblW}${borders}${layout}</w:tblPr>${grid}${trs}</w:tbl>`
}

/** PM JSON 块序列 → body 片段（列表聚合 + 嵌套层级） */
function blocksXml(blocks: PMJSON[], ctx: ExportCtx, numId: number | null, ilvl = 0): string {
  let out = ''
  for (const node of blocks) {
    switch (node.type) {
      case 'bulletList':
        out += blocksXml(node.content ?? [], ctx, 1, ilvl)
        break
      case 'orderedList':
        out += blocksXml(node.content ?? [], ctx, 2, ilvl)
        break
      case 'listItem': {
        // listItem 内：段落 + 可能的嵌套列表
        for (const child of node.content ?? []) {
          if (child.type === 'paragraph') {
            out += paragraphXml(child, ctx, numId ? { id: numId, ilvl } : undefined)
          } else if (child.type === 'bulletList' || child.type === 'orderedList') {
            out += blocksXml([child], ctx, numId, ilvl + 1)
          }
        }
        break
      }
      case 'table':
        out += tableXml(node, ctx)
        break
      case 'pageBreak':
        // 分页符：单独一段，w:br w:type="page"
        out += '<w:p><w:r><w:br w:type="page"/></w:r></w:p>'
        break
      case 'heading':
      case 'paragraph':
        out += paragraphXml(node, ctx, numId ? { id: numId, ilvl } : undefined)
        break
      default:
        // 未知块：展开 content 兜底
        out += blocksXml(node.content ?? [], ctx, numId, ilvl)
        break
    }
  }
  return out
}

const XML_HEADER = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'

const CONTENT_TYPES = (mediaExts: string[]): string =>
  `${XML_HEADER}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
  `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
  `<Default Extension="xml" ContentType="application/xml"/>` +
  mediaExts.map((ext) => `<Default Extension="${ext}" ContentType="${IMAGE_MIME[ext] ?? 'application/octet-stream'}"/>`).join('') +
  `<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>` +
  `<Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>` +
  `<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>` +
  `</Types>`

const ROOT_RELS =
  `${XML_HEADER}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
  `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>` +
  `</Relationships>`

const NUMBERING_XML =
  `${XML_HEADER}<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">` +
  `<w:abstractNum w:abstractNumId="0"><w:multiLevelType w:val="hybridMultilevel"/>` +
  [0, 1, 2].map((l) => `<w:lvl w:ilvl="${l}"><w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="•"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="${720 + l * 360}" w:hanging="360"/></w:pPr></w:lvl>`).join('') +
  `</w:abstractNum>` +
  `<w:abstractNum w:abstractNumId="1"><w:multiLevelType w:val="hybridMultilevel"/>` +
  [0, 1, 2].map((l) => `<w:lvl w:ilvl="${l}"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%${l + 1}."/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="${720 + l * 360}" w:hanging="360"/></w:pPr></w:lvl>`).join('') +
  `</w:abstractNum>` +
  `<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>` +
  `<w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num>` +
  `</w:numbering>`

const STYLES_XML =
  `${XML_HEADER}<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">` +
  `<w:docDefaults><w:rPrDefault><w:rPr><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr></w:rPrDefault></w:docDefaults>` +
  [1, 2, 3, 4, 5, 6]
    .map((lvl) => {
      const sizes = { 1: 32, 2: 26, 3: 24, 4: 22, 5: 22, 6: 22 } as Record<number, number>
      return (
        `<w:style w:type="paragraph" w:styleId="Heading${lvl}">` +
        `<w:name w:val="heading ${lvl}"/><w:basedOn w:val="Normal"/><w:qFormat/>` +
        `<w:pPr><w:outlineLvl w:val="${lvl - 1}"/><w:spacing w:before="240" w:after="120"/></w:pPr>` +
        `<w:rPr><w:b/><w:sz w:val="${sizes[lvl] ?? 22}"/><w:szCs w:val="${sizes[lvl] ?? 22}"/></w:rPr>` +
        `</w:style>`
      )
    })
    .join('') +
  `</w:styles>`

/**
 * swd → docx Blob。
 * @param content PM 文档 JSON；assets 文档引用的资产（名 → Blob）
 */
export async function exportSwdToDocx(content: PMJSON, assets: Map<string, Blob>): Promise<Blob> {
  const zip = new JSZip()
  const ctx: ExportCtx = {
    zip,
    assets,
    mediaRels: new Map(),
    nextRid: 3, // rId1=numbering rId2=styles
    links: new Map(),
  }

  const body = blocksXml((content.content ?? []) as PMJSON[], ctx, null)
  const docRelsParts: string[] = [
    `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering" Target="numbering.xml"/>`,
    `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>`,
  ]
  for (const { rid, name } of ctx.mediaRels.values()) {
    docRelsParts.push(
      `<Relationship Id="${rid}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/${name}"/>`,
    )
  }
  for (const [href, rid] of ctx.links) {
    docRelsParts.push(
      `<Relationship Id="${rid}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="${esc(href)}" TargetMode="External"/>`,
    )
  }

  const documentXml =
    `${XML_HEADER}<w:document ` +
    `xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" ` +
    `xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ` +
    `xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing">` +
    `<w:body>${body}${sectPrXml(content.attrs)}</w:body>` +
    `</w:document>`

  zip.file('[Content_Types].xml', CONTENT_TYPES([...new Set([...ctx.mediaRels.values()].map((m) => (m.name.split('.').pop() ?? 'png').toLowerCase()))]))
  zip.file('_rels/.rels', ROOT_RELS)
  zip.file('word/document.xml', documentXml)
  zip.file('word/_rels/document.xml.rels', `${XML_HEADER}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${docRelsParts.join('')}</Relationships>`)
  zip.file('word/numbering.xml', NUMBERING_XML)
  zip.file('word/styles.xml', STYLES_XML)

  return zip.generateAsync({ type: 'blob', compression: 'DEFLATE' })
}

/** 导出时收集文档引用的资产（与编辑器保存逻辑一致） */
export function collectUsedAssets(json: PMJSON, assets: Map<string, Blob>): Map<string, Blob> {
  const used = new Map<string, Blob>()
  const walk = (node: PMJSON): void => {
    if (node.type === 'image' && typeof node.attrs?.src === 'string' && node.attrs.src.startsWith('assets/')) {
      const name = node.attrs.src.slice('assets/'.length)
      if (!used.has(name)) {
        const blob = assets.get(name)
        if (blob) used.set(name, blob)
      }
    }
    for (const child of node.content ?? []) walk(child)
  }
  walk(json)
  return used
}

/** manifest 转换时间戳（导出文件名等场景预留） */
export type { OfficeManifest }
