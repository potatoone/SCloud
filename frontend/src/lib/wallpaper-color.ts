/**
 * Wallpaper Color Extraction — 壁纸取色。
 *
 * 算法流程：
 * 1. 将壁纸缩放到 64×64 画布，读取像素数据
 * 2. Median Cut 量化 → 8 个色彩桶，每桶计算均值与占比
 * 3. 过滤低饱和/极端亮度色，保留有色彩意义的像素
 * 4. 比例加权圆形均值 → 主色相 (Hue)
 * 5. 返回最接近的预制种子色（交给 DynamicScheme 生成完整色阶）
 *
 * 依赖 lib/theme.ts 的 HSL 转换与预制色板。
 */
import { hexToHsl, findClosestPresetByHue, type ThemePreset } from '@/lib/theme'

// ============================================================
// 类型定义
// ============================================================

/** 提取出的色彩（十六进制 + 占比） */
export interface ExtractedColor {
  hex: string
  /** 在图像中的占比 0-1 */
  proportion: number
}

// ============================================================
// 图像加载（处理 CORS）
// ============================================================

/** 是否为同源 URL（相对路径按当前页面解析） */
function isSameOrigin(url: string): boolean {
  try {
    return new URL(url, window.location.href).origin === window.location.origin
  } catch {
    return false
  }
}

/**
 * 加载图像为 HTMLImageElement。
 *
 * 仅允许同源图片：
 * - 跨域图片若未授权 CORS，画布会被污染（getImageData 抛 SecurityError）而无法取色；
 * - 此前用第三方 CORS 代理（allorigins / corsproxy）加载会把壁纸 URL
 *   （可能含内网地址或带票据的下载链接）泄露给第三方，故移除，且不引入外部依赖。
 *
 * 跨域或加载失败时直接抛错，由调用方降级为默认色 / 静默处理。
 */
async function loadImage(url: string): Promise<HTMLImageElement> {
  if (!isSameOrigin(url)) {
    throw new Error('壁纸取色仅支持同源图片，跨域已降级为默认色')
  }
  const img = new Image()
  img.src = url
  await img.decode()
  return img
}

// ============================================================
// Median Cut 量化
// ============================================================

type RGB = [number, number, number]

interface ColorBucket {
  pixels: RGB[]
}

/**
 * Median Cut 色彩量化。
 *
 * 每次找到 R/G/B 范围最大的通道，按该通道排序后从中位数处分裂。
 * depth=3 → 2³=8 个色彩桶。
 */
function medianCut(pixels: RGB[], depth: number): ColorBucket[] {
  if (depth === 0 || pixels.length === 0) return [{ pixels }]

  // 找范围最大的通道
  let minR = 255, maxR = 0, minG = 255, maxG = 0, minB = 255, maxB = 0
  for (const [r, g, b] of pixels) {
    if (r < minR) minR = r; if (r > maxR) maxR = r
    if (g < minG) minG = g; if (g > maxG) maxG = g
    if (b < minB) minB = b; if (b > maxB) maxB = b
  }
  const rangeR = maxR - minR
  const rangeG = maxG - minG
  const rangeB = maxB - minB

  let channel: 0 | 1 | 2
  if (rangeR >= rangeG && rangeR >= rangeB) channel = 0
  else if (rangeG >= rangeB) channel = 1
  else channel = 2

  // 按该通道排序，从中位数处分裂
  pixels.sort((a, b) => a[channel] - b[channel])
  const mid = Math.floor(pixels.length / 2)

  return [
    ...medianCut(pixels.slice(0, mid), depth - 1),
    ...medianCut(pixels.slice(mid), depth - 1),
  ]
}

/** 将像素桶转为提取色（均值 + 占比） */
function bucketToColor(bucket: ColorBucket, totalPixels: number): ExtractedColor {
  let r = 0, g = 0, b = 0
  for (const [pr, pg, pb] of bucket.pixels) { r += pr; g += pg; b += pb }
  const n = bucket.pixels.length
  const toHex = (c: number) => Math.round(c / n).toString(16).padStart(2, '0')
  return {
    hex: `#${toHex(r)}${toHex(g)}${toHex(b)}`,
    proportion: n / totalPixels,
  }
}

// ============================================================
// 壁纸取色主函数
// ============================================================

/**
 * 从壁纸图片提取主色调列表。
 *
 * @param url 壁纸图片 URL
 * @param sampleSize 缩放采样尺寸（默认 64×64）
 * @returns 按占比降序排列的色彩列表
 */
export async function extractWallpaperColors(
  url: string,
  sampleSize = 64,
): Promise<ExtractedColor[]> {
  const img = await loadImage(url)

  // 绘制到小画布
  const canvas = document.createElement('canvas')
  canvas.width = sampleSize
  canvas.height = sampleSize
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('画布不支持')
  ctx.drawImage(img, 0, 0, sampleSize, sampleSize)

  // 读取像素
  const imageData = ctx.getImageData(0, 0, sampleSize, sampleSize)
  const pixels: RGB[] = []
  for (let i = 0; i < imageData.data.length; i += 4) {
    const a = imageData.data[i + 3]
    if (a < 128) continue // 跳过透明像素
    pixels.push([imageData.data[i], imageData.data[i + 1], imageData.data[i + 2]])
  }

  if (pixels.length === 0) throw new Error('图像无有效像素')

  // Median Cut 量化 → 8 桶
  const buckets = medianCut(pixels, 3)
  const totalPixels = pixels.length
  const colors = buckets
    .map((b) => bucketToColor(b, totalPixels))
    .sort((a, b) => b.proportion - a.proportion)

  return colors
}

/**
 * 加载壁纸图片（处理 CORS），供按图标区域逐个采样亮度使用。
 */
export async function loadWallpaperImage(url: string): Promise<HTMLImageElement> {
  return loadImage(url)
}

/**
 * 计算图片指定区域（图片像素坐标）的平均相对亮度（0-1）。
 * >0.6 视为亮色区域，用于切换单个图标的明暗配色。
 */
export function regionLuminance(
  img: HTMLImageElement,
  sx: number, sy: number, sw: number, sh: number,
): number {
  const size = 8
  const canvas = document.createElement('canvas')
  canvas.width = size
  canvas.height = size
  const ctx = canvas.getContext('2d')
  if (!ctx || sw <= 0 || sh <= 0) return 0
  ctx.drawImage(img, sx, sy, sw, sh, 0, 0, size, size)
  const data = ctx.getImageData(0, 0, size, size).data
  let sum = 0
  let count = 0
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] < 128) continue
    sum += (0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2]) / 255
    count++
  }
  return count === 0 ? 0 : sum / count
}

// ============================================================
// 比例加权色相提取 → 匹配预制种子色
// ============================================================

/**
 * 从提取色列表计算加权圆形均值色相，匹配最接近的预制种子色。
 *
 * 算法：
 * 1. 过滤低饱和/极端亮度色，保留有色彩意义的像素
 * 2. 按占比加权圆形均值计算主色相 (Hue)
 * 3. 匹配最接近的预制种子色（交给 DynamicScheme 生成完整色阶）
 *
 * @param colors 从壁纸提取的色彩列表
 * @returns 最接近的预制种子色
 */
export function matchClosestPreset(colors: ExtractedColor[]): ThemePreset {
  // 过滤：保留有色彩意义的颜色（饱和度 > 12%，亮度 8-92%）
  const vibrant = colors.filter((c) => {
    const [, s, l] = hexToHsl(c.hex)
    return s > 12 && l > 8 && l < 92
  })
  const pool = vibrant.length > 0 ? vibrant : colors

  // 比例加权圆形均值
  let sumSin = 0, sumCos = 0, totalWeight = 0
  for (const c of pool) {
    const [h] = hexToHsl(c.hex)
    const weight = c.proportion
    const rad = (h * Math.PI) / 180
    sumSin += Math.sin(rad) * weight
    sumCos += Math.cos(rad) * weight
    totalWeight += weight
  }

  // 回退：无有效数据时用默认紫罗兰色相
  if (totalWeight === 0) {
    return findClosestPresetByHue(256) // 紫罗兰色相
  }

  // 主色相（加权圆形均值）
  const avgH = (Math.atan2(sumSin, sumCos) * 180) / Math.PI
  const hue = (avgH + 360) % 360

  // 匹配最接近的预制种子色
  return findClosestPresetByHue(hue)
}

/**
 * 便捷方法：从壁纸 URL 提取色彩并匹配预制种子色。
 * @returns 最接近的预制种子色
 */
export async function extractWallpaperPalette(url: string): Promise<ThemePreset> {
  const colors = await extractWallpaperColors(url)
  return matchClosestPreset(colors)
}

/**
 * 从纯色壁纸颜色匹配最接近的预制种子色。
 * 纯色没有占比与多色加权，直接取其色相即可。
 */
export function paletteFromSolidColor(hex: string): ThemePreset {
  const [h] = hexToHsl(hex)
  return findClosestPresetByHue(h)
}
