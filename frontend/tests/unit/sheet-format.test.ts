/**
 * sxl 数字格式显示回归测试。
 *
 * 覆盖近期补齐的：小数位、日期（Excel 序列号 + ISO 文本）、时间、货币、
 * 千分位、百分比、文本格式，以及 general 的浮点噪声消除。
 *
 * @see frontend/src/lib/office/sheet-core.ts displayValue
 */
import { describe, expect, it } from 'vitest'
import { displayValue } from '@/lib/office/sheet-model'

describe('displayValue / 数字格式', () => {
  it('小数位 / 千分位 / 货币 / 百分比', () => {
    expect(displayValue(1234.5, { numFmt: 'decimal0' })).toBe('1,235')
    expect(displayValue(1.5, { numFmt: 'decimal1' })).toBe('1.5')
    expect(displayValue(1.5, { numFmt: 'decimal2' })).toBe('1.50')
    expect(displayValue(1234.5, { numFmt: 'thousands' })).toBe('1,234.50')
    expect(displayValue(1234.5, { numFmt: 'currency' })).toBe('¥1,234.50')
    expect(displayValue(0.5, { numFmt: 'percent' })).toBe('50%')
  })

  it('日期：Excel 序列号（含 1900 假闰日）与 ISO 文本', () => {
    // serial 1 = 1900-01-01；serial 60 是 Excel 的假 1900-02-29 → 1900-02-28
    expect(displayValue(1, { numFmt: 'date' })).toBe('1900-01-01')
    expect(displayValue(59, { numFmt: 'date' })).toBe('1900-02-28')
    expect(displayValue(60, { numFmt: 'date' })).toBe('1900-02-28')
    expect(displayValue(61, { numFmt: 'date' })).toBe('1900-03-01')
    expect(displayValue('2024/3/5', { numFmt: 'date' })).toBe('2024-03-05')
  })

  it('时间：序列号小数部分', () => {
    expect(displayValue(0.5, { numFmt: 'time' })).toBe('12:00:00')
    expect(displayValue(0.25, { numFmt: 'time' })).toBe('06:00:00')
  })

  it('general 消除浮点噪声', () => {
    expect(displayValue(0.1 + 0.2, undefined)).toBe('0.3')
  })
})
