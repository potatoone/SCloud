/**
 * spt 缩略图栏：页缩略图渲染、点击切页、右键页面菜单（增删复制）、拖拽调序。
 */
import { SPT_CANVAS_H, SPT_CANVAS_W, type SptSlide } from '@/lib/office/slide-model'
import { safeCssColor } from '@/lib/css-safe'
import { ContextMenu } from '@/components/file/context-menu'
import { t } from '@/stores/i18n-store'
import type { SlideEditorCtx } from './slide-editor-ctx'
import { mapIndexAfterMove } from './slide-ops'

// 缩略图宽度随左侧预览栏宽度自适应（拖拽改栏宽时整体重算），并钳制在合理区间
const MIN_THUMB_W = 96
const MAX_THUMB_W = 300
// 预览栏内容可用宽度 = 栏宽 - 栏内边距(8*2) - 缩略图项内边距(4*2) - 序号(14) - 序号间距(6)
const thumbPaneInner = (panelW: number): number => panelW - 8 * 2 - 4 * 2 - 14 - 6
// 预览栏宽度上限：缩略图放到最大时刚好铺满，再宽只会留空白
export const SPT_THUMBS_PANE_MAX_W = MAX_THUMB_W + 44

export function installSlideThumbs(ctx: SlideEditorCtx): void {
  const { thumbs } = ctx

  let thumbW = Math.max(MIN_THUMB_W, Math.min(MAX_THUMB_W, Math.round(thumbPaneInner(thumbs.clientWidth || 184))))
  const thumbScale = (): number => thumbW / SPT_CANVAS_W

  /** 只填充缩略图的画布内容（重建元素时用；增量刷新走 renderThumbAt） */
  const fillMini = (mini: HTMLElement, slide: SptSlide): void => {
    mini.innerHTML = ''
    // 与画布渲染同口径:背景色过白名单(文档数据,协作远端可控),非法值回退白色
    mini.style.background = safeCssColor(slide.bg) ?? '#FFFFFF'
    // 复用块渲染（整体缩放）
    const s = thumbScale()
    for (const block of slide.blocks) {
      const el = ctx.renderBlock(block)
      el.style.transform = `scale(${s})`
      el.style.transformOrigin = '0 0'
      el.style.left = `${Math.round(block.x * s)}px`
      el.style.top = `${Math.round(block.y * s)}px`
      mini.appendChild(el)
    }
  }

  const renderThumb = (slide: SptSlide, index: number): HTMLElement => {
    const item = document.createElement('div')
    item.className = 'scloud-spt-thumb' + (index === ctx.slideIdx ? ' active' : '')
    item.draggable = true
    // 缩略图右键：页面级操作（与工具栏「页面」菜单同一套动作）
    item.addEventListener('contextmenu', (e) => {
      e.preventDefault()
      e.stopPropagation()
      ctx.gotoSlide(index)
      const menu = new ContextMenu()
      menu.item({ label: t('office.sptAddSlide'), icon: 'ri-add-line', onClick: () => ctx.addSlide() })
      menu.item({ label: t('office.sptDuplicateSlide'), icon: 'ri-file-copy-line', onClick: () => ctx.duplicateSlide() })
      menu.item({
        label: t('office.sptDelSlide'),
        icon: 'ri-delete-bin-line',
        danger: true,
        disabled: ctx.doc.slides.length <= 1,
        onClick: () => ctx.deleteSlide(),
      })
      // 锚点用缩略图容器：切页会重渲染并换掉被点的缩略图元素，
      // 拿它当锚点会在下一次滚动/移动窗口时被判"已移除"而误关菜单
      menu.show(e, { anchor: thumbs })
    })
    const no = document.createElement('div')
    no.className = 'scloud-spt-thumb-no'
    no.textContent = String(index + 1)
    const mini = document.createElement('div')
    mini.className = 'scloud-spt-thumb-canvas'
    mini.style.width = `${thumbW}px`
    mini.style.height = `${Math.round(thumbW / SPT_CANVAS_W * SPT_CANVAS_H)}px`
    fillMini(mini, slide)
    item.append(no, mini)
    item.addEventListener('click', () => {
      ctx.gotoSlide(index)
    })
    // 拖拽调序
    item.addEventListener('dragstart', (e) => {
      e.dataTransfer?.setData('text/plain', String(index))
      item.classList.add('dragging')
    })
    item.addEventListener('dragend', () => item.classList.remove('dragging'))
    item.addEventListener('dragover', (e) => {
      e.preventDefault()
      item.classList.add('drop-target')
    })
    item.addEventListener('dragleave', () => item.classList.remove('drop-target'))
    item.addEventListener('drop', (e) => {
      e.preventDefault()
      item.classList.remove('drop-target')
      // 空 payload 时 Number('') === 0 会误把第一页搬走 → 先校验原始字符串
      const raw = e.dataTransfer?.getData('text/plain')
      if (!raw) return
      const from = Number(raw)
      if (!Number.isInteger(from) || from < 0 || from >= ctx.doc.slides.length || from === index) return
      ctx.pushUndo()
      const [moved] = ctx.doc.slides.splice(from, 1)
      if (!moved) return
      ctx.doc.slides.splice(index, 0, moved)
      // 当前页跟随"正在编辑的那一页"，而不是跳到放下位置
      ctx.slideIdx = mapIndexAfterMove(ctx.slideIdx, from, index)
      ctx.clearSelection()
      ctx.markModified()
      ctx.renderCurrent()
      renderThumbs()
    })
    return item
  }

  const renderThumbs = (): void => {
    // 栏宽（拖拽改宽后）变了 → 重算缩略图尺寸，保证始终铺满且不丢 16:9
    thumbW = Math.max(MIN_THUMB_W, Math.min(MAX_THUMB_W, Math.round(thumbPaneInner(thumbs.clientWidth || 184))))
    thumbs.innerHTML = ''
    ctx.doc.slides.forEach((slide, i) => thumbs.appendChild(renderThumb(slide, i)))
  }

  /**
   * 只刷新第 i 页的缩略图（编辑当前页的热路径）。
   *
   * 编辑动作（拖拽 / 微调 / 样式 / 文本）只会改动当前页，此前却会重建**全部**
   * 缩略图 —— 30 页含图演示下每按一次方向键就是 30 页 DOM 重建。
   * 结构变化（增删页 / 调序 / 撤销）仍走 renderThumbs 全量重建。
   */
  const renderThumbAt = (i: number): void => {
    const slide = ctx.doc.slides[i]
    const item = thumbs.children[i] as HTMLElement | undefined
    const mini = item?.querySelector<HTMLElement>('.scloud-spt-thumb-canvas')
    if (!slide || !item || !mini) {
      renderThumbs()
      return
    }
    fillMini(mini, slide)
    const no = item.querySelector('.scloud-spt-thumb-no')
    if (no) no.textContent = String(i + 1)
    for (let k = 0; k < thumbs.children.length; k++) {
      thumbs.children[k]!.classList.toggle('active', k === ctx.slideIdx)
    }
  }

  ctx.renderThumbs = renderThumbs
  ctx.renderThumbAt = renderThumbAt
}
