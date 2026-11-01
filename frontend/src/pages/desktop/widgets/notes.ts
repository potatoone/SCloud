/**
 * 便签小组件 — 横线便签纸：标题栏 + 格线正文，内容自动持久化。
 *
 * 输入经防抖写入 widget-store 的 data.text 字段，随小组件配置一起保存；
 * 小组件被移除时内容一并清除（与实例生命周期一致）。
 */
import { createIcon } from '@/components/md'
import { debounce } from '@/lib/utils'
import type { WidgetContext, WidgetInstance } from '@/types/widget'
import { t } from '@/stores/i18n-store'

/** 输入停止 400ms 后落盘，避免高频写入 localStorage */
const SAVE_DELAY = 400

export function createNotesWidget(ctx: WidgetContext): WidgetInstance {
  const root = document.createElement('div')
  root.className = 'widget-notes'

  // ---- 标题栏 ----
  const head = document.createElement('div')
  head.className = 'w-notes-head'
  head.appendChild(createIcon('edit_note'))
  const title = document.createElement('span')
  title.textContent = t('widget.notes.name')
  head.appendChild(title)
  const count = document.createElement('span')
  count.className = 'w-notes-count'
  head.appendChild(count)
  root.appendChild(head)

  // ---- 正文 ----
  const input = document.createElement('textarea')
  input.className = 'w-notes-input'
  input.placeholder = t('widget.notes.placeholder')
  input.spellcheck = false
  input.value = ctx.config.data?.text || ''
  root.appendChild(input)

  const updateCount = (): void => {
    count.textContent = input.value.length ? `${input.value.length}` : ''
  }
  updateCount()

  const save = debounce((value: string) => {
    ctx.setData({ text: value })
  }, SAVE_DELAY)

  input.addEventListener('input', () => {
    updateCount()
    save(input.value)
  })

  return {
    root,
    destroy() {
      // 销毁前立即落盘一次，防止防抖窗口内的输入丢失
      ctx.setData({ text: input.value })
    },
  }
}
