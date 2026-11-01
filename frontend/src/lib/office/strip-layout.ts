/**
 * swd 画布"并排纸页"的几何计算（纯函数，无 import → 可直接单测）。
 *
 * 画布 = 连续 ProseMirror + CSS 多栏（column-width + column-fill: auto，栏高=一页
 * 正文高），"并排几页"完全由**容器宽度**决定：宽度够就并排，不够则横向溢出到
 * 滚动区。几何须满足：浏览器按 column-width 推出的栏数恰好等于目标页数，且每栏
 * 正文宽正好等于一页正文宽（否则正文与白纸页边距对不齐）。
 */

/** 一页的正文宽（= 纸张宽扣掉左右页边距） */
export function columnWidth(pageW: number, padL: number, padR: number): number {
  return Math.max(1, pageW - padL - padR)
}

/**
 * 多栏的栏间距：必须把**左右页边距折进**。
 * 栏间距只出现在两栏之间，若只取可见间隙，则第 k 栏正文起点会比第 k 页白纸的
 * 左内缩多出一个 padL，正文整体右移、与白纸错位。
 */
export function columnGap(pageGap: number, padL: number, padR: number): number {
  return pageGap + padL + padR
}

/** 纸带宽度 = cols 个页宽 + (cols-1) 个可见间隙，正好铺满（布局值，未缩放） */
export function stripWidth(cols: number, pageW: number, pageGap: number): number {
  const n = Math.max(1, Math.floor(cols))
  return n * pageW + (n - 1) * pageGap
}

/**
 * 视口中心当前对应的**纸带内视觉坐标**（缩放后 px）。
 *
 * 为什么要显式算居中偏移：滚动容器用 `safe center`，纸带装得下时居中、装不下时
 * 退化为靠左，而装得下时根本没有滚动（scroll 恒为 0），此时视口中心对应的是纸带
 * 中点而非 `scroll + 半宽`。不把偏移算进去，缩放补偿就会把内容推偏（"缩放往左跑"）。
 *
 * @param view   视口在该轴的尺寸（px，不随缩放变）
 * @param layout 纸带在该轴的布局尺寸（px，未缩放）
 * @param zoom   当前缩放
 * @param scroll 当前滚动量
 */
export function centerAnchor(
  view: number,
  layout: number,
  zoom: number,
  scroll: number,
): number {
  const strip = layout * zoom
  return scroll + view / 2 - (Math.max(view, strip) - strip) / 2
}

/**
 * 由"纸带内视觉坐标"反推应设的滚动量：`centerAnchor` 的逆运算。
 * 缩放后想保持视口中心指向同一内容点，就用它恢复。
 */
export function scrollForAnchor(
  view: number,
  layout: number,
  zoom: number,
  anchor: number,
): number {
  const strip = layout * zoom
  return anchor + (Math.max(view, strip) - strip) / 2 - view / 2
}
