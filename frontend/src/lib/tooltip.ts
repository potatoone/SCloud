/**
 * 全局自定义 tooltip — 接管原生 title 悬浮提示
 *
 * 浏览器原生 title 气泡样式无法自定义且各平台表现不一。
 * 此模块通过事件委托全局接管所有带 [title] 的元素：
 * - 悬浮时暂存 title 到 data-scloud-title 并移除该属性（阻止原生气泡），
 *   延迟后用统一的自定义气泡展示（.scloud-tooltip，样式见 _tooltip.css）；
 * - 离开后还原 title，无障碍语义不变。
 *
 * main.ts 中 initApp() 调用 initGlobalTooltip() 一次性安装。
 */

/** 显示延迟（ms）：避免快速滑过时频繁闪烁 */
const SHOW_DELAY = 350
/** 气泡与目标元素的间距 */
const GAP = 6
/** 视口边缘留白 */
const EDGE = 8

let tip: HTMLDivElement | null = null
let anchor: HTMLElement | null = null
let showTimer = 0
let installed = false

function ensureTip(): HTMLDivElement {
  if (!tip) {
    tip = document.createElement('div')
    tip.className = 'scloud-tooltip'
    document.body.appendChild(tip)
  }
  return tip
}

/** 隐藏气泡，并把暂存的 title 还原到目标元素 */
function hideTip(): void {
  window.clearTimeout(showTimer)
  showTimer = 0
  if (anchor) {
    const title = anchor.dataset.scloudTitle
    if (title !== undefined) {
      anchor.setAttribute('title', title)
      delete anchor.dataset.scloudTitle
    }
  }
  anchor = null
  tip?.classList.remove('scloud-tooltip--visible')
}

/** 显示气泡：测量定位，视口边缘自动翻转 */
function showTip(target: HTMLElement): void {
  const title = target.getAttribute('title')
  if (!title) {
    anchor = null
    return
  }
  // 暂存并移除 title，阻止原生气泡
  target.dataset.scloudTitle = title
  target.removeAttribute('title')

  const tipEl = ensureTip()
  tipEl.textContent = title

  // 定位：优先目标下方居中，底部放不下翻转到上方，水平方向夹在视口内
  const rect = target.getBoundingClientRect()
  const tw = tipEl.offsetWidth
  const th = tipEl.offsetHeight
  let x = rect.left + rect.width / 2 - tw / 2
  let y = rect.bottom + GAP
  if (y + th > window.innerHeight - EDGE) {
    const flipped = rect.top - th - GAP
    y = flipped >= EDGE ? flipped : Math.min(window.innerHeight - th - EDGE, rect.bottom + GAP)
  }
  x = Math.min(Math.max(x, EDGE), Math.max(EDGE, window.innerWidth - tw - EDGE))
  tipEl.style.left = `${Math.round(x)}px`
  tipEl.style.top = `${Math.round(y)}px`
  tipEl.classList.add('scloud-tooltip--visible')
}

function onPointerOver(e: PointerEvent): void {
  if (e.pointerType === 'touch') return
  const target = (e.target as Element | null)?.closest?.('[title]') as HTMLElement | null
  if (!target || !target.getAttribute('title')) return
  if (target === anchor) return // 同一元素内部移动（子元素间滑入滑出），保持当前状态
  hideTip()
  anchor = target
  showTimer = window.setTimeout(() => showTip(target), SHOW_DELAY)
}

function onPointerOut(e: PointerEvent): void {
  if (!anchor) return
  const related = e.relatedTarget as Node | null
  if (related && anchor.contains(related)) return // 仍悬停在当前元素内部
  hideTip()
}

/** 安装全局 tooltip（幂等，main.ts 调用一次） */
export function initGlobalTooltip(): void {
  if (installed || typeof document === 'undefined') return
  installed = true
  // capture：捕获内部滚动容器与子树的滚动/点击，及时收起
  document.addEventListener('pointerover', onPointerOver, true)
  document.addEventListener('pointerout', onPointerOut, true)
  document.addEventListener('pointerdown', hideTip, true)
  window.addEventListener('scroll', hideTip, true)
  window.addEventListener('resize', hideTip)
}
