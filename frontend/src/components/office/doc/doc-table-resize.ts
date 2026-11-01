/**
 * swd 表格列宽拖拽（ProseMirror 插件）。
 *
 * 交互：列边界 ±3px 显示 col-resize；拖动只改 <colgroup> 的 style 做预览，
 * 松手才发一次 setNodeMarkup —— 一次拖动 = 一步撤销，拖动期间不重建 DOM。
 * 只动相邻两列、两列之和不变；已有 colWidths 时按存量/渲染比例换算增量。
 */
import { Plugin } from 'prosemirror-state'
import type { EditorView } from 'prosemirror-view'
import { swdSchema } from '@/lib/office/schema'

const COL_RESIZE_HIT = 3
const COL_MIN_WIDTH = 24

/**
 * 表格列宽拖拽。
 *
 * 交互：鼠标移到列边界（单元格右边缘 ±3px）→ col-resize 光标；按住拖动时
 * **只改 `<colgroup>` 的 style 做预览**，松手才发一次事务写回 `colWidths` ——
 * 一次拖动 = 一步撤销，拖动期间也不会让 ProseMirror 重建 DOM（重建会把正在
 * 拖的那个节点换掉）。
 *
 * 几何：表格是 `table-layout: fixed; width: 100%`，量到的像素宽就是各列比例；
 * 节点已有 colWidths 时按「存量总宽 / 渲染总宽」换算拖动增量，避免把导入的
 * 绝对列宽（如 Word 的 6000px 总宽）压成纸张宽度。
 */
export function tableColResizePlugin(opts: { getZoom?: () => number } = {}): Plugin {
  return new Plugin({
    handleDOMEvents: {
      mousedown: (view: EditorView, event: Event) => {
        const ev = event as MouseEvent
        // 只读会话（协作 viewer）不可拖列宽：直接改 <colgroup> 的预览会被
        // 只读闸门丢弃，DOM 与 state 永久不一致（幽灵列宽）
        if (!view.editable) return false
        if (ev.button !== 0) return false
        // 缩放：CSS zoom 会放大渲染宽度与鼠标位移，写回 colWidths 前必须除回
        // 文档像素，否则 200% 缩放下写出的列宽翻倍
        const zoom = opts.getZoom?.() || 1
        const cell = (ev.target as HTMLElement).closest?.('th, td')
        const table = cell?.closest?.('table') as HTMLTableElement | null
        if (!cell || !table) return false
        // 用一行没有合并单元格的当几何基准：合并行会让"第 i 个格子 = 第 i 列"错位
        const geomRow = Array.from(table.querySelectorAll('tr')).find((r) =>
          Array.from(r.children).every((c) => (c as HTMLTableCellElement).colSpan === 1),
        )
        if (!geomRow) return false
        const cells = Array.from(geomRow.children) as HTMLElement[]
        if (cells.length < 2) return false
        const rects = cells.map((c) => c.getBoundingClientRect())
        let col = -1
        for (let i = 0; i < rects.length - 1; i++) {
          if (Math.abs(ev.clientX - rects[i]!.right) <= COL_RESIZE_HIT) {
            col = i
            break
          }
        }
        // 最后一列的右边缘不参与：拖它等于改整表宽度（导出时 tblW 已固定）
        if (col < 0) return false
        const $pos = view.state.doc.resolve(view.posAtDOM(table, 0))
        let depth = $pos.depth
        while (depth > 0 && $pos.node(depth).type !== swdSchema.nodes.table) depth--
        if (depth <= 0) return false
        const tablePos = $pos.before(depth)
        const node = view.state.doc.nodeAt(tablePos)
        if (!node) return false
        ev.preventDefault()

        const rendered = rects.map((r) => r.width / zoom)
        const stored = Array.isArray(node.attrs.colWidths)
          ? (node.attrs.colWidths as number[])
          : null
        const useStored = !!stored && stored.length === rendered.length
        const orig = useStored ? [...stored] : [...rendered]
        const totalRendered = rendered.reduce((a, b) => a + b, 0) || 1
        const totalStored = orig.reduce((a, b) => a + b, 0) || 1
        const ratio = totalStored / totalRendered

        let cols = Array.from(table.querySelectorAll('colgroup > col')) as HTMLElement[]
        if (!cols.length) {
          // 没有 colgroup（未设过列宽）→ 先物化一份当前渲染宽度，拖动才有可改的对象
          const cg = document.createElement('colgroup')
          for (let i = 0; i < rendered.length; i++) {
            const c = document.createElement('col')
            c.style.width = `${Math.round(orig[i]!)}px`
            cg.appendChild(c)
          }
          table.insertBefore(cg, table.firstChild)
          cols = Array.from(cg.children) as HTMLElement[]
        }

        const startX = ev.clientX
        const moved = [...orig]
        const pairTotal = orig[col]! + orig[col + 1]!
        const onMove = (mv: MouseEvent): void => {
          const delta = ((mv.clientX - startX) / zoom) * ratio
          // 只动相邻两列、两列之和不变（Word / Excel 拖列的行为）
          const left = Math.max(
            COL_MIN_WIDTH,
            Math.min(pairTotal - COL_MIN_WIDTH, orig[col]! + delta),
          )
          moved[col] = Math.round(left)
          moved[col + 1] = Math.round(pairTotal - left)
          for (let i = 0; i < cols.length && i < moved.length; i++) {
            cols[i]!.style.width = `${moved[i]!}px`
          }
        }
        const onUp = (): void => {
          window.removeEventListener('mousemove', onMove)
          window.removeEventListener('mouseup', onUp)
          const cur = view.state.doc.nodeAt(tablePos)
          if (!cur) return
          const before = Array.isArray(cur.attrs.colWidths) ? (cur.attrs.colWidths as number[]) : null
          // 没实际变化就不发事务（纯点击边界不该产生撤销步）
          if (before && before.join(',') === moved.join(',')) return
          view.dispatch(
            view.state.tr
              .setNodeMarkup(tablePos, undefined, { ...cur.attrs, colWidths: moved })
              .scrollIntoView(),
          )
        }
        window.addEventListener('mousemove', onMove)
        window.addEventListener('mouseup', onUp)
        return true
      },
      mousemove: (view: EditorView, event: Event) => {
        // 悬停列边界 → col-resize 光标（只改行内 cursor，不动文档）
        if (!view.editable) {
          view.dom.style.cursor = ''
          return false
        }
        const ev = event as MouseEvent
        const cell = (ev.target as HTMLElement).closest?.('th, td')
        if (!cell?.closest('table')) {
          view.dom.style.cursor = ''
          return false
        }
        const cells = cell.parentElement
          ? (Array.from(cell.parentElement.children) as HTMLElement[])
          : []
        const near = cells.some(
          (c, i) =>
            i < cells.length - 1 &&
            Math.abs(ev.clientX - c.getBoundingClientRect().right) <= COL_RESIZE_HIT,
        )
        view.dom.style.cursor = near ? 'col-resize' : ''
        return false
      },
    },
  })
}

