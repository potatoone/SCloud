/**
 * swd 纸带几何的算式回归（纯函数，无需浏览器）。
 *
 * 这几个公式直接决定"并排页是否与白纸对齐"，算错就是正文整体错位：
 * - `columnWidth`：栏宽必须正好等于一页正文宽（页宽扣掉左右页边距）；
 * - `columnGap`：栏间距必须把**页边距折进**去，否则第 k 栏正文起点比第 k 页白纸的
 *   左内缩多出一个 padL（栏间距只出现在栏之间，页边距不在）；
 * - `stripWidth`：纸带宽度 = N 页宽 + (N-1) 间隙，正好铺满、右边不留残白。
 *
 * CSS 侧用 `column-width` 让浏览器自行推导栏数，故本组断言同时锁住"推导结果
 * 恰好等于目标页数"：栏数 = floor((内容宽 + 栏间距) / (栏宽 + 栏间距))。
 *
 * @see frontend/src/lib/office/strip-layout.ts
 */
import { describe, expect, it } from 'vitest'

import {
  centerAnchor,
  columnGap,
  columnWidth,
  scrollForAnchor,
  stripWidth,
} from '@/lib/office/strip-layout'

/** A4 纵向默认（见 page-model.ts） */
const A4_W = 794
const PAD = 120
const GAP = 28

/** 浏览器按 column-width 推导出的栏数（CSS 多栏 Level 1 的计算式） */
function derivedCols(stripW: number, colW: number, gap: number): number {
  const contentW = stripW - 2 * PAD
  return Math.floor((contentW + gap) / (colW + gap))
}

describe('swd 纸带几何', () => {
  it('栏宽 = 页宽扣掉左右页边距', () => {
    expect(columnWidth(A4_W, PAD, PAD)).toBe(A4_W - 2 * PAD)
    // 左右页边距不等时照样成立
    expect(columnWidth(A4_W, 96, 144)).toBe(A4_W - 240)
    // 极小纸张不出现 0 / 负栏宽
    expect(columnWidth(100, 80, 80)).toBe(1)
  })

  it('栏间距 = 可见间隙 + 左右页边距（把页边距折进栏间距）', () => {
    expect(columnGap(GAP, PAD, PAD)).toBe(GAP + 2 * PAD)
  })

  it('纸带宽度：N 页宽 + (N-1) 间隙，右边不留残白', () => {
    expect(stripWidth(1, A4_W, GAP)).toBe(A4_W)
    expect(stripWidth(2, A4_W, GAP)).toBe(2 * A4_W + GAP)
    // 列数下限为 1
    expect(stripWidth(0, A4_W, GAP)).toBe(A4_W)
  })

  it('浏览器推导出的栏数恰好等于目标页数，且每栏正文宽正好等于一页正文宽', () => {
    const colW = columnWidth(A4_W, PAD, PAD)
    const gap = columnGap(GAP, PAD, PAD)
    for (const cols of [1, 2, 3, 5]) {
      const strip = stripWidth(cols, A4_W, GAP)
      expect(derivedCols(strip, colW, gap)).toBe(cols)
      const used = (strip - 2 * PAD - (cols - 1) * gap) / cols
      expect(used).toBeCloseTo(colW, 6)
    }
  })

  it('第 k 页正文起点正好落在第 k 页白纸内缩一个左页边距处（否则正文与白纸错位）', () => {
    const colW = columnWidth(A4_W, PAD, PAD)
    const gap = columnGap(GAP, PAD, PAD)
    for (const cols of [1, 2, 4]) {
      for (let k = 0; k < cols; k++) {
        const textLeft = PAD + k * (colW + gap)
        const bandLeft = k * (A4_W + GAP)
        expect(textLeft - bandLeft).toBe(PAD)
      }
    }
  })

  it('白纸底纹周期 = 页宽 + 页间隙（纸带比周期窄，故必须 repeat-x 才能覆盖溢出页）', () => {
    expect(stripWidth(1, A4_W, GAP)).toBeLessThan(A4_W + GAP)
    expect(stripWidth(2, A4_W, GAP)).toBeLessThan(2 * (A4_W + GAP))
  })
})

describe('swd 缩放重锚（视口中心不变量）', () => {
  const VIEW = 1000 // 视口宽
  const STRIP = 794 // 单页纸带布局宽

  /** 模拟一次缩放：返回补偿后应设的 scroll（不夹紧，交给浏览器） */
  function reanchor(
    view: number,
    layout: number,
    from: number,
    to: number,
    scroll: number,
  ): number {
    const k = to / from
    return scrollForAnchor(view, layout, to, centerAnchor(view, layout, from, scroll) * k)
  }

  it('纸带装得下（居中、无滚动）时锚点就是纸带中点', () => {
    // 50% 时纸带 397px < 视口 1000px → 居中，scroll 恒 0
    const a = centerAnchor(VIEW, STRIP, 0.5, 0)
    expect(a).toBeCloseTo(STRIP * 0.5 * 0.5, 6)
    expect(a).toBeCloseTo(198.5, 6)
  })

  it('纸带装不下（靠左有滚动）时锚点 = 滚动 + 半视口', () => {
    // 150% 时纸带 1191px > 1000px → 靠左，无居中偏移
    const a = centerAnchor(VIEW, STRIP, 1.5, 100)
    expect(a).toBeCloseTo(100 + VIEW / 2, 6)
  })

  it('缩放前后视口中心指向纸带内同一相对位置（不变量成立）', () => {
    for (const [from, to] of [
      [0.5, 1],
      [1, 0.5],
      [0.5, 1.5],
      [1, 1.5],
      [1.5, 0.5],
    ] as const) {
      for (const scroll of [0, 80, 200]) {
        // 缩放后：视口中心对应的纸带内坐标应等于「缩放前 × k」
        const before = centerAnchor(VIEW, STRIP, from, scroll)
        const after = centerAnchor(VIEW, STRIP, to, reanchor(VIEW, STRIP, from, to, scroll))
        expect(after).toBeCloseTo(before * (to / from), 6)
      }
    }
  })

  it('跨过"装得下 / 装不下"临界点不产生跳变（这正是"缩放往左跑"的成因）', () => {
    // 临界点：纸带视觉宽 == 视口宽（1000/794 ≈ 1.2596）。逐步放大跨过它，
    // 每步把上一步的滚动量带下去（真实交互就是这样连续缩放的）。
    let scroll = 0
    for (let z = 1.05; z <= 1.45; z += 0.05) {
      const prev = z - 0.05
      scroll = reanchor(VIEW, STRIP, prev, z, scroll)
      // 无论是否装得下，视口中心始终落在纸带中点
      expect(centerAnchor(VIEW, STRIP, z, scroll)).toBeCloseTo(STRIP * z * 0.5, 6)
    }
    // 越过后确实产生了滚动（说明真的跨过了临界点，而不是一直在居中区间）
    expect(scroll).toBeGreaterThan(0)
  })

  it('scrollForAnchor 是 centerAnchor 的逆运算', () => {
    for (const view of [600, 1000, 2000]) {
      for (const layout of [794, 1616]) {
        for (const zoom of [0.25, 0.5, 1, 2]) {
          for (const scroll of [0, 50, 300]) {
            const a = centerAnchor(view, layout, zoom, scroll)
            expect(scrollForAnchor(view, layout, zoom, a)).toBeCloseTo(scroll, 6)
          }
        }
      }
    }
  })
})
