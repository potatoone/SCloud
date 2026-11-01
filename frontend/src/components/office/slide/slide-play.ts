/**
 * spt 播放子系统：全屏覆盖层，←/→/空格翻页，Esc 退出，窗口缩放自适应。
 */
import { SPT_CANVAS_H, SPT_CANVAS_W } from '@/lib/office/slide-model'
import { ownsKeyboardFocus } from '@/components/window-manager'
import type { SlideEditorCtx } from './slide-editor-ctx'

export function installSlidePlay(ctx: SlideEditorCtx): { dispose(): void } {
  const { container } = ctx

  let playOverlay: HTMLElement | null = null
  let playIdx = 0

  const closePlay = (): void => {
    playOverlay?.remove()
    playOverlay = null
    window.removeEventListener('keydown', onPlayKey, true)
  }

  /**
   * 播放层是否该响应这记按键。
   * 播放层是全屏覆盖、挂在 body 下（不在任何窗口内），所以除了"焦点在本窗口内"
   * 这一常规归属判断，还接受"焦点落在 body"（点过空白处后播放层仍是屏幕上唯一内容）。
   */
  const ownsPlayKeys = (): boolean => {
    if (ownsKeyboardFocus(container)) return true
    return playOverlay !== null && (!document.activeElement || document.activeElement === document.body)
  }

  const onPlayKey = (e: KeyboardEvent): void => {
    if (!ownsPlayKeys()) return
    if (e.key === 'Escape') {
      e.preventDefault()
      closePlay()
    } else if (e.key === 'ArrowRight' || e.key === ' ' || e.key === 'PageDown') {
      e.preventDefault()
      if (playIdx < ctx.doc.slides.length - 1) {
        playIdx++
        ctx.renderSlide(playOverlay!.firstElementChild as HTMLElement, playIdx)
        updatePlayLabel()
      }
    } else if (e.key === 'ArrowLeft' || e.key === 'PageUp') {
      e.preventDefault()
      if (playIdx > 0) {
        playIdx--
        ctx.renderSlide(playOverlay!.firstElementChild as HTMLElement, playIdx)
        updatePlayLabel()
      }
    }
  }

  function updatePlayLabel(): void {
    const label = playOverlay?.querySelector<HTMLElement>('.scloud-spt-play-label')
    if (label) label.textContent = `${playIdx + 1} / ${ctx.doc.slides.length}`
  }

  const openPlay = (): void => {
    playIdx = ctx.slideIdx
    playOverlay = document.createElement('div')
    playOverlay.className = 'scloud-spt-play'
    const stageEl = document.createElement('div')
    stageEl.className = 'scloud-spt-play-canvas'
    stageEl.style.width = `${SPT_CANVAS_W}px`
    stageEl.style.height = `${SPT_CANVAS_H}px`
    playOverlay.appendChild(stageEl)
    const label = document.createElement('div')
    label.className = 'scloud-spt-play-label'
    playOverlay.appendChild(label)
    playOverlay.addEventListener('click', closePlay)
    document.body.appendChild(playOverlay)
    fitPlayStage()
    ctx.renderSlide(stageEl, playIdx)
    updatePlayLabel()
    window.addEventListener('keydown', onPlayKey, true)
  }

  function fitPlayStage(): void {
    if (!playOverlay) return
    const stageEl = playOverlay.firstElementChild as HTMLElement
    // 窗口最小化/取值为 0 时避免 scale(0) 把内容彻底缩没
    const vw = Math.max(1, window.innerWidth)
    const vh = Math.max(1, window.innerHeight)
    const s = Math.min(vw / SPT_CANVAS_W, vh / SPT_CANVAS_H) * 0.96
    stageEl.style.transform = `scale(${s})`
  }

  const onPlayResize = (): void => {
    // 编辑态缩放由控件控制（不随窗口变化）；播放态始终自适应屏幕
    if (playOverlay) fitPlayStage()
  }
  window.addEventListener('resize', onPlayResize)

  ctx.openPlay = openPlay
  ctx.closePlay = closePlay
  ctx.isPlaying = () => !!playOverlay

  return {
    dispose(): void {
      window.removeEventListener('resize', onPlayResize)
    },
  }
}
