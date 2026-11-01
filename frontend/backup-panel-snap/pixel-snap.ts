import { ui } from '@/stores/ui-store'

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

/**
 * 贴合边精确对齐状态栏边缘 — 展开/换边收尾的最后一步。
 *
 * 为什么需要：snapPanelEdges 只是把面板四条边各自 round 到设备像素网格，
 * 无法保证"面板贴合边"与"状态栏朝向边"落在同一物理像素上。
 * calcPanelPos 用「胶囊 rect + gap」间接推导贴合位置，依赖"胶囊在状态栏内
 * 恰好内缩 gap"这一巧合；非整数 DPR（Windows 125%/150%/175%）或状态栏
 * 尺寸变化时该推导与实际边缘相差 0.x 物理像素，表现为贴合处一条可见细缝。
 *
 * 做法：按停靠方向把面板贴合边直接对齐到状态栏边缘，并越过 1 物理像素
 * （overlap = 1/dpr），任意缩放级别下都零缝隙；另一轴（对齐轴）保持不动。
 * 必须在 snapPanelEdges 之后调用 —— 网格 round 会重新算出 0.xpx 的缝。
 */
export function snapPanelToTopbar(panel: HTMLElement): void {
  const bar = document.querySelector<HTMLElement>('.scloud-topbar')
  if (!bar) return
  const p = panel.getBoundingClientRect()
  if (p.width === 0 || p.height === 0) return
  const b = bar.getBoundingClientRect()
  const dpr = window.devicePixelRatio || 1
  const snap = (v: number): number => Math.round(v * dpr) / dpr
  // 越过 1 物理像素：消除边缘抗锯齿在贴合处产生的 0.xpx 细缝
  const over = snap(1 / dpr)

  switch (ui.topbarPos) {
    case 'top':
      // 面板顶边贴状态栏底边
      panel.style.top = `${snap(b.bottom) - over}px`
      break
    case 'bottom':
      // 面板底边贴状态栏顶边
      panel.style.top = `${snap(b.top) - snap(p.height) + over}px`
      break
    case 'left':
      // 面板左边贴状态栏右边
      panel.style.left = `${snap(b.right) - over}px`
      break
    case 'right':
      // 面板右边贴状态栏左边
      panel.style.left = `${snap(b.left) - snap(p.width) + over}px`
      break
  }
}
