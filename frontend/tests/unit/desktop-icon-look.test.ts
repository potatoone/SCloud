/**
 * 桌面图标盘外观回归测试：盘随壁纸区域亮度翻转
 * （暗壁纸 → 亮磨砂盘，亮壁纸 → 深盘），字形恒白。
 *
 * @see frontend/src/pages/desktop/wallpaper.ts
 */
import { describe, expect, it, vi } from 'vitest'

vi.mock('@material/material-color-utilities', () => ({
  Hct: { fromInt: () => ({}) },
  TonalPalette: { fromHct: () => ({ tone: () => 0 }) },
  argbFromHex: () => 0,
  hexFromArgb: () => '#000000',
}))

const { adaptTint, BADGE_ALPHA_MIN, BADGE_ALPHA_MAX, LIGHT_RGB, DARK_RGB, FILE_TINTS, iconLook } =
  await import('@/lib/wallpaper')

/** WCAG 相对亮度（#RRGGBB），仅用于比较明暗方向 */
const lumOf = (hex: string): number => {
  const n = parseInt(hex.slice(1), 16)
  const lin = (c: number): number => {
    const v = c / 255
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * lin((n >> 16) & 255) + 0.7152 * lin((n >> 8) & 255) + 0.0722 * lin(n & 255)
}

/** 全量文件类型基准色（与 _file-list.css 的 --scloud-file-color-* 保持一致） */
const BASE_TINTS: Record<string, string> = {
  folder: '#f0a94b',
  image: '#4caf7d',
  video: '#9c6ade',
  audio: '#ef6c6c',
  pdf: '#e5544b',
  archive: '#e0993f',
  code: '#4b9bf0',
  text: '#22b8cf',
  doc: '#4d8ff2',
  sheet: '#2fbd79',
  slide: '#e8590c',
  generic: '#8fa6c0',
}

describe('桌面图标盘（随壁纸亮度翻转）', () => {
  it('暗壁纸 → 亮磨砂盘(浅) + 白字形', () => {
    for (const l of [0, 0.2, 0.5]) {
      const look = iconLook(l)
      expect(look.plate).toBe(`rgba(${LIGHT_RGB}, ${BADGE_ALPHA_MIN.toFixed(3)})`)
      expect(look.glyph).toContain('255, 255, 255') // 白字形
      expect(look.darkPlate).toBe(false)
    }
  })

  it('亮壁纸 → 翻转为深盘', () => {
    for (const l of [0.8, 1]) {
      const look = iconLook(l)
      expect(look.plate).toBe(`rgba(${DARK_RGB}, ${BADGE_ALPHA_MAX.toFixed(3)})`)
      expect(look.darkPlate).toBe(true)
    }
  })

  it('文件名恒为亮字 + 暗晕', () => {
    expect(iconLook(0.2).label).toContain('255, 255, 255')
    expect(iconLook(0.2).halo).toContain('0, 0, 0')
  })
})

describe('全量文件类型图标 / 品牌色随盘方向微调', () => {
  it('12 类文件类型全部覆盖', () => {
    expect(new Set<string>(FILE_TINTS)).toEqual(new Set(Object.keys(BASE_TINTS)))
  })

  for (const [name, base] of Object.entries(BASE_TINTS)) {
    it(`${name}：深盘调亮、浅盘调暗，方向不反`, () => {
      const lightened = adaptTint(base, true)
      const darkened = adaptTint(base, false)
      expect(lumOf(lightened)).toBeGreaterThan(lumOf(base)) // 深盘上提亮
      expect(lumOf(darkened)).toBeLessThan(lumOf(base)) // 浅盘上压深
    })
  }
})
