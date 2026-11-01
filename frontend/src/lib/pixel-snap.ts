/**
 * 面板像素吸附 — 把 fixed 元素的四条边吸附到设备像素网格。
 *
 * 缝隙来源：非整数 DPR（Windows 125%/150% 缩放）下，整数 CSS px 坐标
 * 仍可能落在半个物理像素上（如 57px × 1.25 = 71.25），边缘抗锯齿后与
 * 相邻元素/屏幕边缘之间出现 0.xpx 细缝。
 *
 * 规则：每条边 round 到最近的设备像素边界（edge' = round(edge × dpr) / dpr），
 * 再由四条边反推 left/top/width/height 回写。
 *
 * 迭代收敛：max-width / min() 等 CSS 约束可能把回写后的尺寸重新钳制出
 * 小数，最多重测若干轮直到几何稳定（零写入）。
 */
export function snapPanelEdges(el: HTMLElement, rounds = 4): void {
  const dpr = window.devicePixelRatio || 1
  const snap = (v: number): number => Math.round(v * dpr) / dpr

  for (let i = 0; i < rounds; i++) {
    const r = el.getBoundingClientRect()
    // 布局未就绪（display:none 等）时跳过
    if (r.width === 0 || r.height === 0) return

    const left = snap(r.left)
    const top = snap(r.top)
    const width = snap(r.right) - left
    const height = snap(r.bottom) - top

    const s = el.style
    let changed = false
    const set = (prop: 'left' | 'top' | 'width' | 'height', val: number) => {
      const v = `${val}px`
      if (s[prop] !== v) {
        s[prop] = v
        changed = true
      }
    }
    set('left', left)
    set('top', top)
    set('width', width)
    set('height', height)

    // 一轮零写入 = 四条边已全部落在设备像素网格上
    if (!changed) return
  }
}
