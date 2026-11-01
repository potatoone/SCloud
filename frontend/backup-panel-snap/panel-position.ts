/**
 * 音乐面板定位计算 — 与上传面板（upload-ball.ts）保持一致的定位逻辑与贴边方式。
 *
 * 根据状态栏位置（top/bottom/left/right）和按钮视口坐标，
 * 计算面板展开后的 fixed 定位（left/top）与 transform-origin（动画起点方向）：
 * - 与状态栏保持 gap=8 的间距（四方向对称翻转 + clamp 到安全区）
 * - 贴边由调用方在展开动画结束后用 snapPanelEdges 把四边吸附到设备像素网格
 */
import { ui } from '@/stores/ui-store'

/**
 * 根据按钮位置和状态栏方向计算面板定位与动画方向。
 *
 * 面板起始为 32×32 圆点，精确定位在按钮位置；展开后 left/top
 * 保持不变，通过 transform-origin 决定从哪一侧长出。
 *
 * @param r       按钮的视口坐标
 * @param panelW  展开后面板宽度
 * @param panelH  展开后面板高度
 * @returns left/top（fixed 定位）+ transform-origin
 */
export function calcPanelPos(r: DOMRect, panelW: number, panelH: number): {
  left: number; top: number; origin: string
} {
  const pos = ui.topbarPos
  const gap = 8
  const edgeM = 8
  const topbarH = 56

  // 四个方向的不可用边距：状态栏方向 = topbarH，其余 = edgeM
  // 沉浸模式与边框模式一致：屏幕边框作为不可用边距（不远离不覆盖）
  const frameT = pos === 'top' ? topbarH : edgeM
  const frameB = pos === 'bottom' ? topbarH : edgeM
  const frameL = pos === 'left' ? topbarH : edgeM
  const frameR = pos === 'right' ? topbarH : edgeM

  if (pos === 'top') {
    const below = window.innerHeight - r.bottom >= panelH + gap
    if (below) {
      const left = Math.max(frameL, Math.min(r.left, window.innerWidth - panelW - frameR))
      const top = r.bottom + gap
      return { left, top, origin: 'top center' }
    }
    const left = Math.max(frameL, Math.min(r.left, window.innerWidth - panelW - frameR))
    const top = Math.max(frameT, r.top - panelH - gap)
    return { left, top, origin: 'bottom center' }
  }

  if (pos === 'bottom') {
    const above = r.top >= panelH + gap
    if (above) {
      const left = Math.max(frameL, Math.min(r.left, window.innerWidth - panelW - frameR))
      const top = Math.max(frameT, r.top - panelH - gap)
      return { left, top, origin: 'bottom center' }
    }
    const left = Math.max(frameL, Math.min(r.left, window.innerWidth - panelW - frameR))
    const top = r.bottom + gap
    return { left, top, origin: 'top center' }
  }

  if (pos === 'left') {
    const rightSpace = window.innerWidth - r.right
    const toRight = rightSpace >= panelW + gap
    if (toRight) {
      const left = r.right + gap
      const top = Math.max(frameT, Math.min(r.top, window.innerHeight - panelH - frameB))
      return { left, top, origin: 'left center' }
    }
    const left = Math.max(frameL, r.left - panelW - gap)
    const top = Math.max(frameT, Math.min(r.top, window.innerHeight - panelH - frameB))
    return { left, top, origin: 'right center' }
  }

  // pos === 'right'
  const leftSpace = r.left
  const toLeft = leftSpace >= panelW + gap
  if (toLeft) {
    const left = r.left - panelW - gap
    const top = Math.max(frameT, Math.min(r.top, window.innerHeight - panelH - frameB))
    return { left, top, origin: 'right center' }
  }
  const left = r.right + gap
  const top = Math.max(frameT, Math.min(r.top, window.innerHeight - panelH - frameB))
  return { left, top, origin: 'left center' }
}

/**
 * 计算面板 32×32 起始圆点应所在的 fixed 坐标，
 * 使圆点精确覆盖按钮位置（从按钮位置弹出）。
 */
export function calcDotPos(r: DOMRect): { left: number; top: number } {
  const btnSize = 32
  // 圆点要覆盖按钮中心，圆点左上角 = 按钮中心 - btnSize/2
  const cx = r.left + r.width / 2
  const cy = r.top + r.height / 2
  return { left: cx - btnSize / 2, top: cy - btnSize / 2 }
}

// 贴合边对齐状态栏边缘：已下沉到共享的像素吸附模块（上传面板也要用同一套贴边逻辑）
export { snapPanelToTopbar } from '@/lib/pixel-snap'


