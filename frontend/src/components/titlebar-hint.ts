/**
 * 窗口标题栏内联提示。
 *
 * 保存成功 / 失败这类"操作后就近反馈"不走全局 toast —— toast 飘在窗口之外，
 * 视线要离开正在编辑的内容才看得到；改为打在**所属窗口标题栏的正中央**
 * （`.scloud-window-titlebar`），反馈落在操作发生的那扇窗上。
 *
 * 定位靠 `anchor.closest('.scloud-window')`：编辑器只需把自己内部的任意元素
 * 传进来，不需要知道窗口 ID（与 zoom-control 判定"窗口是否聚焦"同一套做法）。
 * 找不到所属窗口（独立页面 / 打印视图）时退化为全局 toast，保证信息不丢。
 */
import { toast } from '@/components/ui'

export type TitlebarHintType = 'success' | 'error' | 'info'

/** 自动隐藏时长：成功扫一眼就够，错误要留够阅读时间 */
const HINT_DURATION: Record<TitlebarHintType, number> = {
  success: 1600,
  error: 3000,
  info: 2400,
}

/** 各提示元素的隐藏定时器：同一窗口连续提示时只让最后一条生效 */
const timers = new WeakMap<HTMLElement, number>()

/**
 * 在 anchor 所属窗口的标题栏中央显示一条短提示。
 *
 * @param anchor  编辑器内的任意元素（用 closest 找所属窗口）
 * @param message 提示文案
 * @param type    视觉类型：success / error / info
 */
export function showTitlebarHint(
  anchor: HTMLElement | null | undefined,
  message: string,
  type: TitlebarHintType = 'info',
): void {
  const bar = anchor
    ?.closest('.scloud-window')
    ?.querySelector<HTMLElement>('.scloud-window-titlebar')
  if (!bar) {
    // 没有窗口外壳：退化到全局 toast
    toast({ message, type })
    return
  }
  let hint = bar.querySelector<HTMLElement>('.scloud-titlebar-hint')
  if (!hint) {
    hint = document.createElement('div')
    hint.className = 'scloud-titlebar-hint'
    bar.appendChild(hint)
  }
  hint.textContent = message
  // 重置类名会一并清掉 is-visible，保证下面重新淡入
  hint.className = `scloud-titlebar-hint is-${type}`
  void hint.offsetWidth // 强制 reflow：连续触发同一条提示时过渡要能重新开始
  hint.classList.add('is-visible')

  const el = hint
  const prev = timers.get(el)
  if (prev) window.clearTimeout(prev)
  timers.set(
    el,
    window.setTimeout(() => el.classList.remove('is-visible'), HINT_DURATION[type]),
  )
}
