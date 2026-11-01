/**
 * spt 指针交互子系统：整体包围盒、空白框选、拖拽移动、单块 / 整组缩放。
 *
 * 拖拽 / 缩放期间只改块坐标并同步 DOM 与包围框（全量重渲染只发生在松手后）；
 * 位移入撤销栈是**惰性**的——真正产生位移才 pushUndo，单击选中 / 按住不动
 * 不应污染撤销栈。
 */
import { SPT_CANVAS_H, SPT_CANVAS_W, type SptBlock } from '@/lib/office/slide-model'
import type { SlideEditorCtx } from './slide-editor-ctx'

export function installSlidePointer(ctx: SlideEditorCtx): void {
  const { stage } = ctx

  /** 选中块的整体包围盒（对象对齐 / 分布 / 整组缩放共用的基准） */
  const groupBounds = (): { x: number; y: number; w: number; h: number } | null => {
    const list = ctx.selectedBlocks()
    if (!list.length) return null
    let x1 = Infinity
    let y1 = Infinity
    let x2 = -Infinity
    let y2 = -Infinity
    for (const b of list) {
      x1 = Math.min(x1, b.x)
      y1 = Math.min(y1, b.y)
      x2 = Math.max(x2, b.x + b.w)
      y2 = Math.max(y2, b.y + b.h)
    }
    return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 }
  }

  /** 拖动 / 缩放期间同步整体包围框与它的手柄（全量重渲染只发生在松手后） */
  const syncGroupOverlay = (): void => {
    const box = groupBounds()
    if (!box) return
    const outline = stage.querySelector<HTMLElement>('.scloud-spt-groupbox')
    if (outline) {
      outline.style.left = `${box.x}px`
      outline.style.top = `${box.y}px`
      outline.style.width = `${box.w}px`
      outline.style.height = `${box.h}px`
    }
    const handle = stage.querySelector<HTMLElement>('.scloud-spt-group-handle')
    if (handle) {
      handle.style.left = `${box.x + box.w - 6}px`
      handle.style.top = `${box.y + box.h - 6}px`
    }
  }

  // 点击画布空白 → 提交进行中的文本编辑并开始框选。
  // 注意：必须只在挂载时绑定一次——若写在 renderSlide 内，每次渲染都会叠加
  // 一个监听器（点一次空白会触发 N 次 renderCurrent，指数级放大）
  stage.addEventListener('mousedown', (e) => {
    if ((e.target as HTMLElement) !== stage) return
    ctx.closeTextEditor()
    // Ctrl / Shift 拖动 = 在已有选区上叠加
    if (!(e.shiftKey || e.ctrlKey || e.metaKey)) ctx.clearSelection()
    // 拖出矩形 → 选中相交的块；原地松开 → 就是"点空白清空选区"
    beginMarquee(e)
  })

  /** 空白处框选（是否叠加由调用方先决定：它会预先清空选区） */
  const beginMarquee = (e: MouseEvent): void => {
    const rect = stage.getBoundingClientRect()
    const x0 = (e.clientX - rect.left) / ctx.scale
    const y0 = (e.clientY - rect.top) / ctx.scale
    const box = document.createElement('div')
    box.className = 'scloud-spt-marquee'
    let moved = false
    const at = (ev: MouseEvent): [number, number] => [
      (ev.clientX - rect.left) / ctx.scale,
      (ev.clientY - rect.top) / ctx.scale,
    ]
    const onMove = (ev: MouseEvent): void => {
      const [x, y] = at(ev)
      // 3px 死区：手抖不该被当成框选
      if (!moved && Math.abs(x - x0) < 3 && Math.abs(y - y0) < 3) return
      if (!moved) {
        moved = true
        stage.appendChild(box)
      }
      box.style.cssText = `left:${Math.min(x0, x)}px;top:${Math.min(y0, y)}px;width:${Math.abs(x - x0)}px;height:${Math.abs(y - y0)}px`
    }
    const onUp = (ev: MouseEvent): void => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      box.remove()
      if (moved) {
        const [x, y] = at(ev)
        const r1 = Math.min(x0, x)
        const r2 = Math.max(x0, x)
        const b1 = Math.min(y0, y)
        const b2 = Math.max(y0, y)
        for (const b of ctx.slideBlocks()) {
          if (b.x < r2 && b.x + b.w > r1 && b.y < b2 && b.y + b.h > b1) {
            ctx.selection.add(b)
            ctx.primary = b
          }
        }
      }
      ctx.syncFmt()
      ctx.renderCurrent()
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }

  /**
   * 拖拽移动（多选时整组一起移动）。
   * 位移按"所有选中块都不出画布"的交集夹取；整组用同一个整数位移，
   * 免得各块四舍五入不一致、把相对位置拖歪。
   */
  const beginDrag = (e: MouseEvent, block: SptBlock): void => {
    const group = ctx.selectedBlocks()
    const list = ctx.selection.has(block) && group.length > 1 ? group : [block]
    const origins = list.map((b) => ({ b, x: b.x, y: b.y }))
    const els = new Map<SptBlock, HTMLElement | null>(list.map((b) => [b, ctx.blockEl(b)]))
    const startX = e.clientX
    const startY = e.clientY
    let minDx = -Infinity
    let maxDx = Infinity
    let minDy = -Infinity
    let maxDy = Infinity
    for (const o of origins) {
      minDx = Math.max(minDx, -o.x)
      maxDx = Math.min(maxDx, SPT_CANVAS_W - o.b.w - o.x)
      minDy = Math.max(minDy, -o.y)
      maxDy = Math.min(maxDy, SPT_CANVAS_H - o.b.h - o.y)
    }
    // 惰性快照：只有真正产生位移才 pushUndo（单击选中不应污染撤销栈、
    // 也不应清空 redoStack 或把文档标记为未保存）
    let changed = false
    const onMove = (ev: MouseEvent): void => {
      const dx = Math.round(Math.max(minDx, Math.min(maxDx, (ev.clientX - startX) / ctx.scale)))
      const dy = Math.round(Math.max(minDy, Math.min(maxDy, (ev.clientY - startY) / ctx.scale)))
      if (!changed && dx === 0 && dy === 0) return
      if (!changed) {
        changed = true
        ctx.pushUndo()
      }
      for (const o of origins) {
        o.b.x = o.x + dx
        o.b.y = o.y + dy
        const el = els.get(o.b)
        if (!el) continue
        el.style.left = `${o.b.x}px`
        el.style.top = `${o.b.y}px`
      }
      syncGroupOverlay()
    }
    const onUp = (): void => {
      // 只有真正拖动过才重渲染。原地单击必须保持 DOM 不动 —— 双击的两段点击
      // 之间若整页重建，第二次点击落在重建后的新元素上，dblclick 永远不会派发，
      // 文本块的「双击编辑」随之失效。
      if (changed) {
        ctx.markModified()
        ctx.renderCurrent() // 刷新选中框与缩放手柄
      }
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }

  /** 右下角手柄缩放（单块） */
  const beginResize = (e: MouseEvent, block: SptBlock): void => {
    // 注意：这里不能 eager pushUndo——与 onMove 的惰性入栈重复，会让「缩小→
    // 撤销」第一次只回退到一个内容相同的快照（看起来撤销失灵），而且单纯
    // 按一下手柄就会清空 redoStack 并把文档标脏
    const startX = e.clientX
    const startY = e.clientY
    const ow = block.w
    const oh = block.h
    const el = ctx.blockEl(block)
    let changed = false
    const onMove = (ev: MouseEvent): void => {
      const nw = Math.max(24, Math.round(ow + (ev.clientX - startX) / ctx.scale))
      const nh = Math.max(18, Math.round(oh + (ev.clientY - startY) / ctx.scale))
      if (nw === block.w && nh === block.h) return
      if (!changed) {
        changed = true
        ctx.pushUndo()
      }
      block.w = nw
      block.h = nh
      if (el) {
        el.style.width = `${block.w}px`
        el.style.height = `${block.h}px`
      }
    }
    const onUp = (): void => {
      // 同 beginDrag：未产生变化不重渲染（保住双击 / 后续交互的 DOM 连续性）
      if (changed) {
        ctx.markModified()
        ctx.renderCurrent()
      }
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }

  /**
   * 整组等比缩放：以包围盒左上角为锚点，组内每块按同一比例缩放并保持相对位置。
   * 与单选缩放一致：位移为 0 时不入撤销栈。
   */
  const beginGroupResize = (e: MouseEvent, box: { x: number; y: number; w: number; h: number }): void => {
    const origins = ctx.selectedBlocks().map((b) => ({ b, x: b.x, y: b.y, w: b.w, h: b.h }))
    if (!origins.length) return
    // 元素引用一次性取好：blockEl 是 DOM 查询，放进 mousemove 里会每帧查 N 次
    const els = new Map<SptBlock, HTMLElement | null>(origins.map((o) => [o.b, ctx.blockEl(o.b)]))
    const startX = e.clientX
    const startY = e.clientY
    let changed = false
    const onMove = (ev: MouseEvent): void => {
      const dx = Math.round((ev.clientX - startX) / ctx.scale)
      const dy = Math.round((ev.clientY - startY) / ctx.scale)
      if (!changed && dx === 0 && dy === 0) return
      if (!changed) {
        changed = true
        ctx.pushUndo()
      }
      // 下限 0.2：缩到只剩一个点时不能再缩，否则手柄会跳回去
      const kx = Math.max(0.2, (box.w + dx) / box.w)
      const ky = Math.max(0.2, (box.h + dy) / box.h)
      for (const o of origins) {
        o.b.w = Math.max(24, Math.round(o.w * kx))
        o.b.h = Math.max(18, Math.round(o.h * ky))
        o.b.x = Math.round(box.x + (o.x - box.x) * kx)
        o.b.y = Math.round(box.y + (o.y - box.y) * ky)
        const el = els.get(o.b)
        if (!el) continue
        el.style.left = `${o.b.x}px`
        el.style.top = `${o.b.y}px`
        el.style.width = `${o.b.w}px`
        el.style.height = `${o.b.h}px`
      }
      syncGroupOverlay()
    }
    const onUp = (): void => {
      // 同 beginDrag：未产生变化不重渲染（保住双击 / 后续交互的 DOM 连续性）
      if (changed) {
        ctx.markModified()
        ctx.renderCurrent()
      }
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }

  ctx.groupBounds = groupBounds
  ctx.syncGroupOverlay = syncGroupOverlay
  ctx.beginMarquee = beginMarquee
  ctx.beginDrag = beginDrag
  ctx.beginResize = beginResize
  ctx.beginGroupResize = beginGroupResize
}
