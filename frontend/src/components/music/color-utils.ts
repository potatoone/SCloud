/**
 * 颜色混合工具 — srgb 空间颜色运算，禁止纯黑白，带 accent 色调。
 *
 * - `colorMix`：线性插值混合两色（正向混向 target，负向混向 target 反色）
 * - `parseRgb`：解析 `rgb()` / `#hex` 格式为 {r,g,b}
 * - `rgbToRgba`：将 `rgb()` 转为带 alpha 的 `rgba()`
 */

/** RGB 三通道值 */
export interface Rgb { r: number; g: number; b: number }

/**
 * srgb 空间颜色混合。
 * @param base    基础色（rgb() 或 #hex）
 * @param target  目标色（rgb() 或 #hex）
 * @param percent 混合比例：>0 混向 target，<0 混向 target 反色
 * @returns `rgb(r, g, b)` 格式字符串
 */
export function colorMix(base: string, target: string, percent: number): string {
  const b = parseRgb(base)
  const t = parseRgb(target)
  const p = percent / 100
  const r = Math.round(b.r + (t.r - b.r) * p)
  const g = Math.round(b.g + (t.g - b.g) * p)
  const bl = Math.round(b.b + (t.b - b.b) * p)
  return `rgb(${r}, ${g}, ${bl})`
}

/** 将 `rgb()` 字符串转为带 alpha 通道的 `rgba()` */
export function rgbToRgba(rgb: string, alpha: number): string {
  const c = parseRgb(rgb)
  return `rgba(${c.r}, ${c.g}, ${c.b}, ${alpha})`
}

/**
 * 解析颜色字符串为 {r,g,b}。
 * 支持 `#hex`、`rgb(r, g, b)` 格式，无法解析时返回中灰 {128,128,128}。
 */
export function parseRgb(color: string): Rgb {
  const hexMatch = color.match(/^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i)
  if (hexMatch) {
    return {
      r: parseInt(hexMatch[1], 16),
      g: parseInt(hexMatch[2], 16),
      b: parseInt(hexMatch[3], 16),
    }
  }
  const rgbMatch = color.match(/rgb\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/i)
  if (rgbMatch) {
    return {
      r: parseInt(rgbMatch[1]),
      g: parseInt(rgbMatch[2]),
      b: parseInt(rgbMatch[3]),
    }
  }
  return { r: 128, g: 128, b: 128 }
}
