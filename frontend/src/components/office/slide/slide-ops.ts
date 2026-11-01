/**
 * spt 结构操作子系统：块增删 / 层级 / 对齐分布 / 再制 / 微调，页面增删复制。
 * 全部走统一入口：pushUndo → 改模型 → markModified → renderCurrent。
 */
import { SPT_CANVAS_H, SPT_CANVAS_W, type SptBlock, type SptSlide } from '@/lib/office/slide-model'
import type { SlideEditorCtx } from './slide-editor-ctx'

/** 移动元素后当前索引的映射（cur 原下标，from → to 为移动；表格/演示共用口径） */
export function mapIndexAfterMove(cur: number, from: number, to: number): number {
  if (cur === from) return to
  if (from < cur && cur <= to) return cur - 1
  if (to <= cur && cur < from) return cur + 1
  return cur
}

/**
 * 块剪贴板（模块级：跨窗口 / 跨文档可用，与 WPS 观感一致）。
 * 只存深拷贝出来的块，不持有文档对象引用。
 */
const blockClipboard: SptBlock[] = []
/** 复制时随块带出的图片资产（跨文档粘贴时补齐目标文档缺失的资产） */
const clipboardAssets = new Map<string, Blob>()

export function installSlideOps(ctx: SlideEditorCtx): { dispose(): void } {
  /** 插入块（居中偏上放置，避免完全重叠） */
  const insertBlock = (block: SptBlock): void => {
    ctx.pushUndo()
    const slide = ctx.doc.slides[ctx.slideIdx]!
    slide.blocks.push(block)
    ctx.selectOnly(block)
    ctx.markModified()
    ctx.renderCurrent()
    if (block.type === 'text') ctx.editTextBlock(block)
  }

  const addTextBlock = (): void => {
    const w = 720
    insertBlock({
      type: 'text',
      x: Math.round((SPT_CANVAS_W - w) / 2),
      y: 180,
      w,
      h: 110,
      lines: [{ spans: [{ text: '', size: 24 }] }],
    })
  }

  const addShapeBlock = (shape: 'rect' | 'ellipse'): void => {
    const w = 260
    const h = 160
    insertBlock({
      type: 'shape',
      x: Math.round((SPT_CANVAS_W - w) / 2),
      y: 180,
      w,
      h,
      shape,
      fill: shape === 'ellipse' ? '#7D5260' : '#65558F',
    })
  }

  /** 插入图片：读文件 → 资产 → 按画布内自然比例放置 */
  const addImageBlock = (): void => {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = 'image/*'
    input.style.display = 'none'
    // 系统对话框"取消"不触发 change → 监听 cancel 清理
    input.addEventListener('cancel', () => input.remove())
    input.addEventListener('change', () => {
      const file = input.files?.[0]
      input.remove()
      if (!file || !file.type.startsWith('image/')) return
      void (async () => {
        const ext = (file.name.split('.').pop() || 'png').toLowerCase()
        const name = `image-${Date.now()}-${Math.floor(Math.random() * 1e4)}.${ext}`
        ctx.assets.set(name, new Blob([file], { type: file.type }))
        const url = URL.createObjectURL(file)
        const natural = await new Promise<{ w: number; h: number }>((resolve) => {
          const img = new Image()
          img.onload = () => resolve({ w: img.naturalWidth || 480, h: img.naturalHeight || 320 })
          img.onerror = () => resolve({ w: 480, h: 320 })
          img.src = url
        })
        setTimeout(() => URL.revokeObjectURL(url), 5000)
        // 适配画布（最大 60% 宽高）
        const maxW = SPT_CANVAS_W * 0.6
        const maxH = SPT_CANVAS_H * 0.6
        const ratio = Math.min(maxW / natural.w, maxH / natural.h, 1)
        const w = Math.round(natural.w * ratio)
        const h = Math.round(natural.h * ratio)
        insertBlock({
          type: 'image',
          src: `assets/${name}`,
          x: Math.round((SPT_CANVAS_W - w) / 2),
          y: Math.round((SPT_CANVAS_H - h) / 2),
          w,
          h,
        })
      })()
    })
    document.body.appendChild(input)
    input.click()
  }

  /** 删除选中块（多选一次删掉全部） */
  const deleteSelected = (): void => {
    if (!ctx.selection.size) return
    ctx.pushUndo()
    ctx.doc.slides[ctx.slideIdx]!.blocks = ctx.slideBlocks().filter((b) => !ctx.selection.has(b))
    ctx.clearSelection()
    ctx.markModified()
    ctx.renderCurrent()
  }

  /** 层级：置顶（移到末尾）/ 置底（移到开头）；多选整组一起搬且保持相对顺序 */
  const moveLayer = (toTop: boolean): void => {
    const list = ctx.selectedBlocks()
    if (!list.length) return
    ctx.pushUndo()
    const rest = ctx.slideBlocks().filter((b) => !ctx.selection.has(b))
    ctx.doc.slides[ctx.slideIdx]!.blocks = toTop ? [...rest, ...list] : [...list, ...rest]
    ctx.markModified()
    ctx.renderCurrent()
  }

  /**
   * 层级单步移动（delta = +1 上移一层 / -1 下移一层；块数组尾 = 顶层）。
   * 多选时只跟**紧邻的非选中块**换位：组内相邻的跳过，整组就能一起挪一格。
   */
  const moveLayerStep = (delta: number): void => {
    const blocks = ctx.slideBlocks()
    const list = ctx.selectedBlocks()
    if (!list.length) return
    const next = [...blocks]
    const idxs = list.map((b) => blocks.indexOf(b)).sort((a, b) => a - b)
    // 上移从最上面那块开始换，否则先挪的那块会把后面的位置占掉
    const order = delta > 0 ? [...idxs].reverse() : idxs
    let moved = false
    for (const i of order) {
      const j = i + delta
      if (j < 0 || j >= next.length) continue
      if (ctx.selection.has(next[j]!)) continue
      const tmp = next[i]!
      next[i] = next[j]!
      next[j] = tmp
      moved = true
    }
    if (!moved) return
    ctx.pushUndo()
    ctx.doc.slides[ctx.slideIdx]!.blocks = next
    ctx.markModified()
    ctx.renderCurrent()
  }

  /** 再制选中块：原样偏移 12px 叠放（PPT「再制」的观感）；多选整组再制并选中副本 */
  const duplicateBlock = (): void => {
    const list = ctx.selectedBlocks()
    if (!list.length) return
    ctx.pushUndo()
    const blocks = ctx.slideBlocks()
    const copies = list.map((b) => {
      const copy = JSON.parse(JSON.stringify(b)) as SptBlock
      copy.x = Math.max(0, Math.min(SPT_CANVAS_W - copy.w, copy.x + 12))
      copy.y = Math.max(0, Math.min(SPT_CANVAS_H - copy.h, copy.y + 12))
      return copy
    })
    blocks.push(...copies)
    // 选中新副本，方便接着拖走（与单块再制的行为一致）
    ctx.clearSelection()
    for (const copy of copies) {
      ctx.selection.add(copy)
      ctx.primary = copy
    }
    ctx.markModified()
    ctx.renderCurrent()
  }

  // ---- 复制 / 剪切 / 粘贴（Ctrl+C / X / V；WPS 最高频的缺失能力） ----
  /**
   * 复制：深拷贝选中块（按画布叠放顺序）。
   * 图片块连同资产一起入剪贴板 —— 否则跨文档粘贴时 src 指向的资产在目标文档
   * 里不存在，会渲染成缺失图。
   */
  const copySelected = (): void => {
    const list = ctx.selectedBlocks()
    if (!list.length) return
    blockClipboard.length = 0
    clipboardAssets.clear()
    for (const b of list) {
      blockClipboard.push(JSON.parse(JSON.stringify(b)) as SptBlock)
      if (b.type === 'image' && b.src?.startsWith('assets/')) {
        const name = b.src.slice('assets/'.length)
        const asset = ctx.assets.get(name)
        if (asset) clipboardAssets.set(name, asset)
      }
    }
  }

  /** 剪切：复制后删除原块 */
  const cutSelected = (): void => {
    if (!ctx.selection.size) return
    copySelected()
    deleteSelected()
  }

  /** 粘贴：偏移 12px 叠放（与「再制」同款观感），粘贴后选中副本便于接着拖走 */
  const pasteClipboard = (): void => {
    if (!blockClipboard.length) return
    ctx.closeTextEditor()
    ctx.pushUndo()
    // 补齐目标文档里缺失的资产（跨文档粘贴场景）
    for (const [name, asset] of clipboardAssets) {
      if (!ctx.assets.has(name)) ctx.assets.set(name, asset)
    }
    const blocks = ctx.slideBlocks()
    const copies = blockClipboard.map((b) => {
      const copy = JSON.parse(JSON.stringify(b)) as SptBlock
      copy.x = Math.max(0, Math.min(SPT_CANVAS_W - copy.w, copy.x + 12))
      copy.y = Math.max(0, Math.min(SPT_CANVAS_H - copy.h, copy.y + 12))
      return copy
    })
    blocks.push(...copies)
    ctx.clearSelection()
    for (const copy of copies) {
      ctx.selection.add(copy)
      ctx.primary = copy
    }
    ctx.markModified()
    ctx.renderCurrent()
  }

  // ---- 旋转 / 翻转 / 组合（WPS 基础变换） ----

  /** 旋转选中块（delta 度）；结果规整到 0-359 */
  const rotateSelected = (delta: number): void => {
    const list = ctx.selectedBlocks()
    if (!list.length) return
    ctx.pushUndo()
    for (const b of list) b.rot = ((((b.rot ?? 0) + delta) % 360) + 360) % 360
    ctx.markModified()
    ctx.renderCurrent()
  }

  /** 翻转选中块（h = 水平，v = 垂直） */
  const flipSelected = (axis: 'h' | 'v'): void => {
    const list = ctx.selectedBlocks()
    if (!list.length) return
    ctx.pushUndo()
    for (const b of list) {
      if (axis === 'h') b.flipH = !b.flipH
      else b.flipV = !b.flipV
    }
    ctx.markModified()
    ctx.renderCurrent()
  }

  /** 组合：给选中块打同一个 group id（选中其中一块即选中整组） */
  const groupSelected = (): void => {
    const list = ctx.selectedBlocks()
    if (list.length < 2) return
    ctx.pushUndo()
    const id = `g${Date.now().toString(36)}${Math.floor(Math.random() * 1e4).toString(36)}`
    for (const b of list) b.group = id
    ctx.markModified()
    ctx.renderCurrent()
  }

  /** 取消组合：清掉选中块（含同组块）的 group id */
  const ungroupSelected = (): void => {
    const list = ctx.selectedBlocks()
    if (!list.length) return
    ctx.pushUndo()
    for (const b of list) delete b.group
    ctx.markModified()
    ctx.renderCurrent()
  }

  /**
   * 对象对齐（区别于 setBlockAlign：那是**文本**在块内的对齐）。
   * 多块 → 按整体包围盒对齐；单块 → 对齐到画布（PPT / Excel 的单选行为）。
   */
  const alignSelected = (
    mode: 'left' | 'center' | 'right' | 'top' | 'middle' | 'bottom',
  ): void => {
    const list = ctx.selectedBlocks()
    if (!list.length) return
    const box =
      list.length > 1
        ? ctx.groupBounds()
        : { x: 0, y: 0, w: SPT_CANVAS_W, h: SPT_CANVAS_H }
    if (!box) return
    ctx.pushUndo()
    for (const b of list) {
      if (mode === 'left') b.x = box.x
      else if (mode === 'center') b.x = Math.round(box.x + (box.w - b.w) / 2)
      else if (mode === 'right') b.x = box.x + box.w - b.w
      else if (mode === 'top') b.y = box.y
      else if (mode === 'middle') b.y = Math.round(box.y + (box.h - b.h) / 2)
      else b.y = box.y + box.h - b.h
    }
    ctx.markModified()
    ctx.renderCurrent()
  }

  /**
   * 分布（水平 / 垂直）：让相邻块**间距相等**（间距相等 ≠ 中心距相等，
   * 后者在块尺寸不一时视觉上并不均匀）。需要 3 块以上 —— 2 块时没有中间量可调。
   */
  const distributeSelected = (axis: 'h' | 'v'): void => {
    const list = ctx.selectedBlocks()
    if (list.length < 3) return
    ctx.pushUndo()
    const pos = axis === 'h' ? 'x' : 'y'
    const size = axis === 'h' ? 'w' : 'h'
    const sorted = [...list].sort((a, b) => a[pos] - b[pos])
    const first = sorted[0]!
    const last = sorted[sorted.length - 1]!
    const span = last[pos] + last[size] - first[pos]
    const total = sorted.reduce((sum, b) => sum + b[size], 0)
    const gap = (span - total) / (sorted.length - 1)
    let cursor = first[pos]
    for (const b of sorted) {
      b[pos] = Math.round(cursor)
      cursor += b[size] + gap
    }
    ctx.markModified()
    ctx.renderCurrent()
  }

  /**
   * 方向键微调选中块。
   * 连续按方向键合成一次撤销（空闲 500ms 后重新开启新的一步），
   * 否则按住不放会塞满 50 步撤销栈、把更早的操作挤掉。
   */
  let nudgePending = false
  let nudgeTimer: ReturnType<typeof setTimeout> | null = null
  const nudgeSelected = (dx: number, dy: number): void => {
    const list = ctx.selectedBlocks()
    if (!list.length || (dx === 0 && dy === 0)) return
    if (!nudgePending) {
      ctx.pushUndo()
      nudgePending = true
    }
    if (nudgeTimer) clearTimeout(nudgeTimer)
    nudgeTimer = setTimeout(() => {
      nudgePending = false
    }, 500)
    for (const b of list) {
      // 夹取到画布内：原来不夹，连续按方向键能把块推到画布外
      b.x = Math.max(0, Math.min(SPT_CANVAS_W - b.w, b.x + dx))
      b.y = Math.max(0, Math.min(SPT_CANVAS_H - b.h, b.y + dy))
    }
    ctx.markModified()
    ctx.renderCurrent()
  }

  /** 在当前页之后插入空白页并切过去（工具栏菜单 / 右键菜单 / 缩略图菜单共用） */
  const addSlide = (): void => {
    ctx.pushUndo()
    ctx.doc.slides.splice(ctx.slideIdx + 1, 0, { blocks: [] })
    ctx.slideIdx++
    ctx.clearSelection()
    ctx.markModified()
    ctx.renderCurrent({ allThumbs: true }) // 页数变化 → 缩略图必须整栏重建
  }

  /** 删除当前页（仅剩一页时不动；调用方负责禁用菜单项） */
  const deleteSlide = (): void => {
    if (ctx.doc.slides.length <= 1) return
    ctx.pushUndo()
    ctx.doc.slides.splice(ctx.slideIdx, 1)
    ctx.slideIdx = Math.min(ctx.slideIdx, ctx.doc.slides.length - 1)
    ctx.clearSelection()
    ctx.markModified()
    ctx.renderCurrent({ allThumbs: true })
  }

  /** 复制当前页（插入到其后） */
  const duplicateSlide = (): void => {
    ctx.pushUndo()
    const copy = JSON.parse(JSON.stringify(ctx.doc.slides[ctx.slideIdx]!)) as SptSlide
    ctx.doc.slides.splice(ctx.slideIdx + 1, 0, copy)
    ctx.slideIdx++
    ctx.clearSelection()
    ctx.markModified()
    ctx.renderCurrent({ allThumbs: true })
  }

  ctx.addTextBlock = addTextBlock
  ctx.addShapeBlock = addShapeBlock
  ctx.addImageBlock = addImageBlock
  ctx.deleteSelected = deleteSelected
  ctx.copySelected = copySelected
  ctx.cutSelected = cutSelected
  ctx.pasteClipboard = pasteClipboard
  ctx.rotateSelected = rotateSelected
  ctx.flipSelected = flipSelected
  ctx.groupSelected = groupSelected
  ctx.ungroupSelected = ungroupSelected
  ctx.moveLayer = moveLayer
  ctx.moveLayerStep = moveLayerStep
  ctx.duplicateBlock = duplicateBlock
  ctx.alignSelected = alignSelected
  ctx.distributeSelected = distributeSelected
  ctx.nudgeSelected = nudgeSelected
  ctx.addSlide = addSlide
  ctx.deleteSlide = deleteSlide
  ctx.duplicateSlide = duplicateSlide

  return {
    dispose(): void {
      if (nudgeTimer) clearTimeout(nudgeTimer)
    },
  }
}
