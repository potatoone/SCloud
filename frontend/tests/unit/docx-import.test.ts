/**
 * docx 导入器：表格纵向合并（w:vMerge）回归测试。
 *
 * 历史缺陷：解析游标用 `while (active.has(c)) c++` 跳过"被上方合并占用的列"——
 * 但上一行的每个格都会登记 active，游标因此被推到所有列之后，owner 恒为空：
 * 纵向合并被拍平成独立单元格（延续格还会被追加到行尾造成列错位），
 * 且丢失清单不报，用户看到的是"转换无损失"。
 *
 * @see frontend/src/lib/office/docx-import.ts parseTable
 */
import JSZip from 'jszip'
import { describe, expect, it } from 'vitest'
import { importDocx } from '@/lib/office/docx-import'
import { exportSwdToDocx } from '@/lib/office/docx-export'
import type { PMJSON } from '@/lib/office/schema'

/** 构造只含 word/document.xml 的最小 docx（导入器只需要该部件） */
async function makeDocx(bodyXml: string): Promise<ArrayBuffer> {
  const zip = new JSZip()
  zip.file(
    'word/document.xml',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
      `<w:body>${bodyXml}</w:body></w:document>`,
  )
  return zip.generateAsync({ type: 'arraybuffer' })
}

const para = (text: string): string => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`

/** 单元格：merge=restart 写 v:val="restart"，continue 写裸 vMerge */
function tc(text: string, merge?: 'restart' | 'continue'): string {
  const pr = merge
    ? `<w:tcPr><w:vMerge${merge === 'restart' ? ' w:val="restart"' : ''}/></w:tcPr>`
    : ''
  return `<w:tc>${pr}${para(text)}</w:tc>`
}

function tbl(rows: string): string {
  return (
    '<w:tbl><w:tblGrid><w:gridCol w:w="1500"/><w:gridCol w:w="1500"/></w:tblGrid>' +
    `${rows}</w:tbl>`
  )
}

const firstTable = (content: PMJSON): PMJSON => content.content![0]!
const rowsOf = (table: PMJSON): PMJSON[] => table.content!
const cellAt = (row: PMJSON, i: number): PMJSON => row.content![i]!
const textOf = (cell: PMJSON): string => cell.content![0]!.content![0]!.text!

describe('docx-import / 分页符', () => {
  it('w:br w:type="page" → pageBreak 块（不再被降级为软换行）', async () => {
    const bytes = await makeDocx(
      '<w:p><w:r><w:t>一</w:t><w:br w:type="page"/><w:t>二</w:t></w:r></w:p>',
    )
    const blocks = (await importDocx(bytes)).content.content ?? []
    expect(blocks.map((b) => b.type)).toEqual(['paragraph', 'pageBreak', 'paragraph'])
  })

  it('w:pageBreakBefore → 段落前插分页符', async () => {
    const bytes = await makeDocx(
      '<w:p><w:pPr><w:pageBreakBefore/></w:pPr><w:r><w:t>新页</w:t></w:r></w:p>',
    )
    const blocks = (await importDocx(bytes)).content.content ?? []
    expect(blocks[0]?.type).toBe('pageBreak')
    expect(blocks[1]?.type).toBe('paragraph')
  })

  it('导出：pageBreak → <w:br w:type="page"/>', async () => {
    const blob = await exportSwdToDocx(
      {
        type: 'doc',
        content: [
          { type: 'paragraph', content: [] },
          { type: 'pageBreak' },
          { type: 'paragraph', content: [] },
        ],
      } as PMJSON,
      new Map(),
    )
    const zip = await JSZip.loadAsync(await blob.arrayBuffer())
    const xml = (await zip.file('word/document.xml')!.async('string')) as string
    expect(xml).toContain('<w:br w:type="page"/>')
  })
})

describe('docx-import / 段落版式', () => {
  it('行距 / 缩进 / 段前后距 → 块属性（twips 换算）', async () => {
    const bytes = await makeDocx(
      '<w:p><w:pPr>' +
        '<w:spacing w:line="360" w:lineRule="auto" w:before="120" w:after="240"/>' +
        '<w:ind w:left="480"/>' +
        '</w:pPr><w:r><w:t>正文</w:t></w:r></w:p>',
    )
    const [para] = (await importDocx(bytes)).content.content ?? []
    // 360/240 = 1.5 倍；120twips = 8px；240twips = 16px；480twips = 32px
    expect(para!.attrs!.lineHeight).toBe(1.5)
    expect(para!.attrs!.spaceBefore).toBe(8)
    expect(para!.attrs!.spaceAfter).toBe(16)
    expect(para!.attrs!.indent).toBe(32)
  })

  it('导出：块属性回写 w:spacing / w:ind', async () => {
    const blob = await exportSwdToDocx(
      {
        type: 'doc',
        content: [
          {
            type: 'paragraph',
            attrs: { lineHeight: 2, spaceAfter: 12, indent: 32 },
            content: [{ type: 'text', text: 'x' }],
          },
        ],
      } as PMJSON,
      new Map(),
    )
    const zip = await JSZip.loadAsync(await blob.arrayBuffer())
    const xml = (await zip.file('word/document.xml')!.async('string')) as string
    expect(xml).toContain('w:line="480"')
    expect(xml).toContain('w:after="180"')
    expect(xml).toContain('w:left="480"')
  })
})

describe('docx-import / vMerge 纵向合并', () => {
  it('延续格使上方格 rowspan 递增，且不在本行产出多余单元格', async () => {
    const bytes = await makeDocx(
      tbl(`<w:tr>${tc('A', 'restart')}${tc('B')}</w:tr><w:tr>${tc('', 'continue')}${tc('C')}</w:tr>`),
    )
    const table = firstTable((await importDocx(bytes)).content)
    const rows = rowsOf(table)

    expect(rows).toHaveLength(2)
    expect(cellAt(rows[0]!, 0).attrs!.rowspan).toBe(2)
    // 延续行只应剩 C 一个格（合并语义由 rowspan 表达）
    expect(rows[1]!.content).toHaveLength(1)
    expect(textOf(cellAt(rows[1]!, 0))).toBe('C')
  })

  it('普通格终结该列的合并归属，后续行不再被上方 rowspan 影响', async () => {
    const bytes = await makeDocx(
      tbl(
        `<w:tr>${tc('A', 'restart')}${tc('B')}</w:tr>` +
          `<w:tr>${tc('', 'continue')}${tc('C')}</w:tr>` +
          `<w:tr>${tc('D')}${tc('E')}</w:tr>`,
      ),
    )
    const table = firstTable((await importDocx(bytes)).content)
    const rows = rowsOf(table)

    expect(rows).toHaveLength(3)
    expect(cellAt(rows[0]!, 0).attrs!.rowspan).toBe(2)
    expect(rows[1]!.content).toHaveLength(1)
    // 第三行两列都应是普通格（列不错位）
    expect(textOf(cellAt(rows[2]!, 0))).toBe('D')
    expect(textOf(cellAt(rows[2]!, 1))).toBe('E')
  })

  it('合并发生在第二列时，第一列不受影响', async () => {
    const bytes = await makeDocx(
      tbl(`<w:tr>${tc('A')}${tc('B', 'restart')}</w:tr><w:tr>${tc('C')}${tc('', 'continue')}</w:tr>`),
    )
    const table = firstTable((await importDocx(bytes)).content)
    const rows = rowsOf(table)

    expect(rows).toHaveLength(2)
    expect(cellAt(rows[0]!, 1).attrs!.rowspan).toBe(2)
    expect(rows[1]!.content).toHaveLength(1)
    expect(textOf(cellAt(rows[1]!, 0))).toBe('C')
  })
})

/**
 * 超链接协议白名单（R8 P1-2）。
 *
 * 历史缺陷：docx 关系里的 Target 被原样搬进 link mark 的 href，
 * schema 的 toDOM 再原样渲染成 `<a href>`。恶意文档写入
 * `Target="javascript:alert(1)"`，用户在编辑器点击链接即在应用
 * origin 内执行脚本（运行时 PoC 已跑通，见 AUDIT_REPORT_R8.md P1-2）。
 */
describe('docx-import / 超链接协议白名单', () => {
  /** 构造带关系部件的 docx：r:id → Target 映射写在 word/_rels/document.xml.rels */
  async function makeDocxWithLink(target: string): Promise<ArrayBuffer> {
    const zip = new JSZip()
    zip.file(
      'word/document.xml',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"' +
        ' xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
        '<w:body><w:p><w:hyperlink r:id="rId1"><w:r><w:t>链接文字</w:t></w:r></w:hyperlink></w:p>' +
        '</w:body></w:document>',
    )
    zip.file(
      'word/_rels/document.xml.rels',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        `<Relationship Id="rId1"` +
        ' Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink"' +
        ` Target="${target}" TargetMode="External"/>` +
        '</Relationships>',
    )
    return zip.generateAsync({ type: 'arraybuffer' })
  }

  /** 取第一段的全部内联节点（text/link 等） */
  const inlineOf = (content: PMJSON): PMJSON[] => content.content![0]!.content ?? []

  it('javascript: 链接被丢弃：不生成 link mark，但文本保留', async () => {
    const bytes = await makeDocxWithLink("javascript:alert('XSS')")
    const inline = inlineOf((await importDocx(bytes)).content)
    expect(inline).toHaveLength(1)
    expect(inline[0]!.type).toBe('text')
    expect(inline[0]!.text).toBe('链接文字')
    expect(inline[0]!.marks ?? []).toHaveLength(0)
  })

  it('data: / vbscript: / 控制字符变体同样被丢弃', async () => {
    for (const target of [
      'data:text/html;base64,PHNjcmlwdD4=',
      'vbscript:msgbox(1)',
      'java\tscript:alert(1)',
    ]) {
      const inline = inlineOf((await importDocx(await makeDocxWithLink(target))).content)
      expect(inline.some((n) => n.type === 'link'), `target=${target} 不应生成 link`).toBe(false)
      expect(inline[0]!.text).toBe('链接文字')
    }
  })

  it('http(s) / mailto: 链接正常保留为 link mark', async () => {
    const http = inlineOf((await importDocx(await makeDocxWithLink('https://example.com/a'))).content)
    expect(http[0]!.marks?.[0]).toEqual({ type: 'link', attrs: { href: 'https://example.com/a' } })

    const mail = inlineOf((await importDocx(await makeDocxWithLink('mailto:a@example.com'))).content)
    expect(mail[0]!.marks?.[0]).toEqual({ type: 'link', attrs: { href: 'mailto:a@example.com' } })
  })
})
