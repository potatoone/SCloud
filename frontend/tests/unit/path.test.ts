/**
 * lib/path.ts 单元测试。
 *
 * @see tests/frontend/path.md
 */
import { describe, it, expect } from 'vitest'
import {
  normalizePath,
  joinPath,
  dirname,
  basename,
  extname,
  isSubPath,
  pathToSegments,
  paramsToPath,
} from '@/lib/path'

describe('normalizePath', () => {
  it('FP-001: 根路径不变', () => {
    expect(normalizePath('/')).toBe('/')
  })

  it('FP-002: 空字符串', () => {
    expect(normalizePath('')).toBe('/')
  })

  it('FP-003: 相对路径补前缀', () => {
    expect(normalizePath('docs')).toBe('/docs')
  })

  it('FP-004: 去尾部斜杠', () => {
    expect(normalizePath('/docs/')).toBe('/docs')
  })

  it('FP-005: 多余斜杠', () => {
    expect(normalizePath('/docs//file')).toBe('/docs/file')
  })

  it('FP-006: .. 回退', () => {
    expect(normalizePath('/docs/../file')).toBe('/file')
  })

  it('FP-007: . 忽略', () => {
    expect(normalizePath('/docs/./file')).toBe('/docs/file')
  })

  it('FP-008: 多层回退不超根', () => {
    expect(normalizePath('/a/b/../../../')).toBe('/')
  })
})

describe('joinPath', () => {
  it('FP-009: 多段拼接', () => {
    expect(joinPath('/docs', 'sub', 'f.txt')).toBe('/docs/sub/f.txt')
  })
})

describe('dirname', () => {
  it('FP-010: 父目录', () => {
    expect(dirname('/docs/file.txt')).toBe('/docs')
  })

  it('FP-011: 根的父目录', () => {
    expect(dirname('/')).toBe('/')
  })
})

describe('basename', () => {
  it('FP-012: 文件名', () => {
    expect(basename('/docs/file.txt')).toBe('file.txt')
  })

  it('FP-013: 根 basename', () => {
    expect(basename('/')).toBe('')
  })
})

describe('extname', () => {
  it('FP-014: 扩展名转小写', () => {
    expect(extname('/docs/file.TXT')).toBe('txt')
  })

  it('FP-015: 无扩展名', () => {
    expect(extname('/docs/file')).toBe('')
  })

  it('FP-016: 隐藏文件无扩展', () => {
    expect(extname('/docs/.hidden')).toBe('')
  })
})

describe('isSubPath', () => {
  it('FP-017: 子路径', () => {
    expect(isSubPath('/docs', '/docs/sub/file')).toBe(true)
  })

  it('FP-018: 相等路径', () => {
    expect(isSubPath('/docs', '/docs')).toBe(true)
  })

  it('FP-019: 前缀不匹配', () => {
    expect(isSubPath('/docs', '/docs2')).toBe(false)
  })

  it('FP-020: 根是所有路径的父', () => {
    expect(isSubPath('/', '/anything')).toBe(true)
  })
})

describe('pathToSegments', () => {
  it('FP-021: 路径转段', () => {
    expect(pathToSegments('/docs/file')).toEqual(['docs', 'file'])
  })

  it('FP-022: 根转空数组', () => {
    expect(pathToSegments('/')).toEqual([])
  })
})

describe('paramsToPath', () => {
  it('FP-023: 段转路径', () => {
    expect(paramsToPath(['docs', 'f.txt'])).toBe('/docs/f.txt')
  })

  it('FP-024: 空段转根', () => {
    expect(paramsToPath([])).toBe('/')
  })
})
