/**
 * spt → pptx 导出（jszip 手工构建最小 PresentationML 包）。
 *
 * 输出：幻灯片（背景/文本框/图片/形状，坐标 960×540px → EMU），
 * 含最小合法的 slideMaster / slideLayout / theme（PowerPoint / WPS /
 * LibreOffice 可打开，M4 兼容性实测项）。文本样式：加粗/斜体/字号/颜色/对齐。
 */
import JSZip from 'jszip'
import { pxToEmu, type SptDoc, type SptLine, type SptShapeBlock, type SptTextBlock } from './slide-model'

const XML_HEADER = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
const NS_P = 'http://schemas.openxmlformats.org/presentationml/2006/main'
const NS_A = 'http://schemas.openxmlformats.org/drawingml/2006/main'
const NS_R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const REL_P = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide'
const REL_IMAGE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/image'

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;')
}

const IMAGE_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  bmp: 'image/bmp',
  svg: 'image/svg+xml',
  webp: 'image/webp',
}

/** 行内 run XML */
function runsXml(lines: SptLine[]): string {
  return lines
    .map((line) => {
      // OOXML 的对齐取值：ctr / r / just（两端）/ dist（分散）
      const ALGN: Record<string, string> = { center: 'ctr', right: 'r', justify: 'just', distributed: 'dist' }
      const pPr = line.align && line.align !== 'left' ? `<a:pPr algn="${ALGN[line.align]}"/>` : ''
      const runs = line.spans
        .map((span) => {
          if (!span.text) return ''
          const fills =
            span.color && /^#[0-9A-Fa-f]{6}$/.test(span.color)
              ? `<a:solidFill><a:srgbClr val="${span.color.slice(1)}"/></a:solidFill>`
              : ''
          const attrs = `sz="${Math.round((span.size ?? 18) * 75)}"${span.bold ? ' b="1"' : ''}${span.italic ? ' i="1"' : ''}`
          // 声明与赋值合并:rPr 只在此处形成一次,拆成两步会多一个无用中间状态。
          const rPr = `<a:rPr lang="en-US" ${attrs}>${fills}</a:rPr>`
          return `<a:r>${rPr}<a:t>${esc(span.text)}</a:t></a:r>`
        })
        .join('')
      return `<a:p>${pPr}${runs || '<a:endParaRPr/>'}</a:p>`
    })
    .join('')
}

/** 旋转 / 翻转 → a:xfrm 属性（缺省空串；rot 单位 1/60000 度） */
function xfrmTransform(block: { rot?: number; flipH?: boolean; flipV?: boolean }): string {
  const parts: string[] = []
  if (block.rot) parts.push(`rot="${Math.round(block.rot * 60000)}"`)
  if (block.flipH) parts.push('flipH="1"')
  if (block.flipV) parts.push('flipV="1"')
  return parts.length ? ` ${parts.join(' ')}` : ''
}

/** 文本/形状 sp XML */
function spXml(id: number, block: SptTextBlock | SptShapeBlock): string {
  const geom = block.type === 'shape' ? block.shape : 'rect'
  // 不透明度 → a:alpha（放在 srgbClr 内，作用于填充与描边，与渲染的整块透明一致）
  const alpha =
    block.type === 'shape' && block.opacity != null && block.opacity < 1
      ? `<a:alpha val="${Math.round(block.opacity * 100000)}"/>`
      : ''
  const fill =
    block.type === 'shape' && block.fill && /^#[0-9A-Fa-f]{6}$/.test(block.fill)
      ? `<a:solidFill><a:srgbClr val="${block.fill.slice(1)}">${alpha}</a:srgbClr></a:solidFill>`
      : block.type === 'shape'
        ? '<a:noFill/>'
        : ''
  // 描边（a:ln）：形状有 line 才写；宽度单位 EMU（1px ≈ 9525）
  const line =
    block.type === 'shape' && block.line && /^#[0-9A-Fa-f]{6}$/.test(block.line)
      ? `<a:ln w="${pxToEmu(Math.max(1, block.lineWidth ?? 1))}"><a:solidFill><a:srgbClr val="${block.line.slice(1)}">${alpha}</a:srgbClr></a:solidFill></a:ln>`
      : ''
  const txBody =
    block.type === 'text'
      ? `<p:txBody><a:bodyPr wrap="square"><a:normAutofit/></a:bodyPr>${runsXml(block.lines)}</p:txBody>`
      : `<p:txBody><a:bodyPr/><a:p><a:endParaRPr/></a:p></p:txBody>`
  return (
    `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="Block ${id}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>` +
    `<p:spPr><a:xfrm${xfrmTransform(block)}><a:off x="${pxToEmu(block.x)}" y="${pxToEmu(block.y)}"/><a:ext cx="${pxToEmu(block.w)}" cy="${pxToEmu(block.h)}"/></a:xfrm>` +
    `<a:prstGeom prst="${geom === 'ellipse' ? 'ellipse' : 'rect'}"><a:avLst/></a:prstGeom>${fill}${line}</p:spPr>` +
    txBody +
    `</p:sp>`
  )
}

/** 图片 pic XML */
function picXml(
  id: number,
  block: { x: number; y: number; w: number; h: number; rot?: number; flipH?: boolean; flipV?: boolean },
  rid: string,
): string {
  return (
    `<p:pic><p:nvPicPr><p:cNvPr id="${id}" name="Picture ${id}"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr>` +
    `<p:blipFill><a:blip r:embed="${rid}"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>` +
    `<p:spPr><a:xfrm${xfrmTransform(block)}><a:off x="${pxToEmu(block.x)}" y="${pxToEmu(block.y)}"/><a:ext cx="${pxToEmu(block.w)}" cy="${pxToEmu(block.h)}"/></a:xfrm>` +
    `<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>`
  )
}

/** 最小 theme（clrScheme/fontScheme/fmtScheme 必填元素） */
const THEME_XML =
  `${XML_HEADER}<a:theme xmlns:a="${NS_A}" name="SCloud">` +
  `<a:themeElements>` +
  `<a:clrScheme name="SCloud"><a:dk1><a:srgbClr val="1D1B20"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1>` +
  `<a:dk2><a:srgbClr val="4A4458"/></a:dk2><a:lt2><a:srgbClr val="ECE6F0"/></a:lt2>` +
  `<a:accent1><a:srgbClr val="65558F"/></a:accent1><a:accent2><a:srgbClr val="625B71"/></a:accent2>` +
  `<a:accent3><a:srgbClr val="7D5260"/></a:accent3><a:accent4><a:srgbClr val="B3261E"/></a:accent4>` +
  `<a:accent5><a:srgbClr val="386A20"/></a:accent5><a:accent6><a:srgbClr val="7D5260"/></a:accent6>` +
  `<a:hlink><a:srgbClr val="0000FF"/></a:hlink><a:folHlink><a:srgbClr val="FF00FF"/></a:folHlink></a:clrScheme>` +
  `<a:fontScheme name="SCloud"><a:majorFont><a:latin typeface="Calibri Light"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont>` +
  `<a:minorFont><a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont></a:fontScheme>` +
  `<a:fmtScheme name="SCloud">` +
  `<a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst>` +
  `<a:lnStyleLst><a:ln><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst>` +
  `<a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>` +
  `<a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst>` +
  `</a:fmtScheme></a:themeElements></a:theme>`

const MASTER_XML =
  `${XML_HEADER}<p:sldMaster xmlns:p="${NS_P}" xmlns:a="${NS_A}" xmlns:r="${NS_R}">` +
  `<p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>` +
  `<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>` +
  `</p:spTree></p:cSld><p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>` +
  `<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst></p:sldMaster>`

const LAYOUT_XML =
  `${XML_HEADER}<p:sldLayout xmlns:p="${NS_P}" xmlns:a="${NS_A}" xmlns:r="${NS_R}" type="blank" preserve="1">` +
  `<p:cSld name="Blank"><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>` +
  `<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>` +
  `</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>`

/** spt → pptx Blob（assets：文档引用的资产，名 → Blob） */
export async function exportSptToPptx(doc: SptDoc, assets: Map<string, Blob>): Promise<Blob> {
  const zip = new JSZip()
  const mediaRels = new Map<string, { rid: string; name: string }>()
  let mediaCount = 0

  const slideXmls: string[] = doc.slides.map((slide) => {
    let id = 2
    const parts: string[] = []
    for (const block of slide.blocks) {
      if (block.type === 'image' && block.src.startsWith('assets/')) {
        const assetName = block.src.slice('assets/'.length)
        // 资产缺失（图片丢了/未随容器保存）时不能登记 media：否则 rels 会指向
        // 包内不存在的 part，PowerPoint 打开即报「需要修复」。直接跳过该块。
        if (!assets.has(assetName)) {
          console.warn(`[pptx-export] missing asset, skip image block: ${assetName}`)
          continue
        }
        let media = mediaRels.get(assetName)
        if (!media) {
          const ext = (assetName.split('.').pop() || 'png').toLowerCase()
          media = { rid: `rIdImg${++mediaCount}`, name: `image${mediaCount}.${ext}` }
          mediaRels.set(assetName, media)
        }
        parts.push(picXml(id++, block, media.rid))
        continue
      }
      if (block.type === 'text') parts.push(spXml(id++, block))
      else if (block.type === 'shape') parts.push(spXml(id++, block))
    }
    const bg = slide.bg && /^#[0-9A-Fa-f]{6}$/.test(slide.bg)
      ? `<p:bg><p:bgPr><a:solidFill><a:srgbClr val="${slide.bg.slice(1)}"/></a:solidFill><a:effectLst/></p:bgPr></p:bg>`
      : ''
    const xml =
      `${XML_HEADER}<p:sld xmlns:p="${NS_P}" xmlns:a="${NS_A}" xmlns:r="${NS_R}">` +
      `<p:cSld>${bg}<p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>` +
      `<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>` +
      parts.join('') +
      `</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>`
    return xml
  })

  // 注入媒体字节
  for (const [assetName, media] of mediaRels) {
    const blob = assets.get(assetName)
    if (blob) zip.file(`ppt/media/${media.name}`, blob)
  }

  // presentation.xml + rels
  const slideIds = slideXmls
    .map((_, i) => `<p:sldId id="${256 + i}" r:id="rIdSlide${i + 1}"/>`)
    .join('')
  zip.file(
    'ppt/presentation.xml',
    `${XML_HEADER}<p:presentation xmlns:p="${NS_P}" xmlns:r="${NS_R}">` +
      `<p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rIdMaster"/></p:sldMasterIdLst>` +
      `<p:sldIdLst>${slideIds}</p:sldIdLst>` +
      `<p:sldSz cx="${pxToEmu(doc.width || 960)}" cy="${pxToEmu(doc.height || 540)}"/><p:notesSz cx="${pxToEmu(686)}" cy="${pxToEmu(914)}"/></p:presentation>`,
  )
  const presRels =
    `<Relationship Id="rIdMaster" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/>` +
    slideXmls.map((_, i) => `<Relationship Id="rIdSlide${i + 1}" Type="${REL_P}" Target="slides/slide${i + 1}.xml"/>`).join('')
  // 注：theme 由 slideMaster 的 rId2 引用，presentation 不再重复挂一条
  // 悬空关系（未引用的关系在严格校验下可能触发 PowerPoint「需要修复」）
  zip.file('ppt/_rels/presentation.xml.rels', `${XML_HEADER}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${presRels}</Relationships>`)

  // slides + rels
  slideXmls.forEach((xml, i) => {
    zip.file(`ppt/slides/slide${i + 1}.xml`, xml)
    const slideRels = [...mediaRels.entries()]
      .filter(([assetName]) => slideXmls[i]!.includes(`r:embed="${mediaRels.get(assetName)!.rid}"`))
      .map(([, media]) => `<Relationship Id="${media.rid}" Type="${REL_IMAGE}" Target="../media/${media.name}"/>`)
      .join('')
    zip.file(
      `ppt/slides/_rels/slide${i + 1}.xml.rels`,
      `${XML_HEADER}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${slideRels}</Relationships>`,
    )
  })

  zip.file('ppt/slideMasters/slideMaster1.xml', MASTER_XML)
  zip.file(
    'ppt/slideMasters/_rels/slideMaster1.xml.rels',
    `${XML_HEADER}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
      `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>` +
      `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/>` +
      `</Relationships>`,
  )
  zip.file('ppt/slideLayouts/slideLayout1.xml', LAYOUT_XML)
  zip.file(
    'ppt/slideLayouts/_rels/slideLayout1.xml.rels',
    `${XML_HEADER}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
      `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/>` +
      `</Relationships>`,
  )
  zip.file('ppt/theme/theme1.xml', THEME_XML)

  // [Content_Types].xml
  const mediaExts = [...new Set([...mediaRels.values()].map((m) => (m.name.split('.').pop() ?? 'png').toLowerCase()))]
  zip.file(
    '[Content_Types].xml',
    `${XML_HEADER}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
      `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
      `<Default Extension="xml" ContentType="application/xml"/>` +
      mediaExts.map((ext) => `<Default Extension="${ext}" ContentType="${IMAGE_MIME[ext] ?? 'application/octet-stream'}"/>`).join('') +
      `<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>` +
      `<Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>` +
      `<Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>` +
      `<Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>` +
      slideXmls
        .map(
          (_, i) =>
            `<Override PartName="/ppt/slides/slide${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`,
        )
        .join('') +
      `</Types>`,
  )
  zip.file('_rels/.rels', `${XML_HEADER}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` + `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/></Relationships>`)

  return zip.generateAsync({ type: 'blob', compression: 'DEFLATE' })
}
