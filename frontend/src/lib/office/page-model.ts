/**
 * swd 页面设置模型（纸张尺寸 / 方向 / 页边距）。
 *
 * 设置存在文档根节点 attrs.page（{ type:'doc', attrs:{ page }, content:[…] }），
 * 随 content.json 一起持久化，导出 docx 时映射为 sectPr（pgSz/pgMar）。
 * 单位：模型内一律用毫米（mm），渲染时转 px（96dpi），导出时转 twips。
 */

/** 纸张尺寸（mm） */
export type PageSizeKey = 'A4' | 'A3' | 'A5' | 'Letter' | 'Legal'

/** 页边距预设 key */
export type MarginPresetKey = 'normal' | 'narrow' | 'moderate' | 'wide'

export interface PageMargins {
  top: number
  right: number
  bottom: number
  left: number
}

export interface SwdPageSettings {
  size: PageSizeKey
  orientation: 'portrait' | 'landscape'
  /** 预设 key；custom 表示 margins 为用户自定义值 */
  preset: MarginPresetKey | 'custom'
  margins: PageMargins
}

export const PAGE_SIZES: Record<PageSizeKey, { w: number; h: number }> = {
  A4: { w: 210, h: 297 },
  A3: { w: 297, h: 420 },
  A5: { w: 148, h: 210 },
  Letter: { w: 215.9, h: 279.4 },
  Legal: { w: 215.9, h: 355.6 },
}

/** 页边距预设（mm） */
export const MARGIN_PRESETS: Record<MarginPresetKey, PageMargins> = {
  normal: { top: 25.4, right: 31.75, bottom: 25.4, left: 31.75 },
  narrow: { top: 12.7, right: 12.7, bottom: 12.7, left: 12.7 },
  moderate: { top: 25.4, right: 19.05, bottom: 25.4, left: 19.05 },
  wide: { top: 25.4, right: 50.8, bottom: 25.4, left: 50.8 },
}

/** 默认页面设置：A4 纵向、普通页边距 */
export const DEFAULT_PAGE: SwdPageSettings = {
  size: 'A4',
  orientation: 'portrait',
  preset: 'normal',
  margins: { ...MARGIN_PRESETS.normal },
}

/** mm → px（96dpi） */
export const mmToPx = (mm: number): number => Math.round((mm * 96) / 25.4)

/** mm → twips（OOXML 单位：1mm = 56.69 twips） */
export const mmToTwips = (mm: number): number => Math.round(mm * 56.693)

/** 规范化页面设置（兼容缺失/非法值） */
export function normalizePage(input: unknown): SwdPageSettings {
  const raw = (input ?? {}) as Partial<SwdPageSettings>
  const size = raw.size && PAGE_SIZES[raw.size] ? raw.size : DEFAULT_PAGE.size
  const orientation = raw.orientation === 'landscape' ? 'landscape' : 'portrait'
  const preset: MarginPresetKey | 'custom' =
    raw.preset && (raw.preset === 'custom' || MARGIN_PRESETS[raw.preset]) ? raw.preset : DEFAULT_PAGE.preset
  const m = (raw.margins ?? {}) as Partial<PageMargins>
  const valid = (v: unknown, fallback: number): number =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 && v < 100 ? v : fallback
  const base = preset === 'custom' ? DEFAULT_PAGE.margins : MARGIN_PRESETS[preset]
  return {
    size,
    orientation,
    preset,
    margins: {
      top: valid(m.top, base.top),
      right: valid(m.right, base.right),
      bottom: valid(m.bottom, base.bottom),
      left: valid(m.left, base.left),
    },
  }
}

/** 页面像素尺寸（含方向） */
export function pagePixelSize(page: SwdPageSettings): { width: number; height: number } {
  const base = PAGE_SIZES[page.size]
  const w = page.orientation === 'landscape' ? base.h : base.w
  const h = page.orientation === 'landscape' ? base.w : base.h
  return { width: mmToPx(w), height: mmToPx(h) }
}

/** 页边距是否接近某预设（导入时识别预设，避免全部降级为 custom） */
export function matchMarginPreset(m: PageMargins): MarginPresetKey | 'custom' {
  const near = (a: number, b: number): boolean => Math.abs(a - b) < 0.6
  for (const [key, preset] of Object.entries(MARGIN_PRESETS) as [MarginPresetKey, PageMargins][]) {
    if (
      near(m.top, preset.top) &&
      near(m.bottom, preset.bottom) &&
      near(m.left, preset.left) &&
      near(m.right, preset.right)
    ) {
      return key
    }
  }
  return 'custom'
}

/** 页边距像素值 */
export function pagePixelMargins(page: SwdPageSettings): PageMargins {
  return {
    top: mmToPx(page.margins.top),
    right: mmToPx(page.margins.right),
    bottom: mmToPx(page.margins.bottom),
    left: mmToPx(page.margins.left),
  }
}
