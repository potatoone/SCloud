/**
 * 封面取色主题 — 从封面图像提取主色，生成完整色板并应用到面板 DOM。
 *
 * 核心流程：
 * 1. `extractThemeFromUrl`：异步加载封面图，缩小到 32×32 采样
 * 2. `extractTheme`：计算平均色（accent）+ 顶部亮度（topIsDark），生成全套 CSS 变量
 * 3. `applyTheme` / `resetTheme`：将 CSS 变量注入或移除面板 DOM
 * 4. `autoHeadColor`：不依赖取色开关，仅根据封面顶部亮度设置 head 前景色
 *
 * 设计原则：
 * - 所有颜色通过 `colorMix` 与 accent 混合，禁止纯 #000 / #fff
 * - head 独立采样封面顶部 25% 区域亮度
 * - on-cover 元素始终浅色（处于深色 scrim 遮罩上）
 * - 日间/夜间 + 深色/亮色封面四象限独立调色
 */
import { colorMix, rgbToRgba } from './color-utils'

/** 取色主题变量集合（对应面板 --music-* CSS 变量） */
export interface ExtractedTheme {
  accent: string
  onAccent: string
  onAccentHover: string
  accentContainer: string
  onAccentContainer: string
  playBtnBg: string
  activatedBg: string
  activatedFg: string
  onCover: string
  onHead: string
  scrimColor: string
  surface: string
  onSurface: string
  onSurfaceVariant: string
  outlineVariant: string
  surfaceContainer: string
  surfaceContainerHigh: string
}

/**
 * 从 ImageData 计算平均色 + 亮度，生成一套取色主题。
 *
 * 算法：
 * 1. 采样封面图像素，计算加权平均色（accent）
 * 2. 根据亮度决定 on-accent 方向（极浅/极深，带 accent 色调，禁止纯黑白）
 * 3. 夜间模式时 surface 混向深色，日间模式时 surface 混向浅色
 * 4. accent-container、surface 等色阶根据主题模式调整混合方向
 * 5. 所有颜色均为 accent 色调的混合，不使用纯 #ffffff / #000000
 */
export function extractTheme(img: ImageData, darkMode: boolean, topIsDark: boolean): ExtractedTheme {
  const data = img.data
  let r = 0, g = 0, b = 0, count = 0
  // 采样步长：每 4 个像素取 1 个（跳过 alpha 通道）
  const step = 16
  for (let i = 0; i < data.length; i += step) {
    r += data[i]
    g += data[i + 1]
    b += data[i + 2]
    count++
  }
  r = Math.round(r / count)
  g = Math.round(g / count)
  b = Math.round(b / count)

  // 计算感知亮度（Rec. 709）
  const luminance = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255
  const isDarkColor = luminance < 0.5

  const accent = `rgb(${r}, ${g}, ${b})`

  // 极浅色 & 极深色（带 accent 色调，禁止纯黑白）
  const nearWhite = colorMix('#ffffff', accent, 8)
  const nearBlack = colorMix('#000000', accent, 12)

  // on-accent：播放按钮默认图标色（浅色，与变浅的按钮背景形成柔和对比）
  const onAccent = colorMix(nearWhite, accent, 25)
  // on-accent-hover：播放按钮悬浮图标色（更浅，突出交互反馈）
  const onAccentHover = nearWhite

  // 日间模式：混向白；夜间模式：混向黑
  const mixTarget = darkMode ? nearBlack : nearWhite
  // accent-container：保持足够饱和度，同时与 on-accent-container 形成高对比
  // 日间亮色封面：accent 本身就浅，混向 nearBlack 加深（10%）增加饱和度
  // 日间深色封面：accent 偏深，混向 nearWhite 提亮（70%）使背景足够明亮
  // 夜间深色封面：accent 很暗，混向 nearWhite 提亮（35%）使列表项背景可见
  // 夜间亮色封面：accent 偏亮，混向 nearBlack 加深（30%）保持夜间感
  const accentContainerPct = darkMode
    ? (isDarkColor ? 35 : 30)
    : isDarkColor ? 70 : -10
  const accentContainerTarget = (darkMode && isDarkColor) || (!darkMode && isDarkColor)
    ? nearWhite
    : mixTarget
  const accentContainer = colorMix(accent, accentContainerTarget, accentContainerPct)
  // on-accent-container：取 accent 的反色方向（高对比），带色调
  // 夜间深色封面：背景已提亮为浅色，前景用深色形成高对比
  // 夜间亮色封面：背景已加深为暗色，前景用浅色
  const onAccentContainer = (darkMode && isDarkColor)
    ? nearBlack
    : (darkMode && !isDarkColor)
      ? nearWhite
      : isDarkColor ? nearBlack : nearWhite
  // play-btn-bg：播放按钮背景色
  // 日间亮色封面：accent 本身就浅，不混向白，直接用 accent（0%）
  // 日间深色封面：accent 偏深，混向 nearWhite 提亮（30%）
  // 夜间：混向 nearWhite 提亮（55%）
  const playBtnBg = colorMix(accent, nearWhite,
    darkMode ? 55 : isDarkColor ? 30 : 0
  )
  // on-head：封面顶部 head 区域的前景色（标题/关闭按钮）
  // 独立取色逻辑：head 浮于封面顶部，无 scrim 遮罩，需根据顶部区域亮度单独判断
  // 封面顶部深色 → 前景偏浅（nearWhite 混少量 accent）
  // 封面顶部浅色 → 前景偏深（nearBlack 混少量 accent，比例低保证足够深）
  const onHead = topIsDark
    ? colorMix(nearWhite, accent, 20)
    : colorMix(nearBlack, accent, 5)
  // activated-bg / activated-fg：取色激活态 badge 背景与前景
  // 日间：accent 混向 nearBlack 加深（20%），再用 rgba() 加 50% 透明度，配合 CSS backdrop-filter 毛玻璃
  // 夜间：与未激活态完全一致（透明背景、前景用 onHead 同色）
  const activatedAccent = colorMix(accent, nearBlack, 20)
  const activatedBg = darkMode
    ? 'transparent'
    : rgbToRgba(activatedAccent, 0.5)
  const activatedFg = darkMode ? onHead : nearWhite
  // on-cover：封面底部覆盖层上的文字/按钮前景色（title/ctrls/进度）
  // 底部有 scrim 遮罩压暗背景，始终使用浅色方向（带 accent 色调）
  // 不根据封面亮度反转方向，保证在遮罩上始终浅色可读
  const onCover = colorMix(nearWhite, accent, 15)
  // scrimColor：封面覆盖层渐变色，根据封面亮度决定遮罩方向
  // 封面深色 → 遮罩用 nearBlack（偏深，带 accent 色调）
  // 封面浅色 → 遮罩用 nearBlack（仍需压暗以保证浅色封面的文字可读性）
  // 无论深浅都用 nearBlack 方向，因为遮罩的目的是压暗封面下半部分
  const scrimColor = nearBlack

  // surface: 日间混向白（浅色背景），夜间混向黑（深色背景）
  // 比例进一步提高使背景更纯粹，文字对比度更高
  const surfacePct = darkMode ? 80 : 85
  const surface = colorMix(accent, mixTarget, surfacePct)
  const onSurface = darkMode ? nearWhite : nearBlack
  // on-surface-variant：与 surface 形成中等对比，用 accent 的深浅版本
  const onSurfaceVariant = colorMix(onSurface, accent, darkMode ? 20 : 25)
  const outlineVariant = colorMix(accent, mixTarget, darkMode ? 80 : 70)
  const surfaceContainer = colorMix(surface, mixTarget, darkMode ? -8 : 5)
  const surfaceContainerHigh = colorMix(surface, mixTarget, darkMode ? -14 : 10)

  return {
    accent,
    onAccent,
    onAccentHover,
    accentContainer,
    onAccentContainer,
    playBtnBg,
    activatedBg,
    activatedFg,
    onCover,
    onHead,
    scrimColor,
    surface,
    onSurface,
    onSurfaceVariant,
    outlineVariant,
    surfaceContainer,
    surfaceContainerHigh,
  }
}

/** 将取色主题应用到面板 DOM */
export function applyTheme(panel: HTMLElement, theme: ExtractedTheme): void {
  const s = panel.style
  s.setProperty('--music-accent', theme.accent)
  s.setProperty('--music-on-accent', theme.onAccent)
  s.setProperty('--music-on-accent-hover', theme.onAccentHover)
  s.setProperty('--music-accent-container', theme.accentContainer)
  s.setProperty('--music-on-accent-container', theme.onAccentContainer)
  s.setProperty('--music-play-btn-bg', theme.playBtnBg)
  // activated 变量：空值时不设置，使 CSS 回退到默认（未激活态样式）
  if (theme.activatedBg) s.setProperty('--music-activated-bg', theme.activatedBg)
  else s.removeProperty('--music-activated-bg')
  if (theme.activatedFg) s.setProperty('--music-activated-fg', theme.activatedFg)
  else s.removeProperty('--music-activated-fg')
  s.setProperty('--music-on-cover', theme.onCover)
  s.setProperty('--music-on-head', theme.onHead)
  s.setProperty('--music-scrim', theme.scrimColor)
  s.setProperty('--music-surface', theme.surface)
  s.setProperty('--music-on-surface', theme.onSurface)
  s.setProperty('--music-on-surface-variant', theme.onSurfaceVariant)
  s.setProperty('--music-outline-variant', theme.outlineVariant)
  s.setProperty('--music-surface-container', theme.surfaceContainer)
  s.setProperty('--music-surface-container-high', theme.surfaceContainerHigh)
}

/** 重置取色主题变量（恢复为 MD 默认色板） */
export function resetTheme(panel: HTMLElement): void {
  const s = panel.style
  s.removeProperty('--music-accent')
  s.removeProperty('--music-on-accent')
  s.removeProperty('--music-on-accent-hover')
  s.removeProperty('--music-accent-container')
  s.removeProperty('--music-on-accent-container')
  s.removeProperty('--music-play-btn-bg')
  s.removeProperty('--music-activated-bg')
  s.removeProperty('--music-activated-fg')
  s.removeProperty('--music-on-cover')
  s.removeProperty('--music-on-head')
  s.removeProperty('--music-scrim')
  s.removeProperty('--music-surface')
  s.removeProperty('--music-on-surface')
  s.removeProperty('--music-on-surface-variant')
  s.removeProperty('--music-outline-variant')
  s.removeProperty('--music-surface-container')
  s.removeProperty('--music-surface-container-high')
}

/**
 * 从图片 blob URL 异步提取主色主题。
 *
 * 使用 Canvas 2D 绘制缩小图后采样像素，回退到 null。
 * 独立采样封面顶部区域（上方 25%）计算亮度，用于 head 区域取色。
 */
export async function extractThemeFromUrl(url: string, darkMode: boolean): Promise<ExtractedTheme | null> {
  try {
    const img = new Image()
    img.crossOrigin = 'anonymous'
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve()
      img.onerror = () => reject(new Error('img load failed'))
      img.src = url
    })

    // 缩小到 32x32 采样
    const sampleSize = 32
    const canvas = document.createElement('canvas')
    canvas.width = sampleSize
    canvas.height = sampleSize
    const ctx = canvas.getContext('2d', { willReadFrequently: true })
    if (!ctx) return null
    ctx.drawImage(img, 0, 0, sampleSize, sampleSize)
    const imgData = ctx.getImageData(0, 0, sampleSize, sampleSize)

    // 独立采样封面顶部区域（上方 25%）计算亮度，用于 head 区域取色
    // head 浮于封面顶部，无 scrim 遮罩，需独立判断顶部亮度
    const topRegionHeight = Math.max(1, Math.floor(sampleSize * 0.25))
    const topData = ctx.getImageData(0, 0, sampleSize, topRegionHeight)
    let topR = 0, topG = 0, topB = 0, topCount = 0
    const topStep = 4 // 顶部区域较小，逐像素采样
    for (let i = 0; i < topData.data.length; i += topStep) {
      topR += topData.data[i]
      topG += topData.data[i + 1]
      topB += topData.data[i + 2]
      topCount++
    }
    const topLuminance = (0.2126 * (topR / topCount) + 0.7152 * (topG / topCount) + 0.0722 * (topB / topCount)) / 255
    const topIsDark = topLuminance < 0.5

    return extractTheme(imgData, darkMode, topIsDark)
  } catch {
    return null
  }
}

/**
 * 自动检测封面顶部亮度，仅设置 head 前景色（不依赖取色开关）。
 * 即使未开启取色，有封面时 head 也需根据封面背景自动反色。
 */
export async function autoHeadColor(panel: HTMLElement, coverUrl: string): Promise<void> {
  try {
    const img = new Image()
    img.crossOrigin = 'anonymous'
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve()
      img.onerror = () => reject(new Error('img load failed'))
      img.src = coverUrl
    })
    const sampleSize = 32
    const canvas = document.createElement('canvas')
    canvas.width = sampleSize
    canvas.height = sampleSize
    const ctx = canvas.getContext('2d', { willReadFrequently: true })
    if (!ctx) return
    ctx.drawImage(img, 0, 0, sampleSize, sampleSize)
    const topH = Math.max(1, Math.floor(sampleSize * 0.25))
    const topData = ctx.getImageData(0, 0, sampleSize, topH)
    let tr = 0, tg = 0, tb = 0, cnt = 0
    for (let i = 0; i < topData.data.length; i += 4) {
      tr += topData.data[i]
      tg += topData.data[i + 1]
      tb += topData.data[i + 2]
      cnt++
    }
    const lum = (0.2126 * (tr / cnt) + 0.7152 * (tg / cnt) + 0.0722 * (tb / cnt)) / 255
    const topIsDark = lum < 0.5
    const accent = `rgb(${Math.round(tr / cnt)}, ${Math.round(tg / cnt)}, ${Math.round(tb / cnt)})`
    const nearWhite = colorMix('#ffffff', accent, 8)
    const nearBlack = colorMix('#000000', accent, 12)
    const onHead = topIsDark
      ? colorMix(nearWhite, accent, 20)
      : colorMix(nearBlack, accent, 5)
    if (panel.isConnected) panel.style.setProperty('--music-on-head', onHead)
  } catch { /* ignore */ }
}
