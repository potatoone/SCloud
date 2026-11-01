/**
 * spt 画布渲染子系统：块渲染（编辑态与播放态共用）、页渲染、选中框 / 手柄。
 *
 * 编辑态的块元素带 data-index（拖拽 / 右键命中都靠它），并挂 dblclick（文本
 * 重写）与 mousedown（选中 + 起拖）；选中框 / 手柄 / 多选包围框统一由
 * renderSelection 挂——两处各画一套几何迟早会漂移。
 */
import {
  type SptBlock,
  type SptImageBlock,
  type SptShapeBlock,
  type SptTextBlock,
} from '@/lib/office/slide-model'
import {
  safeCssColor,
  safeCssDeg,
  safeCssFontSize,
  safeCssNumber,
  safeCssOpacity,
  safeCssPx,
} from '@/lib/css-safe'
import type { SlideEditorCtx } from './slide-editor-ctx'

/**
 * 块几何值 → px。块数据可能来自协作远端 / 导入文件,非法值退化为 0px,
 * 保证块仍可渲染与选中(而不是让一次畸形写入打断整页渲染)。
 */
const px = (v: unknown): string => safeCssPx(v, -1e5, 1e5) ?? '0px'

/** 旋转 / 翻转 → CSS transform（缺省无变换；绕块中心） */
function transformOf(b: SptBlock): string {
  const parts: string[] = []
  // 旋转角度同样来自文档数据:只接受有限数值,拒绝 `1deg;background:url(...)`
  const rot = safeCssDeg(b.rot)
  if (rot) parts.push(`rotate(${rot})`)
  if (b.flipH || b.flipV) parts.push(`scale(${b.flipH ? -1 : 1}, ${b.flipV ? -1 : 1})`)
  return parts.length ? `transform:${parts.join(' ')};transform-origin:center;` : ''
}

export function installSlideCanvas(ctx: SlideEditorCtx): void {
  // ---- 块渲染（编辑态与播放态共用） ----
  const renderBlock = (block: SptBlock): HTMLElement => {
    if (block.type === 'text') {
      const b = block as SptTextBlock
      const el = document.createElement('div')
      el.className = 'scloud-spt-block-text'
      el.style.cssText = `left:${px(b.x)};top:${px(b.y)};width:${px(b.w)};height:${px(b.h)};${transformOf(b)}`
      for (const line of b.lines) {
        const lineEl = document.createElement('div')
        if (line.align === 'distributed') {
          // 分散对齐：text-align 只有 justify，靠 text-align-last 让末行也撑满
          lineEl.style.textAlign = 'justify'
          lineEl.style.textAlignLast = 'justify'
        } else if (line.align) {
          lineEl.style.textAlign = line.align
        }
        for (const span of line.spans) {
          const s = document.createElement('span')
          s.textContent = span.text
          if (span.bold) s.style.fontWeight = '700'
          if (span.italic) s.style.fontStyle = 'italic'
          // 颜色 / 字号来自文档数据（协作远端可写）：过白名单后再写 style，
          // 拒绝 `red;background-image:url(//evil)` 这类注入（见 lib/css-safe.ts）
          const color = safeCssColor(span.color)
          if (color) s.style.color = color
          const fontSize = safeCssFontSize(span.size)
          if (fontSize) s.style.fontSize = fontSize
          lineEl.appendChild(s)
        }
        el.appendChild(lineEl)
      }
      el.dataset.blockType = 'text'
      return el
    }
    if (block.type === 'image') {
      const b = block as SptImageBlock
      const el = document.createElement('img')
      el.className = 'scloud-spt-block-image'
      el.style.cssText = `left:${px(b.x)};top:${px(b.y)};width:${px(b.w)};height:${px(b.h)};${transformOf(b)}`
      const url = ctx.assetURL(b.src)
      if (url) el.src = url
      el.alt = ''
      return el
    }
    const b = block as SptShapeBlock
    const el = document.createElement('div')
    el.className = 'scloud-spt-block-shape'
    // 填充 / 描边 / 圆角 / 不透明度都来自文档数据：逐项过白名单，
    // 非法值按缺省处理（填充回退 transparent），而不是丢弃整个块
    const fill = safeCssColor(b.fill) ?? 'transparent'
    const lineColor = safeCssColor(b.line)
    const lineWidth = safeCssNumber(b.lineWidth, 0, 100) ?? 1
    const border = lineColor ? `border:${lineWidth}px solid ${lineColor};` : ''
    const radiusPx = safeCssPx(b.radius, 0, 1e5)
    const radius =
      b.shape === 'ellipse' ? 'border-radius:50%;' : radiusPx ? `border-radius:${radiusPx};` : ''
    const opacityValue = safeCssOpacity(b.opacity)
    const opacity = opacityValue && Number(opacityValue) < 1 ? `opacity:${opacityValue};` : ''
    el.style.cssText = `left:${px(b.x)};top:${px(b.y)};width:${px(b.w)};height:${px(b.h)};background:${fill};${border}${radius}${opacity}${transformOf(b)}`
    return el
  }

  /** 渲染一页到宿主元素（画布编辑态 / 播放器只读） */
  const renderSlide = (host: HTMLElement, idx: number, editable = false): void => {
    host.innerHTML = ''
    const slide = ctx.doc.slides[idx]!
    // 背景色同为文档数据：非法值回退白色（而不是让整页背景失效）
    host.style.background = safeCssColor(slide.bg) ?? '#FFFFFF'
    slide.blocks.forEach((block, i) => {
      const el = renderBlock(block)
      if (!editable) {
        host.appendChild(el)
        return
      }
      el.dataset.index = String(i)
      el.classList.toggle('selected', ctx.selection.has(block))
      // 文本块双击 → 重写文本
      if (block.type === 'text') {
        el.addEventListener('dblclick', (e) => {
          e.stopPropagation()
          ctx.editTextBlock(block)
        })
      }
      // 单击选中（Ctrl 加选 / 取消，Shift 加选）；按下即准备拖拽移动
      el.addEventListener('mousedown', (e) => {
        e.stopPropagation()
        if (e.ctrlKey || e.metaKey) ctx.toggleSelect(block)
        else if (e.shiftKey && ctx.selection.size) {
          // Shift 点选：把主选中到当前块之间的块一并选上（画布顺序区间）
          const list = slide.blocks
          const from = ctx.primary ? list.indexOf(ctx.primary) : i
          const [a, b] = from <= i ? [from, i] : [i, from]
          for (let k = a; k <= b; k++) if (list[k]) ctx.selection.add(list[k]!)
          ctx.primary = block
        } else if (block.group) {
          // 组合：点中其中一块即选中整组（与 WPS 一致）
          const members = slide.blocks.filter((x) => x.group === block.group)
          ctx.clearSelection()
          for (const m of members) ctx.selection.add(m)
          ctx.primary = block
        } else if (!ctx.selection.has(block)) ctx.selectOnly(block)
        else ctx.primary = block
        // 选区变化 → 工具栏样式按钮的可用性 / 高亮跟着变
        ctx.syncFmt()
        ctx.renderSelection() // 只刷选中框与手柄，不整页重渲染（拖拽要在此基础上继续）
        ctx.beginDrag(e, block)
      })
      host.appendChild(el)
    })
    if (!editable || host !== ctx.stage) return
    // 选中框 / 手柄 / 多选包围框统一由 renderSelection 挂：
    // 两处各画一套几何迟早会漂移（多选手柄的类名就必须与 syncGroupOverlay 对得上）
    ctx.renderSelection()
  }

  /** 右下角缩放手柄元素（单选 / 多选共用；多选那个带 scloud-spt-group-handle 便于拖动中同步） */
  const makeResizeHandle = (
    x: number,
    y: number,
    onDown: (e: MouseEvent) => void,
    extraClass?: string,
  ): HTMLElement => {
    const handle = document.createElement('div')
    handle.className = extraClass
      ? `scloud-spt-resize-handle ${extraClass}`
      : 'scloud-spt-resize-handle'
    handle.style.left = `${x}px`
    handle.style.top = `${y}px`
    handle.addEventListener('mousedown', (e) => {
      e.stopPropagation()
      onDown(e)
    })
    return handle
  }

  /**
   * 只刷新选中框 / 手柄（不重建块 DOM）。
   * 拖拽前必须用它而不是 renderCurrent：后者会把 mousedown 时的目标元素换掉，
   * 正在进行的拖拽就挂在了一个已经被移除的节点上。
   */
  const renderSelection = (): void => {
    const stage = ctx.stage
    for (const el of Array.from(stage.querySelectorAll<HTMLElement>('[data-index]'))) {
      const i = Number(el.dataset.index)
      const block = ctx.slideBlocks()[i]
      el.classList.toggle('selected', !!block && ctx.selection.has(block))
    }
    stage.querySelectorAll('.scloud-spt-resize-handle, .scloud-spt-groupbox').forEach((n) => n.remove())
    if (ctx.selection.size === 1) {
      const block = ctx.selectedBlocks()[0]
      if (!block) return
      stage.appendChild(makeResizeHandle(block.x + block.w - 6, block.y + block.h - 6, (e) => ctx.beginResize(e, block)))
      return
    }
    if (ctx.selection.size > 1) {
      const box = ctx.groupBounds()
      if (!box) return
      const outline = document.createElement('div')
      outline.className = 'scloud-spt-groupbox'
      outline.style.cssText = `left:${box.x}px;top:${box.y}px;width:${box.w}px;height:${box.h}px`
      stage.appendChild(outline)
      stage.appendChild(
        makeResizeHandle(
          box.x + box.w - 6,
          box.y + box.h - 6,
          (e) => {
            const cur = ctx.groupBounds()
            if (cur) ctx.beginGroupResize(e, cur)
          },
          'scloud-spt-group-handle',
        ),
      )
    }
  }

  /** 按块取它的 DOM 元素：dataset 遍历比较（不拼选择器字符串，避免语法/转义问题） */
  const blockEl = (b: SptBlock): HTMLElement | null => {
    const want = String(ctx.slideBlocks().indexOf(b))
    for (const el of Array.from(ctx.stage.querySelectorAll<HTMLElement>('[data-index]'))) {
      if (el.dataset.index === want) return el
    }
    return null
  }

  ctx.renderBlock = renderBlock
  ctx.renderSlide = renderSlide
  ctx.renderSelection = renderSelection
  ctx.makeResizeHandle = makeResizeHandle
  ctx.blockEl = blockEl
}
