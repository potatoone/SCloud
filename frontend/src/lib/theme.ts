/**
 * Dynamic Theme Engine — 基于 Google Material Color Utilities。
 *
 * 直接使用 Google 官方 HCT 色彩空间 + DynamicScheme 引擎，
 * 从任意种子色实时生成完整 M3 色阶（所有角色 × 明暗两套）。
 *
 * @material/material-color-utilities
 *   - HctSolver: HCT → ARGB 求解器（感知均匀色彩空间）
 *   - TonalPalette: 固定 hue/chroma，按 tone 0-100 生成色阶
 *   - SchemeTonalSpot: M3 标准配色方案（primary/secondary/tertiary/surface 等）
 *   - hexFromArgb / argbFromHex: ARGB ↔ #RRGGBB 转换
 */
import {
  Hct,
  SchemeTonalSpot,
  hexFromArgb,
  argbFromHex,
} from '@material/material-color-utilities'

// ============================================================
// 类型定义
// ============================================================

/** 预制主题配色（种子色 + 名称） */
export interface ThemePreset {
  /**
   * 主题名的 i18n key（如 'theme.preset.violet'）。
   * 存 key 而不存文案：语言切换后由渲染层 t() 现取，无需重建常量表。
   */
  nameKey: string
  primary: string
  secondary: string
}

/**
 * 7 套预制色板（种子色）。
 * DynamicScheme 引擎会从种子色生成完整 M3 色阶。
 */
export const PRESET_COLORS: ThemePreset[] = [
  { nameKey: 'theme.preset.violet', primary: '#6750A4', secondary: '#625B71' },
  { nameKey: 'theme.preset.amber', primary: '#8B7355', secondary: '#7A6F5B' },
  { nameKey: 'theme.preset.ocean', primary: '#0061A4', secondary: '#4A6276' },
  { nameKey: 'theme.preset.forest', primary: '#006E1C', secondary: '#4F6259' },
  { nameKey: 'theme.preset.sunset', primary: '#8C4A00', secondary: '#7A5330' },
  { nameKey: 'theme.preset.rose', primary: '#984060', secondary: '#7A5564' },
  { nameKey: 'theme.preset.pine', primary: '#00696D', secondary: '#4A6366' },
]

/** 默认种子色（紫罗兰） */
export const DEFAULT_SEED = '#6750A4'

// ============================================================
// HSL 转换（仅用于壁纸取色的色相匹配）
// ============================================================

type HSL = [number, number, number]

export function hexToHsl(hex: string): HSL {
  const r = parseInt(hex.slice(1, 3), 16) / 255
  const g = parseInt(hex.slice(3, 5), 16) / 255
  const b = parseInt(hex.slice(5, 7), 16) / 255
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  const d = max - min
  let h = 0, s = 0
  const l = (max + min) / 2
  if (d !== 0) {
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min)
    switch (max) {
      case r: h = ((g - b) / d + (g < b ? 6 : 0)) / 6; break
      case g: h = ((b - r) / d + 2) / 6; break
      case b: h = ((r - g) / d + 4) / 6; break
    }
  }
  return [h * 360, s * 100, l * 100]
}

// ============================================================
// DynamicScheme — 从种子色生成完整 M3 色阶
// ============================================================

/**
 * 从种子色生成完整 M3 色阶并应用到 CSS 变量。
 *
 * 使用 Google 官方 SchemeTonalSpot 方案：
 * - HCT 色彩空间保证感知均匀
 * - TonalPalette 按 tone 0-100 精确生成每个角色
 * - 明暗模式分别生成
 *
 * @param root    DOM 根元素
 * @param seedHex 种子色（#RRGGBB）
 * @param theme   'light' | 'dark'
 */
export function applyDynamicColors(
  root: HTMLElement,
  seedHex: string,
  theme: 'light' | 'dark',
): void {
  const isDark = theme === 'dark'
  const sourceColor = Hct.fromInt(argbFromHex(seedHex))
  const scheme = new SchemeTonalSpot(sourceColor, isDark, 0.0)

  // M3 色彩角色 → CSS 变量名映射
  const roles: Record<string, number> = {
    'primary': scheme.primary,
    'on-primary': scheme.onPrimary,
    'primary-container': scheme.primaryContainer,
    'on-primary-container': scheme.onPrimaryContainer,
    'primary-fixed': scheme.primaryFixed,
    'primary-fixed-dim': scheme.primaryFixedDim,
    'on-primary-fixed': scheme.onPrimaryFixed,
    'on-primary-fixed-variant': scheme.onPrimaryFixedVariant,

    'secondary': scheme.secondary,
    'on-secondary': scheme.onSecondary,
    'secondary-container': scheme.secondaryContainer,
    'on-secondary-container': scheme.onSecondaryContainer,
    'secondary-fixed': scheme.secondaryFixed,
    'secondary-fixed-dim': scheme.secondaryFixedDim,
    'on-secondary-fixed': scheme.onSecondaryFixed,
    'on-secondary-fixed-variant': scheme.onSecondaryFixedVariant,

    'tertiary': scheme.tertiary,
    'on-tertiary': scheme.onTertiary,
    'tertiary-container': scheme.tertiaryContainer,
    'on-tertiary-container': scheme.onTertiaryContainer,
    'tertiary-fixed': scheme.tertiaryFixed,
    'tertiary-fixed-dim': scheme.tertiaryFixedDim,
    'on-tertiary-fixed': scheme.onTertiaryFixed,
    'on-tertiary-fixed-variant': scheme.onTertiaryFixedVariant,

    'error': scheme.error,
    'on-error': scheme.onError,
    'error-container': scheme.errorContainer,
    'on-error-container': scheme.onErrorContainer,

    'background': scheme.background,
    'on-background': scheme.onBackground,
    'surface': scheme.surface,
    'on-surface': scheme.onSurface,
    'surface-dim': scheme.surfaceDim,
    'surface-bright': scheme.surfaceBright,
    'surface-container-lowest': scheme.surfaceContainerLowest,
    'surface-container-low': scheme.surfaceContainerLow,
    'surface-container': scheme.surfaceContainer,
    'surface-container-high': scheme.surfaceContainerHigh,
    'surface-container-highest': scheme.surfaceContainerHighest,

    'surface-variant': scheme.surfaceVariant,
    'on-surface-variant': scheme.onSurfaceVariant,
    'outline': scheme.outline,
    'outline-variant': scheme.outlineVariant,

    'inverse-surface': scheme.inverseSurface,
    'inverse-on-surface': scheme.inverseOnSurface,
    'inverse-primary': scheme.inversePrimary,

    'shadow': scheme.shadow,
    'scrim': scheme.scrim,
  }

  for (const [role, argb] of Object.entries(roles)) {
    root.style.setProperty(`--md-sys-color-${role}`, hexFromArgb(argb))
  }
}

// ============================================================
// 色相匹配 — 找最接近的预制色板
// ============================================================

/**
 * 按色相距离找到最接近的预制色板。
 *
 * @param hue 0-360
 */
export function findClosestPresetByHue(hue: number): ThemePreset {
  let minDist = Infinity
  let closest = PRESET_COLORS[0]
  for (const p of PRESET_COLORS) {
    const [presetHue] = hexToHsl(p.primary)
    const dist = Math.min(
      Math.abs(hue - presetHue),
      360 - Math.abs(hue - presetHue),
    )
    if (dist < minDist) {
      minDist = dist
      closest = p
    }
  }
  return closest
}

/**
 * 按十六进制色值找到最接近的预制色板。
 */
export function findClosestPreset(hex: string): ThemePreset {
  const [hue] = hexToHsl(hex)
  return findClosestPresetByHue(hue)
}

/** 对比色（WCAG 亮度公式） */
export function getContrastColor(hex: string): string {
  const r = parseInt(hex.slice(1, 3), 16)
  const g = parseInt(hex.slice(3, 5), 16)
  const b = parseInt(hex.slice(5, 7), 16)
  const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255
  return luminance > 0.55 ? '#000000' : '#FFFFFF'
}
