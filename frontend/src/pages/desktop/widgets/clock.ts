/**
 * 时钟小组件 — 极简模拟指针。
 *
 * - 仅保留时/分/秒三根指针 + 中心轴点，无表盘、无刻度、无数字。
 * - 外壳 7 瓣花形由 CSS 静态 SVG mask 裁切（见 _widgets.css），
 *   全程平滑无尖点，且能正确裁切 backdrop-filter。
 * - 每秒刷新一次（指针带弹性过渡，视觉上连续走动）。
 */
import type { WidgetContext, WidgetInstance } from '@/types/widget'

export function createClockWidget(_ctx: WidgetContext): WidgetInstance {
  const root = document.createElement('div')
  root.className = 'widget-clock'

  // ---- 指针层（铺满组件，绕中心旋转）----
  const face = document.createElement('div')
  face.className = 'w-clock-face'

  const hourHand = document.createElement('div')
  hourHand.className = 'w-clock-hand hour'
  const minuteHand = document.createElement('div')
  minuteHand.className = 'w-clock-hand minute'
  const secondHand = document.createElement('div')
  secondHand.className = 'w-clock-hand second'
  const centerDot = document.createElement('div')
  centerDot.className = 'w-clock-center'

  face.append(hourHand, minuteHand, secondHand, centerDot)
  root.append(face)

  const render = (): void => {
    const now = new Date()
    const h = now.getHours()
    const m = now.getMinutes()
    const s = now.getSeconds()

    // 指针角度：时针含分钟偏移，分针含秒钟偏移
    hourHand.style.transform = `rotate(${((h % 12) + m / 60) * 30}deg)`
    minuteHand.style.transform = `rotate(${(m + s / 60) * 6}deg)`
    secondHand.style.transform = `rotate(${s * 6}deg)`
  }

  render()
  const timer = window.setInterval(render, 1000)

  return {
    root,
    destroy() {
      window.clearInterval(timer)
    },
  }
}
