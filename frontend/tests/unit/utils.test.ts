/**
 * lib/utils.ts 单元测试。
 *
 * @see tests/frontend/utils.md
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  formatSize,
  formatRelativeTime,
  formatDate,
  segmentsToPath,
  pathToSegments,
  genId,
  debounce,
  throttle,
  escapeHtml,
} from '@/lib/utils'

describe('formatSize', () => {
  it('UTL-001: 零字节', () => {
    expect(formatSize(0)).toBe('0 B')
  })

  it('UTL-002: 1KB', () => {
    expect(formatSize(1024)).toBe('1.0 KB')
  })

  it('UTL-003: 1MB', () => {
    expect(formatSize(1048576)).toBe('1.0 MB')
  })

  it('UTL-004: 1GB', () => {
    expect(formatSize(1073741824)).toBe('1.0 GB')
  })

  it('UTL-005: 负数', () => {
    expect(formatSize(-1)).toBe('--')
  })

  it('UTL-006: 自定义小数位', () => {
    expect(formatSize(1536, 2)).toBe('1.50 KB')
  })
})

describe('formatRelativeTime', () => {
  it('UTL-007: null 输入', () => {
    expect(formatRelativeTime(null)).toBe('--')
  })

  it('UTL-008: 无效日期', () => {
    expect(formatRelativeTime('not-a-date')).toBe('--')
  })

  it('UTL-009: 刚刚', () => {
    const nowIso = new Date().toISOString()
    // 当前时间差值 0 秒，zh-CN 下 "刚刚" 形式
    expect(formatRelativeTime(nowIso)).toBe('现在')
  })
})

describe('formatDate', () => {
  it('UTL-010: null 日期', () => {
    expect(formatDate(null)).toBe('--')
  })

  it('UTL-011: 有效日期', () => {
    const result = formatDate('2024-01-15T10:00:00Z')
    // 不绑定具体地区格式，但应非空且非占位符
    expect(result).not.toBe('--')
    expect(result.length).toBeGreaterThan(0)
  })
})

describe('segmentsToPath', () => {
  it('UTL-012: 空段', () => {
    expect(segmentsToPath([])).toBe('/')
  })

  it('UTL-013: 多段', () => {
    expect(segmentsToPath(['a', 'b'])).toBe('/a/b')
  })
})

describe('pathToSegments', () => {
  it('UTL-014: 根路径', () => {
    expect(pathToSegments('/')).toEqual([])
  })

  it('UTL-015: 多段路径', () => {
    expect(pathToSegments('/a/b')).toEqual(['a', 'b'])
  })
})

describe('genId', () => {
  it('UTL-016: 生成 1000 个 ID 全部唯一', () => {
    const ids = new Set<string>()
    for (let i = 0; i < 1000; i++) {
      ids.add(genId())
    }
    expect(ids.size).toBe(1000)
  })
})

describe('debounce', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('UTL-017: 延迟执行且仅执行 1 次', () => {
    const fn = vi.fn()
    const debounced = debounce(fn, 100)
    debounced()
    debounced()
    debounced()
    expect(fn).not.toHaveBeenCalled()
    vi.advanceTimersByTime(100)
    expect(fn).toHaveBeenCalledTimes(1)
  })
})

describe('throttle', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('UTL-018: 100ms 内调用 10 次最多执行 1 次', () => {
    const fn = vi.fn()
    const throttled = throttle(fn, 100)
    // 第一次立即执行，之后被节流
    for (let i = 0; i < 10; i++) {
      throttled()
    }
    // 第一次执行后进入冷却期，剩余 9 次被跳过
    expect(fn).toHaveBeenCalledTimes(1)
  })
})

describe('escapeHtml', () => {
  it('UTL-019: XSS 转义', () => {
    const input = '<script>alert(1)</script>'
    const output = escapeHtml(input)
    expect(output).not.toContain('<script>')
    expect(output).not.toContain('</script>')
    // 应包含转义后的 &lt; / &gt;
    expect(output).toContain('&lt;script&gt;')
  })

  it('UTL-020: 引号必须一并转义（属性注入，R8 P3-4）', () => {
    expect(escapeHtml('" onerror="alert(1)')).toBe('&quot; onerror=&quot;alert(1)')
    expect(escapeHtml("' onclick='x")).toBe('&#39; onclick=&#39;x')
    // & 先转义，避免二次转义问题（&lt; 不应被拆成 &amp;lt;）
    expect(escapeHtml('&lt;')).toBe('&amp;lt;')
  })
})
