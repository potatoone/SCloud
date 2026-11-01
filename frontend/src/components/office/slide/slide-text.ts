/**
 * spt 文本块编辑：双击 → textarea 纯文本重写（按行拆分，样式继承原行首 span）。
 *
 * 进行中的编辑必须在重渲染前主动提交：浏览器移除"持有焦点的元素"时不会派发
 * blur，只靠 blur 提交会把用户输入静默丢掉。
 */
import type { SptTextBlock } from '@/lib/office/slide-model'
import type { SlideActiveTextEdit, SlideEditorCtx } from './slide-editor-ctx'

export function installSlideText(ctx: SlideEditorCtx): void {
  let activeTextEdit: SlideActiveTextEdit | null = null

  const editTextBlock = (block: SptTextBlock): void => {
    const area = document.createElement('textarea')
    area.className = 'scloud-spt-text-edit'
    area.value = block.lines
      .map((line) => line.spans.map((s) => s.text).join(''))
      .join('\n')
    area.style.cssText = `left:${block.x}px;top:${block.y}px;width:${block.w}px;height:${block.h}px`
    ctx.stage.appendChild(area)
    area.focus()
    const beforeText = block.lines.map((l) => l.spans.map((s) => s.text).join('')).join('\n')
    let committed = false
    const commit = (): void => {
      if (committed) return
      committed = true
      if (activeTextEdit?.area === area) activeTextEdit = null
      area.remove()
      const raw = area.value.replace(/\r/g, '')
      if (raw === beforeText) return
      ctx.pushUndo()
      const lines = raw.split('\n')
      block.lines = lines.map((text, i) => {
        const prev = block.lines[Math.min(i, block.lines.length - 1)]
        // 样式继承：原行首个 span 的样式套用到整行（对齐也一并继承，否则重写后跑偏）
        const proto = prev?.spans[0]
        return {
          spans: [{ text, ...(proto ? { bold: proto.bold, italic: proto.italic, color: proto.color, size: proto.size } : {}) }],
          ...(prev?.align ? { align: prev.align } : {}),
        }
      })
      ctx.markModified()
      ctx.renderCurrent()
    }
    /** Esc：放弃本次编辑。必须同时清掉 activeTextEdit，否则后续任何一次
     *  renderCurrent → closeTextEditor 会把已放弃的文本「恢复并提交」。 */
    const cancel = (): void => {
      committed = true
      if (activeTextEdit?.area === area) activeTextEdit = null
      area.removeEventListener('blur', commit)
      area.remove()
    }
    activeTextEdit = { area, commit }
    area.addEventListener('blur', commit, { once: true })
    area.addEventListener('keydown', (e) => {
      e.stopPropagation()
      // 输入法合成中的 Esc 属于 IME（取消候选词），不能放弃整次文本编辑
      if (e.isComposing || (e as KeyboardEvent & { keyCode?: number }).keyCode === 229) return
      if (e.key === 'Escape') {
        e.preventDefault()
        cancel()
      }
    })
  }

  const closeTextEditor = (): void => {
    const cur = activeTextEdit
    activeTextEdit = null
    cur?.commit()
  }

  ctx.editTextBlock = editTextBlock
  ctx.closeTextEditor = closeTextEditor
}
