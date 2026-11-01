/**
 * swd 块属性 / mark 读写助手（工具栏菜单、右键菜单、状态栏共用）。
 *
 * 全部为 view-only 纯函数：批量读写选区覆盖的块属性 / mark / 单元格样式，
 * `history = false` 用于悬停预览（不进撤销栈）；「选区内不一致 → null / -1 / 首个」
 * 是菜单当前值指示的统一口径。
 */
import type { MarkType, Node as PMNode } from 'prosemirror-model'
import { TextSelection } from 'prosemirror-state'
import type { EditorView } from 'prosemirror-view'
import { swdSchema } from '@/lib/office/schema'

/** 段落 / 标题：对齐与块级切换都作用于这两类节点 */
export const isTextBlock = (n: PMNode): boolean =>
  n.type === swdSchema.nodes.paragraph || n.type === swdSchema.nodes.heading

/** 选区覆盖的块（attrs 为拷贝：菜单当前值 / 预览 / 还原共用同一份快照） */
export function blockTargets(view: EditorView): { pos: number; attrs: Record<string, unknown> }[] {
  const out: { pos: number; attrs: Record<string, unknown> }[] = []
  const { from, to } = view.state.selection
  view.state.doc.nodesBetween(from, to, (node, pos) => {
    if (isTextBlock(node)) out.push({ pos, attrs: { ...node.attrs } })
  })
  return out
}

/** 批量写回块属性；history=false 用于悬停预览（不进撤销栈） */
export function setBlockAttrs(
  view: EditorView,
  targets: { pos: number; attrs: Record<string, unknown> }[],
  history: boolean,
): void {
  const tr = view.state.tr
  for (const tgt of targets) {
    const node = view.state.doc.nodeAt(tgt.pos)
    if (!node) continue
    // 属性没变就不发事务：否则协作模式下光是悬停（还原）也会进撤销栈
    if (JSON.stringify(node.attrs) === JSON.stringify(tgt.attrs)) continue
    tr.setNodeMarkup(tgt.pos, undefined, tgt.attrs)
  }
  if (!tr.steps.length) return
  if (!history) tr.setMeta('addToHistory', false)
  view.dispatch(tr.scrollIntoView())
}

/** 选区内块属性的当前值（不一致 → null；菜单当前值指示用） */
export function blockAttrValue(view: EditorView, key: string): unknown {
  const targets = blockTargets(view)
  if (targets.length === 0) return null
  const first = targets[0]!.attrs[key] ?? null
  return targets.every((t) => (t.attrs[key] ?? null) === first) ? first : null
}

/**
 * 段落级格式：给选区覆盖的块写一个属性（行距 / 缩进 / 段前后距）。
 * value 为 null 表示清除（回到主题默认）。
 */
export function setParaAttr(view: EditorView, key: string, value: number | null): void {
  const targets = blockTargets(view).map((t) => ({ pos: t.pos, attrs: { ...t.attrs, [key]: value } }))
  setBlockAttrs(view, targets, true)
  view.focus()
}

/** 缩进步进（px）：与 WPS「增加缩进量」同量级（约 2 字符） */
export const INDENT_STEP = 32

/** 增加 / 减少缩进（按 32px 步进，最低 0） */
export function bumpIndent(view: EditorView, delta: number): void {
  const targets = blockTargets(view).map((t) => {
    const cur = typeof t.attrs.indent === 'number' ? (t.attrs.indent as number) : 0
    return { pos: t.pos, attrs: { ...t.attrs, indent: Math.max(0, cur + delta * INDENT_STEP) } }
  })
  setBlockAttrs(view, targets, true)
  view.focus()
}

/** 插入分页符（块级原子节点；落在**顶层块之后**，不塞进列表项 / 表格单元格） */
export function insertPageBreak(view: EditorView): void {
  const { $from } = view.state.selection
  // 找到「父节点是文档」的顶层块深度：列表里的段落上溯到 bulletList / orderedList，
  // 表格里上溯到 table —— 分页符是文档级块，插在它们之后才不会被 exitList / 表格丢弃
  let depth = $from.depth
  while (depth > 1 && $from.node(depth - 1).type !== swdSchema.nodes.doc) depth--
  const tr = view.state.tr
  const pos = $from.after(depth)
  tr.insert(pos, swdSchema.nodes.pageBreak.create())
  // 光标移到分页符之后
  tr.setSelection(TextSelection.near(tr.doc.resolve(pos + 1)))
  view.dispatch(tr.scrollIntoView())
  view.focus()
}

/** 选区覆盖的文本块内是否有图片（图片菜单可用性判断） */
export function selectedImages(view: EditorView): { pos: number; attrs: Record<string, unknown> }[] {
  const out: { pos: number; attrs: Record<string, unknown> }[] = []
  const { from, to } = view.state.selection
  view.state.doc.nodesBetween(from, to, (node, pos) => {
    if (node.type === swdSchema.nodes.image) out.push({ pos, attrs: { ...node.attrs } })
    return true
  })
  return out
}

/** 设置选中图片尺寸（null / null = 原始尺寸，由 CSS 限宽） */
export function setImageSize(view: EditorView, width: number | null, height: number | null): void {
  const images = selectedImages(view)
  if (images.length === 0) return
  const tr = view.state.tr
  for (const img of images) {
    tr.setNodeMarkup(img.pos, undefined, { ...img.attrs, width, height })
  }
  if (!tr.steps.length) return
  view.dispatch(tr.scrollIntoView())
  view.focus()
}

/** 选区覆盖的单元格（表格内；不再深入单元格内部） */
export function selectedCells(view: EditorView): { pos: number; attrs: Record<string, unknown> }[] {
  const out: { pos: number; attrs: Record<string, unknown> }[] = []
  const { from, to } = view.state.selection
  view.state.doc.nodesBetween(from, to, (node, pos) => {
    if (node.type === swdSchema.nodes.tableCell || node.type === swdSchema.nodes.tableHeader) {
      out.push({ pos, attrs: { ...node.attrs } })
      return false
    }
    return true
  })
  return out
}

/** 单元格属性批量写入（底色 / 垂直对齐共用；history=false 用于悬停预览） */
export function setCellAttrs(
  view: EditorView,
  cells: { pos: number; attrs: Record<string, unknown> }[],
  history: boolean,
): void {
  const tr = view.state.tr
  for (const cell of cells) {
    const node = view.state.doc.nodeAt(cell.pos)
    if (!node) continue
    if (JSON.stringify(node.attrs) === JSON.stringify(cell.attrs)) continue
    tr.setNodeMarkup(cell.pos, undefined, cell.attrs)
  }
  if (!tr.steps.length) return
  if (!history) tr.setMeta('addToHistory', false)
  view.dispatch(tr.scrollIntoView())
}

/** 当前单元格样式（选区内不一致 → 取首个） */
export function currentCellStyle(
  view: EditorView,
): { bg: string | null; valign: 'top' | 'middle' | 'bottom' | null } {
  const first = selectedCells(view)[0]?.attrs
  return {
    bg: typeof first?.bg === 'string' && first.bg ? first.bg : null,
    valign:
      first?.valign === 'top' || first?.valign === 'middle' || first?.valign === 'bottom'
        ? first.valign
        : null,
  }
}

/** 当前对齐（选区内不一致 → null） */
export function currentAlign(view: EditorView): string | null {
  const list = blockTargets(view)
  if (!list.length) return null
  const first = (list[0]!.attrs.align as string | undefined) ?? null
  return list.every((b) => ((b.attrs.align as string | undefined) ?? null) === first) ? first : null
}

/** 当前块级：标题 1-6、正文 0、混合 -1 */
export function currentLevel(view: EditorView): number {
  const list = blockTargets(view)
  if (!list.length) return -1
  const first = Number(list[0]!.attrs.level ?? 0)
  return list.every((b) => Number(b.attrs.level ?? 0) === first) ? first : -1
}

/**
 * 设置 / 清除 mark（set 语义：先移除同类再添加，切颜色不会退化成取消）。
 * history=false 用于悬停预览。
 */
export function setMark(
  view: EditorView,
  type: MarkType,
  attrs: Record<string, unknown> | null,
  history: boolean,
): void {
  const sel = view.state.selection
  const tr = view.state.tr
  for (const { $from, $to } of sel.ranges) {
    tr.removeMark($from.pos, $to.pos, type)
    if (attrs) tr.addMark($from.pos, $to.pos, type.create(attrs))
  }
  // 光标态（无选区）靠 storedMarks 让后续输入带上该格式
  if (sel.empty) {
    tr.removeStoredMark(type)
    if (attrs) tr.addStoredMark(type.create(attrs))
  }
  if (!history) tr.setMeta('addToHistory', false)
  if (tr.steps.length || sel.empty) view.dispatch(tr.scrollIntoView())
}

/** 选区首个同类 mark 的 attrs（预览还原用）；无 → null */
export function markAttrs(view: EditorView, type: MarkType): Record<string, unknown> | null {
  const state = view.state
  const marks = state.storedMarks ?? state.selection.$from.marks()
  const m = marks.find((mk) => mk.type === type)
  return m ? { ...m.attrs } : null
}

export function markOn(view: EditorView, type: MarkType): boolean {
  const state = view.state
  const marks = state.storedMarks ?? state.selection.$from.marks()
  return marks.some((m) => m.type === type)
}

/** 选区是否位于指定列表中 */
export function inList(view: EditorView, name: 'bulletList' | 'orderedList'): boolean {
  const { $from } = view.state.selection
  for (let d = $from.depth; d > 0; d--) {
    if ($from.node(d).type === swdSchema.nodes[name]) return true
  }
  return false
}

/**
 * 退出列表：只把**当前所在的 listItem** 提为父级块（列表前后拆分、其余项保留）。
 *
 * 旧实现把整张列表的所有段落拍平后替换整列表 —— 退出第 3 项会把前两项也抹掉、
 * 嵌套层级全部丢失。这里按 Word 语义：只提升当前项；项内若带子列表则整体跟随。
 */
export function exitList(view: EditorView): void {
  const { $from } = view.state.selection
  // 找到当前所在的 listItem（其父节点即列表）
  let itemDepth = -1
  for (let d = $from.depth; d > 0; d--) {
    if ($from.node(d).type === swdSchema.nodes.listItem) {
      itemDepth = d
      break
    }
  }
  if (itemDepth < 0) return
  const listDepth = itemDepth - 1
  const list = $from.node(listDepth)
  const item = $from.node(itemDepth)
  // index(depth) 返回的是「游标所在的子项在 node(depth) 内的下标」，
  // 所以 listItem 在列表里的下标要用 index(listDepth)，而非 index(itemDepth)
  const itemIndex = $from.index(listDepth)
  const listPos = $from.before(listDepth)

  /** 用原列表的类型/attrs 切出 [from, to) 号子项，startOffset 用于有序列表重新编号 */
  const makeList = (from: number, to: number, startOffset: number): PMNode | null => {
    if (to <= from) return null
    const children: PMNode[] = []
    for (let i = from; i < to; i++) children.push(list.child(i))
    const attrs: Record<string, unknown> = { ...list.attrs }
    if (typeof list.attrs.start === 'number') attrs.start = (list.attrs.start as number) + startOffset
    return list.type.create(attrs, children)
  }
  const before = makeList(0, itemIndex, 0)
  const after = makeList(itemIndex + 1, list.childCount, itemIndex + 1)

  const nodes: PMNode[] = []
  if (before) nodes.push(before)
  item.forEach((child) => nodes.push(child)) // paragraph + 可能的嵌套列表整块上提
  if (after) nodes.push(after)

  view.dispatch(view.state.tr.replaceWith(listPos, listPos + list.nodeSize, nodes).scrollIntoView())
  view.focus()
}

/**
 * 切换段落样式（正文 / 标题 1-6）。
 * 不用 setBlockType：它按 `type.create(attrs)` 重建节点，会把 align 之类的
 * 既有属性丢掉（居中段落转成标题后悄悄变回左对齐）。
 * 这里直接改节点类型并保留其余属性。
 *
 * lv 的合法域只有 0（正文）与 1..6（标题）。**任何越界值都必须归到正文**：
 * 旧实现只判 `lv === 0`，`else` 分支一律当标题级别用，于是 -1 这类哨兵值被
 * 原样写进 attrs.level；schema 的 `toDOM` 做字符串拼接 `'h' + level`，得到
 * `h-1` / `h0` 这种不存在的标签（HTMLElement、display:inline），标题样式全部
 * 失效、块级语义也没了 —— 用户看到的就是"标题里的字没了 / 排版坏了"，
 * 而且值会被保存回容器，重开依旧。
 */
export function applyLevel(view: EditorView, lv: number): void {
  const level = Number.isFinite(lv) && lv >= 1 && lv <= 6 ? Math.floor(lv) : 0
  const tr = view.state.tr
  for (const tgt of blockTargets(view)) {
    const type = level === 0 ? swdSchema.nodes.paragraph : swdSchema.nodes.heading
    // 转正文时只去掉 level，其余版式属性（缩进/行距/段前后距）全部保留 ——
    // 此前只留 align，标题（带缩进/行距）降为正文即丢格式
    const attrs =
      level === 0
        ? Object.fromEntries(Object.entries(tgt.attrs).filter(([k]) => k !== 'level'))
        : { ...tgt.attrs, align: tgt.attrs.align ?? null, level }
    tr.setNodeMarkup(tgt.pos, type, attrs)
  }
  if (tr.steps.length) view.dispatch(tr.scrollIntoView())
  view.focus()
}

/** 选区已有的链接地址（链接弹窗回填） */
export function currentHref(view: EditorView): string {
  const state = view.state
  const marks = state.storedMarks ?? state.selection.$from.marks()
  const mark = marks.find((m) => m.type === swdSchema.marks.link)
  return mark ? String(mark.attrs.href ?? '') : ''
}
