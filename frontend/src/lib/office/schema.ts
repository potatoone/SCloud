/**
 * swd v1 文档 schema（ProseMirror）。
 *
 * content.json 即此 schema 的文档 JSON（单一真相源）；
 * 导入器（docx-import）产出此形状，编辑器加载/保存同一形状。
 *
 * 子集边界（docs/features/office-suite.md）：
 * 段落 / 标题 1-6 / 列表 / 内联格式（粗斜下删、颜色、字号、链接）；
 * 表格（含合并单元格 colspan/rowspan）与图片（assets 引用）。
 */
import { Schema } from 'prosemirror-model'
import type { DOMOutputSpec } from 'prosemirror-model'
import { safeCssColor, safeCssFontSize } from '@/lib/css-safe'
import { safeLinkHref } from '@/lib/safe-url'

/** ProseMirror 文档 JSON（content.json 的形状） */
export interface PMJSON {
  type: string
  attrs?: Record<string, unknown>
  content?: PMJSON[]
  marks?: { type: string; attrs?: Record<string, unknown> }[]
  text?: string
}

/** 内联格式标记（导入器/编辑器共用形状） */
export interface PMMark {
  type: string
  attrs?: Record<string, unknown>
}

/** 段落 / 标题共用的块级格式属性（对齐 + 缩进 + 行距 + 段前后距） */
const PARA_ATTRS = {
  align: { default: null },
  /** 左缩进（px；中文正文常用「首行缩进 2 字符」≈ 32px） */
  indent: { default: null },
  /** 行距倍数（1 = 单倍，1.5 = 1.5 倍） */
  lineHeight: { default: null },
  /** 段前间距（px） */
  spaceBefore: { default: null },
  /** 段后间距（px） */
  spaceAfter: { default: null },
}

/** 块级格式属性 → CSS（未设置的项不写，避免覆盖主题样式） */
function paraStyle(attrs: Record<string, unknown>): string {
  const out: string[] = []
  if (typeof attrs.align === 'string' && attrs.align) {
    // 分散对齐 = 每一行（含末行）都两端对齐；CSS 里靠 text-align-last 补末行
    if (attrs.align === 'distributed') {
      out.push('text-align:justify', 'text-align-last:justify')
    } else {
      out.push(`text-align:${attrs.align}`)
    }
  }
  if (typeof attrs.indent === 'number' && attrs.indent) out.push(`margin-left:${attrs.indent}px`)
  if (typeof attrs.lineHeight === 'number' && attrs.lineHeight) out.push(`line-height:${attrs.lineHeight}`)
  if (typeof attrs.spaceBefore === 'number' && attrs.spaceBefore) out.push(`margin-top:${attrs.spaceBefore}px`)
  if (typeof attrs.spaceAfter === 'number' && attrs.spaceAfter) out.push(`margin-bottom:${attrs.spaceAfter}px`)
  return out.join(';')
}

/** DOM style → 块级格式属性（粘贴 HTML / 编辑器往返都用这一份换算） */
function paraAttrsFromDOM(dom: HTMLElement): Record<string, unknown> {
  const num = (v: string): number | null => {
    const n = Number.parseFloat(v)
    return Number.isFinite(n) && n !== 0 ? n : null
  }
  const st = dom.style
  return {
    // text-align:justify + text-align-last:justify 是"分散对齐"（末行也撑满）
    align:
      st.textAlign === 'justify' && st.textAlignLast === 'justify'
        ? 'distributed'
        : st.textAlign || null,
    indent: num(st.marginLeft),
    lineHeight: num(st.lineHeight),
    spaceBefore: num(st.marginTop),
    spaceAfter: num(st.marginBottom),
  }
}

/**
 * 表格单元格 attrs（td / th 共用）。
 * - colspan / rowspan：合并跨度（docx 的 gridSpan / vMerge）
 * - bg：单元格底色 #RRGGBB（docx 的 w:shd/@w:fill）
 * - valign：垂直对齐（docx 的 w:vAlign，center ↔ middle 命名差异在此抹平）
 */
const CELL_ATTRS = {
  colspan: { default: 1 },
  rowspan: { default: 1 },
  bg: { default: null },
  valign: { default: null },
}

/** 从 DOM 读取单元格属性（HTML 粘贴路径；docx 走导入器直接产出 attrs） */
function cellAttrsFromDOM(dom: HTMLElement | string): Record<string, unknown> {
  if (typeof dom === 'string') return { colspan: 1, rowspan: 1, bg: null, valign: null }
  const el = dom as HTMLTableCellElement
  const bg = el.style.backgroundColor
  const valign = el.style.verticalAlign
  return {
    colspan: Number(el.colSpan) || 1,
    rowspan: Number(el.rowSpan) || 1,
    bg: bg ? rgbToHex(bg) : null,
    valign: valign === 'middle' || valign === 'bottom' || valign === 'top' ? valign : null,
  }
}

function cellToDOM(tag: 'td' | 'th', node: { attrs: Record<string, unknown> }): [string, Record<string, unknown>, number] {
  const style: string[] = []
  if (typeof node.attrs.bg === 'string' && node.attrs.bg) style.push(`background-color:${node.attrs.bg}`)
  if (typeof node.attrs.valign === 'string' && node.attrs.valign) style.push(`vertical-align:${node.attrs.valign}`)
  return [
    tag,
    {
      colspan: node.attrs.colspan !== 1 ? node.attrs.colspan : undefined,
      rowspan: node.attrs.rowspan !== 1 ? node.attrs.rowspan : undefined,
      style: style.length ? style.join(';') : undefined,
    },
    0,
  ]
}

/** CSS 颜色 → #RRGGBB（浏览器把多种写法归一成 rgb()/rgba()）；非 RGB 形式返回 null */
function rgbToHex(color: string): string | null {
  const m = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/.exec(color)
  if (!m) return /^#[0-9a-f]{6}$/i.test(color) ? color.toUpperCase() : null
  const hex = (n: string): string => Number(n).toString(16).padStart(2, '0')
  return `#${hex(m[1]!)}${hex(m[2]!)}${hex(m[3]!)}`.toUpperCase()
}

/** 从 DOM 的 colgroup 读列宽（HTML 粘贴路径；docx 走导入器直接产出 attrs） */
function tableAttrsFromDOM(dom: HTMLElement | string): Record<string, unknown> {
  if (typeof dom === 'string') return { colWidths: null }
  const cols = Array.from(dom.querySelectorAll('colgroup > col')) as HTMLElement[]
  const widths = cols.map((col) => {
    // style.width 优先；Excel 粘贴的 HTML 用的是 width 属性（px）。
    // 百分比宽度不能当像素用，一律视为无效 → 整表退回等宽
    const raw = col.style.width || col.getAttribute('width') || ''
    if (!raw || raw.includes('%')) return 0
    return Math.round(Number.parseFloat(raw) || 0)
  })
  // 必须每列都有有效宽度才认，否则（部分列缺省时）会算出错误的相对比例
  const ok = widths.length > 0 && widths.every((w) => w > 0)
  return { colWidths: ok ? widths : null }
}

/** 列宽 → colgroup（等宽时输出空 colgroup 之外的默认布局，与旧行为一致） */
function tableToDOM(colWidths: unknown): DOMOutputSpec {
  const cols = Array.isArray(colWidths) ? (colWidths as unknown[]) : null
  const valid = cols?.length ? cols.every((w) => typeof w === 'number' && w > 0) : false
  if (!cols?.length || !valid) return ['table', ['tbody', 0]]
  // col 必须挂在 colgroup 下；tbody 负责承载内容（0 = contentDOM）
  return ['table', ['colgroup', ...cols.map((w) => ['col', { style: `width:${Math.round(w as number)}px` }])], ['tbody', 0]]
}

export const swdSchema = new Schema({
  nodes: {
    // page：页面设置（纸张/方向/页边距），存于文档根节点 attrs，
    // 随 content.json 持久化；缺省时由编辑器按 A4 纵向渲染（page-model 的 DEFAULT_PAGE）
    doc: { content: 'block+', attrs: { page: { default: null } } },

    paragraph: {
      group: 'block',
      content: 'inline*',
      attrs: PARA_ATTRS,
      parseDOM: [{ tag: 'p', getAttrs: (dom) => paraAttrsFromDOM(dom as HTMLElement) }],
      toDOM: (node) => ['p', { style: paraStyle(node.attrs) }, 0],
    },

    /**
     * 分页符：块级原子节点。
     * 导入 docx 时 `w:br w:type="page"` 落到这里（此前被降级为软换行，
     * 且丢失清单不报）；导出时写回 `<w:br w:type="page"/>`。
     */
    pageBreak: {
      group: 'block',
      atom: true,
      selectable: true,
      toDOM: () => ['div', { class: 'swd-page-break', 'data-page-break': '' }],
      parseDOM: [{ tag: 'div[data-page-break]' }],
    },

    heading: {
      group: 'block',
      content: 'inline*',
      attrs: {
        level: { default: 1 },
        ...PARA_ATTRS,
      },
      parseDOM: [1, 2, 3, 4, 5, 6].map((level) => ({
        tag: `h${level}`,
        getAttrs: (dom) => ({ level, ...paraAttrsFromDOM(dom as HTMLElement) }),
      })),
      /**
       * 容错：历史文档里可能存了越界 level（曾因 applyLevel 把 -1 哨兵当级别写入，
       * 见 doc-format 的 applyLevel 注释）。字符串拼接会得到 `h-1` / `h0` 这类不存在
       * 的标签（HTMLElement、display:inline），标题样式全失效。这里钳到 1..6，
       * 保证任何输入都产出合法标签 —— 已损坏的旧文件无需迁移即可正常显示。
       */
      toDOM: (node) => {
        const raw = Number(node.attrs.level)
        const level = Number.isFinite(raw) && raw >= 1 && raw <= 6 ? Math.floor(raw) : 1
        return [`h${level}`, { style: paraStyle(node.attrs) }, 0]
      },
    },

    bulletList: {
      group: 'block',
      content: 'listItem+',
      parseDOM: [{ tag: 'ul' }],
      toDOM: () => ['ul', 0],
    },

    orderedList: {
      group: 'block',
      content: 'listItem+',
      attrs: { start: { default: 1 } },
      parseDOM: [
        { tag: 'ol', getAttrs: (dom) => ({ start: (dom as HTMLOListElement).start || 1 }) },
      ],
      toDOM: (node) => ['ol', node.attrs.start !== 1 ? { start: node.attrs.start } : {}, 0],
    },

    listItem: {
      content: 'paragraph block*',
      parseDOM: [{ tag: 'li' }],
      toDOM: () => ['li', 0],
    },

    table: {
      group: 'block',
      content: 'tableRow+',
      tableRole: 'table',
      attrs: {
        /**
         * 列宽（px 数组，按列序号）；null = 未指定 → 等宽。
         * 有了它导入的 docx 才不会被拉平成等宽表（导出侧写回 w:tblGrid + 固定布局）。
         * 注意渲染仍受 `table-layout: fixed; width: 100%` 约束，各列按这里的比例分配。
         */
        colWidths: { default: null },
      },
      parseDOM: [{ tag: 'table', getAttrs: tableAttrsFromDOM }],
      toDOM: (node) => tableToDOM(node.attrs.colWidths),
    },

    tableRow: {
      content: '(tableCell | tableHeader)+',
      tableRole: 'row',
      parseDOM: [{ tag: 'tr' }],
      toDOM: () => ['tr', 0],
    },

    tableCell: {
      content: 'block+',
      tableRole: 'cell',
      attrs: CELL_ATTRS,
      parseDOM: [{ tag: 'td', getAttrs: cellAttrsFromDOM }],
      toDOM: (node) => cellToDOM('td', node),
    },

    tableHeader: {
      content: 'block+',
      tableRole: 'header_cell',
      attrs: CELL_ATTRS,
      parseDOM: [{ tag: 'th', getAttrs: cellAttrsFromDOM }],
      toDOM: (node) => cellToDOM('th', node),
    },

    image: {
      group: 'inline',
      inline: true,
      draggable: true,
      attrs: {
        src: {},
        alt: { default: null },
        title: { default: null },
        /** 显示宽度（px，null = 原始尺寸，由 CSS 限制最大宽度） */
        width: { default: null },
        /** 显示高度（px） */
        height: { default: null },
      },
      parseDOM: [
        {
          tag: 'img[src]',
          getAttrs: (dom) => {
            const el = dom as HTMLImageElement
            return {
              src: el.getAttribute('src'),
              alt: el.getAttribute('alt'),
              title: el.getAttribute('title'),
              width: el.style.width ? parseFloat(el.style.width) : null,
              height: el.style.height ? parseFloat(el.style.height) : null,
            }
          },
        },
      ],
      toDOM: (node) => {
        const { src, alt, title, width, height } = node.attrs
        const style =
          width != null && height != null
            ? `width:${Number(width)}px;height:${Number(height)}px`
            : width != null
              ? `width:${Number(width)}px`
              : ''
        return [
          'img',
          {
            src: String(src),
            ...(alt ? { alt: String(alt) } : {}),
            ...(title ? { title: String(title) } : {}),
            ...(style ? { style } : {}),
          },
        ]
      },
    },

    text: { group: 'inline' },

    hardBreak: {
      group: 'inline',
      inline: true,
      selectable: false,
      parseDOM: [{ tag: 'br' }],
      toDOM: () => ['br'],
    },
  },
  marks: {
    bold: {
      parseDOM: [
        { tag: 'strong' },
        { tag: 'b' },
        { style: 'font-weight', getAttrs: (v) => (Number(v) >= 600 || /^bold$/i.test(String(v)) ? {} : null) },
      ],
      toDOM: () => ['strong', 0],
    },
    italic: {
      parseDOM: [{ tag: 'em' }, { tag: 'i' }, { style: 'font-style=italic' }],
      toDOM: () => ['em', 0],
    },
    underline: {
      parseDOM: [
        { tag: 'u' },
        { style: 'text-decoration', getAttrs: (v) => (String(v).includes('underline') ? {} : null) },
      ],
      toDOM: () => ['u', 0],
    },
    strike: {
      parseDOM: [{ tag: 's' }, { tag: 'del' }, { tag: 'strike' }],
      toDOM: () => ['s', 0],
    },
    link: {
      attrs: { href: {} },
      inclusive: false,
      parseDOM: [
        {
          tag: 'a[href]',
          // 粘贴入口的协议白名单(R8 P1-2):非法协议的链接不生成 mark,
          // 文本按纯文本落入文档,而不是带着 javascript: href 进模型。
          getAttrs: (dom) => {
            const href = safeLinkHref((dom as HTMLAnchorElement).getAttribute('href'))
            return href ? { href } : null
          },
        },
      ],
      toDOM: (node) => {
        // 渲染侧最后一道防线:模型里的 href 一律过白名单。
        // 理论上所有入口(导入/粘贴/协作)都已净化,这里兜底防历史脏数据
        // 与未来新增入口;不通过时降级为 span(文本保留,不可点击)。
        const href = safeLinkHref(node.attrs.href)
        if (!href) return ['span', 0]
        return [
          'a',
          { href, target: '_blank', rel: 'noopener noreferrer' },
          0,
        ]
      },
    },
    color: {
      attrs: { color: {} },
      parseDOM: [{ style: 'color', getAttrs: (v) => ({ color: String(v) }) }],
      // 文档数据可能来自协作远端 / 导入文件：样式值过白名单后再拼进 DOM，
      // 非法值不挂样式（拒绝 `red;background-image:url(//evil)`，见 lib/css-safe.ts）
      toDOM: (node) => {
        const color = safeCssColor(node.attrs.color)
        return color ? ['span', { style: `color:${color}` }, 0] : ['span', 0]
      },
    },
    fontSize: {
      attrs: { pt: {} },
      parseDOM: [{ style: 'font-size', getAttrs: (v) => ({ pt: String(v) }) }],
      toDOM: (node) => {
        const size = safeCssFontSize(node.attrs.pt)
        return size ? ['span', { style: `font-size:${size}` }, 0] : ['span', 0]
      },
    },
  },
})
