/**
 * sheet 编辑器内共享的"格式"常量与纯工具。
 *
 * - `NUM_FMTS` / `NUM_FMT_LABEL`：数字格式菜单的枚举与 i18n key，被公式栏、右键菜单、
 *   工具栏三处复用；
 * - `norm`：把一个可能"反着拉"的选区规整为 r1<=r2、c1<=c2，是选区逻辑的高频纯函数。
 *
 * 抽到独立模块后，拆出的子模块直接 import，主函数也不再需要重复声明这些常量。
 */
import type { SxlCellStyle } from '@/lib/office/sheet-model'

export const NUM_FMTS: (NonNullable<SxlCellStyle['numFmt']> | 'general')[] = [
  'general',
  'decimal0',
  'decimal1',
  'decimal2',
  'thousands',
  'percent',
  'currency',
  'date',
  'time',
  'text',
]

export const NUM_FMT_LABEL: Record<string, string> = {
  general: 'office.sheetNumFmtGeneral',
  percent: 'office.sheetNumFmtPercent',
  thousands: 'office.sheetNumFmtThousands',
  currency: 'office.sheetNumFmtCurrency',
  decimal0: 'office.sheetNumFmtDecimal0',
  decimal1: 'office.sheetNumFmtDecimal1',
  decimal2: 'office.sheetNumFmtDecimal2',
  date: 'office.sheetNumFmtDate',
  time: 'office.sheetNumFmtTime',
  text: 'office.sheetNumFmtText',
}

/**
 * 数字格式的菜单示例（菜单项右侧的特殊字符预览）。
 * 取值与 `displayValue` 的实际输出口径对齐 —— 示例就是"应用后单元格长什么样"，
 * 否则预览和落地效果对不上（如货币固定的 ¥ 前缀、日期固定的 YYYY-MM-DD）。
 */
export const NUM_FMT_SAMPLE: Record<string, string> = {
  general: '1234.5678',
  decimal0: '1235',
  decimal1: '1234.6',
  decimal2: '1234.57',
  thousands: '1,234.57',
  percent: '12.34%',
  currency: '¥1,234.57',
  date: '2026-09-30',
  time: '13:45:00',
  text: 'ABC123',
}

/** 数字格式的菜单图标（左侧；仅作类别标识） */
export const NUM_FMT_ICON: Record<string, string> = {
  general: 'ri-text',
  decimal0: 'ri-hashtag',
  decimal1: 'ri-hashtag',
  decimal2: 'ri-hashtag',
  thousands: 'ri-price-tag-3-line',
  percent: 'ri-percent-line',
  currency: 'ri-money-cny-circle-line',
  date: 'ri-calendar-line',
  time: 'ri-time-line',
  text: 'ri-file-text-line',
}

/** 字号档位（工具栏菜单；与 WPS 常用字号一致） */
export const FONT_SIZES: number[] = [9, 10, 11, 12, 13, 14, 16, 18, 20, 24, 28, 36]

/** 归正规整选区：保证 r1<=r2、c1<=c2 */
export function norm(n: { r1: number; c1: number; r2: number; c2: number }): {
  r1: number
  c1: number
  r2: number
  c2: number
} {
  return {
    r1: Math.min(n.r1, n.r2),
    c1: Math.min(n.c1, n.c2),
    r2: Math.max(n.r1, n.r2),
    c2: Math.max(n.c1, n.c2),
  }
}
