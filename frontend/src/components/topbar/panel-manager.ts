/**
 * Panel Manager — 浮层面板互斥协调器。
 * 任意面板打开时广播事件，其他面板监听后自动关闭。
 */

const PANEL_OPEN_EVENT = 'scloud:panel-open'

/** 广播面板打开事件，其他面板收到后自动关闭 */
export function notifyPanelOpen(source: HTMLElement): void {
  document.dispatchEvent(new CustomEvent(PANEL_OPEN_EVENT, { detail: { source } }))
}

/** 注册面板互斥监听：收到其他面板打开事件时关闭自身 */
export function registerPanelMutex(
  close: () => void,
  isSource: (source: HTMLElement) => boolean,
): () => void {
  const handler = (e: Event) => {
    const detail = (e as CustomEvent).detail
    if (detail?.source && !isSource(detail.source)) {
      close()
    }
  }
  document.addEventListener(PANEL_OPEN_EVENT, handler)
  return () => document.removeEventListener(PANEL_OPEN_EVENT, handler)
}

/** 各面板收起动画的兜底定时器（animationend 未触发时的保险） */
const closingTimers = new WeakMap<HTMLElement, number>()

/**
 * 带收起动画地隐藏面板：挂 .closing 播放与入场对称的收起动画，
 * 动画结束后再加 .hidden（display: none）并移除 .closing。
 * 子元素的动画事件由 e.target 过滤，只认面板自身的收起动画。
 */
export function hidePanelAnimated(panel: HTMLElement, onHidden?: () => void): void {
  if (panel.classList.contains('hidden')) return
  // 重新挂类以重启动画（连续触发关闭时）
  panel.classList.remove('closing')
  void panel.offsetWidth
  panel.classList.add('closing')

  let finished = false
  const finish = () => {
    if (finished) return
    finished = true
    panel.removeEventListener('animationend', onEnd)
    const t = closingTimers.get(panel)
    if (t !== undefined) { clearTimeout(t); closingTimers.delete(panel) }
    panel.classList.remove('closing')
    panel.classList.add('hidden')
    onHidden?.()
  }
  const onEnd = (e: AnimationEvent) => {
    if (e.target === panel) finish()
  }
  panel.addEventListener('animationend', onEnd)
  // 兜底：动画被中断/未播放（如继承 display: none）时也要隐藏
  closingTimers.set(panel, window.setTimeout(finish, 400))
}

/** 取消进行中的收起动画（面板重新打开时调用，避免旧定时器把刚打开的面板藏起来） */
export function cancelPanelHide(panel: HTMLElement): void {
  const t = closingTimers.get(panel)
  if (t !== undefined) { clearTimeout(t); closingTimers.delete(panel) }
  panel.classList.remove('closing')
}
