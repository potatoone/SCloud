/**
 * lib/css-safe.ts 单元测试 + swd schema 内联样式不变式（R8 P3-2 CSS 注入）。
 *
 * 覆盖点：
 *   - 确定的颜色 / 尺寸字面量必须放行（合法文档不能因消毒而丢样式）；
 *   - 携带 `;` 的多声明串、`url()` / `expression()`、带回退值的 `var()` 必须拒绝；
 *   - schema 的 toDOM 在遇到注入值时降级为无样式 span（而不是拼出危险 style）。
 *
 * @see AUDIT_REPORT_R8.md P3-2
 */
import { describe, it, expect } from 'vitest'
import {
  safeCssColor,
  safeCssDeg,
  safeCssFontSize,
  safeCssNumber,
  safeCssOpacity,
  safeCssPx,
} from '@/lib/css-safe'
import { swdSchema } from '@/lib/office/schema'

describe('safeCssColor', () => {
  it('CSF-001: 放行确定的颜色字面量', () => {
    const valid = [
      '#fff',
      '#FFAA00',
      '#11223344',
      'rgb(1, 2, 3)',
      'rgba(0,0,0,.5)',
      'hsl(210 40% 50% / 0.7)',
      'Red',
      'transparent',
      'var(--md-sys-color-primary)',
    ]
    for (const v of valid) {
      expect(safeCssColor(v), v).toBe(v)
    }
  })

  it('CSF-002: 拒绝可注入多声明 / 外部请求的值', () => {
    const invalid = [
      'red;background-image:url(//evil/x)',
      'url(//evil/x)',
      'expression(alert(1))',
      'red;position:fixed',
      'var(--x, url(//evil/x))',
      'rgb(1,2,3);background:url(//evil)',
      '#fff;',
      '   ',
    ]
    for (const v of invalid) {
      expect(safeCssColor(v), v).toBeNull()
    }
    expect(safeCssColor(undefined)).toBeNull()
    expect(safeCssColor(123)).toBeNull()
  })
})

describe('safeCssNumber / safeCssPx / safeCssDeg / safeCssOpacity', () => {
  it('CSF-003: 数值解析、限幅与拒绝', () => {
    expect(safeCssNumber('12', 0, 100)).toBe(12)
    // 带单位的值不属于"纯数值"，必须走 safeCssFontSize 之类的专用入口
    expect(safeCssNumber('12px', 0, 100)).toBeNull()
    expect(safeCssNumber('1;background:url(//evil)', 0, 100)).toBeNull()
    expect(safeCssNumber(Number.NaN)).toBeNull()
    expect(safeCssNumber(Number.POSITIVE_INFINITY)).toBeNull()

    expect(safeCssPx(1200, -1e5, 1e5)).toBe('1200px')
    expect(safeCssPx('880')).toBe('880px')
    expect(safeCssPx(-1, 0, 10)).toBeNull()

    expect(safeCssDeg(-45)).toBe('-45deg')
    expect(safeCssDeg('1deg;background:url(//evil)')).toBeNull()

    expect(safeCssOpacity(0.4)).toBe('0.4')
    expect(safeCssOpacity(2)).toBeNull()
    expect(safeCssOpacity('0.25')).toBe('0.25')
  })
})

describe('safeCssFontSize', () => {
  it('CSF-004: 裸数字按 px，带单位保留原单位', () => {
    expect(safeCssFontSize(14)).toBe('14px')
    expect(safeCssFontSize('14')).toBe('14px')
    expect(safeCssFontSize('12pt')).toBe('12pt')
    expect(safeCssFontSize('1.5em')).toBe('1.5em')
    expect(safeCssFontSize('14px;background:url(//evil)')).toBeNull()
    expect(safeCssFontSize(0)).toBeNull()
    expect(safeCssFontSize(5000)).toBeNull()
  })
})

describe('swdSchema 内联样式不变式（P3-2）', () => {
  const render = (markName: 'color' | 'fontSize', attrs: Record<string, unknown>): unknown =>
    (
      swdSchema.marks[markName].spec.toDOM as unknown as (
        node: { attrs: Record<string, unknown> },
        mark: unknown,
        inline: boolean,
      ) => unknown
    )({ attrs }, undefined, true)

  it('CSF-005: 合法颜色 / 字号保留样式', () => {
    expect(render('color', { color: '#ff0000' })).toEqual(['span', { style: 'color:#ff0000' }, 0])
    expect(render('fontSize', { pt: '14pt' })).toEqual(['span', { style: 'font-size:14pt' }, 0])
  })

  it('CSF-006: 注入值被剥离为无样式 span', () => {
    expect(render('color', { color: 'red;background-image:url(//evil)' })).toEqual(['span', 0])
    expect(render('fontSize', { pt: '14px;background:url(//evil)' })).toEqual(['span', 0])
  })
})
