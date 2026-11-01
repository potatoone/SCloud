/**
 * spt 样式动作子系统：选中块文本样式（粗 / 斜 / 对齐 / 字号 / 颜色）、
 * 形状填充、页面背景，以及悬停预览的快照 / 还原。
 *
 * 预览快照按**块对象**记录并原地还原（Object.assign）——替换对象会让它脱离
 * 选区集合，预览一次就把选中状态弄丢。
 */
import type { SptBlock, SptTextAlign, SptTextBlock } from '@/lib/office/slide-model'
import type { SlideEditorCtx } from './slide-editor-ctx'

export function installSlideStyle(ctx: SlideEditorCtx): void {
  /** 选中块的悬停预览快照 */
  let blockSnapshot: { block: SptBlock; json: string }[] | null = null
  /**
   * 页面背景的悬停预览快照。
   * 只存 bg 值，**不存整页 JSON**：预览还原时整体替换页面对象会让按对象引用
   * 记录的选区（slide-editor 的 selection: Set<SptBlock>）全部悬空 ——
   * 表现是"点删除没反应却记脏、缩放手柄消失、样式菜单静默失效"。
   */
  let slideBgSnapshot: string | null = null

  /** 主选中块为文本则优先它（样式菜单的"当前值"以它为准），否则取第一个选中的文本块 */
  const selectedTextBlock = (): SptTextBlock | null => {
    const list = ctx.selectedBlocks().filter((b): b is SptTextBlock => b.type === 'text')
    if (!list.length) return null
    if (ctx.primary?.type === 'text' && list.includes(ctx.primary)) return ctx.primary
    return list[0] ?? null
  }

  const toggleBlockStyle = (key: 'bold' | 'italic'): void => {
    const b = selectedTextBlock()
    if (!b) return
    const on = !b.lines[0]?.spans[0]?.[key]
    ctx.mutateBlock((blk) => {
      if (blk.type !== 'text') return
      for (const line of blk.lines) for (const span of line.spans) span[key] = on
    })
  }

  /**
   * 选中块变更的统一入口（多选 = 逐个应用）。
   * preview=true 用于菜单悬停预览：不进撤销栈、不算脏，关闭菜单时按快照还原。
   */
  const mutateBlock = (fn: (b: SptBlock) => void, preview = false): void => {
    const list = ctx.selectedBlocks()
    if (!list.length) return
    if (!preview) ctx.pushUndo()
    for (const b of list) fn(b)
    if (!preview) ctx.markModified()
    ctx.renderCurrent()
  }

  /** 选中块的样式快照（菜单当前值；取主选中文本块） */
  const blockStyle = (): { align: SptTextAlign; size: number; color: string | null } => {
    const first = selectedTextBlock()?.lines[0]
    return {
      align: (first?.align ?? 'left') as SptTextAlign,
      size: first?.spans[0]?.size ?? 18,
      color: first?.spans[0]?.color ?? null,
    }
  }

  const snapshotSelection = (): void => {
    blockSnapshot = ctx.selectedBlocks().map((b) => ({ block: b, json: JSON.stringify(b) }))
  }

  const revertBlock = (): void => {
    if (!blockSnapshot) return
    for (const { block, json } of blockSnapshot) Object.assign(block, JSON.parse(json) as SptBlock)
    ctx.renderCurrent()
  }

  /** 对齐：左 / 中 / 右 / 两端 / 分散（文本在块内的对齐） */
  const setBlockAlign = (align: SptTextAlign, preview = false): void => {
    mutateBlock((blk) => {
      if (blk.type !== 'text') return
      for (const line of blk.lines) line.align = align
    }, preview)
  }

  /** 字号（px） */
  const setBlockSize = (size: number, preview = false): void => {
    mutateBlock((blk) => {
      if (blk.type !== 'text') return
      for (const line of blk.lines) for (const span of line.spans) span.size = size
    }, preview)
  }

  /** 颜色：文本块 → 文字颜色；形状块 → 填充色；null = 恢复默认 */
  const setBlockColor = (color: string | null, preview = false): void => {
    mutateBlock((blk) => {
      if (blk.type === 'shape') {
        if (color) blk.fill = color
        else delete blk.fill
      } else if (blk.type === 'text') {
        for (const line of blk.lines) {
          for (const span of line.spans) {
            if (color) span.color = color
            else delete span.color
          }
        }
      }
    }, preview)
  }

  /** 形状描边颜色（null = 无线条；同时清掉线宽） */
  const setBlockLine = (color: string | null, preview = false): void => {
    mutateBlock((blk) => {
      if (blk.type !== 'shape') return
      if (color) blk.line = color
      else {
        delete blk.line
        delete blk.lineWidth
      }
    }, preview)
  }

  /** 形状描边宽度（px；无描边时补默认黑描边，避免"只改宽度看不到效果"） */
  const setBlockLineWidth = (width: number, preview = false): void => {
    mutateBlock((blk) => {
      if (blk.type !== 'shape') return
      blk.lineWidth = Math.max(0, Math.round(width))
      if (!blk.line) blk.line = '#000000'
    }, preview)
  }

  /** 形状圆角半径（px；仅 rect 生效，0 = 直角） */
  const setBlockRadius = (radius: number, preview = false): void => {
    mutateBlock((blk) => {
      if (blk.type !== 'shape' || blk.shape !== 'rect') return
      if (radius > 0) blk.radius = Math.round(radius)
      else delete blk.radius
    }, preview)
  }

  /** 形状不透明度（0-1；1 = 不透明，会清掉该字段） */
  const setBlockOpacity = (opacity: number, preview = false): void => {
    mutateBlock((blk) => {
      if (blk.type !== 'shape') return
      const v = Math.min(1, Math.max(0, opacity))
      if (v < 1) blk.opacity = v
      else delete blk.opacity
    }, preview)
  }

  /** 页面背景色（null = 默认白） */
  const setSlideBg = (color: string | null, preview = false): void => {
    const cur = ctx.doc.slides[ctx.slideIdx]
    if (!cur) return
    if (!preview) ctx.pushUndo()
    if (color) cur.bg = color
    else delete cur.bg
    if (!preview) ctx.markModified()
    ctx.renderCurrent()
  }

  const snapshotSlideBg = (): void => {
    slideBgSnapshot = ctx.doc.slides[ctx.slideIdx]?.bg ?? null
  }

  /** 原地还原 bg（保持页面对象与块对象引用不变） */
  const revertSlideBg = (): void => {
    const cur = ctx.doc.slides[ctx.slideIdx]
    if (!cur) return
    if (slideBgSnapshot) cur.bg = slideBgSnapshot
    else delete cur.bg
    ctx.renderCurrent()
  }

  ctx.selectedTextBlock = selectedTextBlock
  ctx.toggleBlockStyle = toggleBlockStyle
  ctx.mutateBlock = mutateBlock
  ctx.blockStyle = blockStyle
  ctx.snapshotSelection = snapshotSelection
  ctx.revertBlock = revertBlock
  ctx.setBlockAlign = setBlockAlign
  ctx.setBlockSize = setBlockSize
  ctx.setBlockColor = setBlockColor
  ctx.setBlockLine = setBlockLine
  ctx.setBlockLineWidth = setBlockLineWidth
  ctx.setBlockRadius = setBlockRadius
  ctx.setBlockOpacity = setBlockOpacity
  ctx.setSlideBg = setSlideBg
  ctx.snapshotSlideBg = snapshotSlideBg
  ctx.revertSlideBg = revertSlideBg
}
