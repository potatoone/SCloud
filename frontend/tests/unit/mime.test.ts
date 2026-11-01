/**
 * lib/mime.ts 单元测试。
 *
 * @see tests/frontend/mime.md
 */
import { describe, it, expect } from 'vitest'
import {
  getMimeByExt,
  getMimeByName,
  isImage,
  isVideo,
  isAudio,
  isPdf,
  isText,
  isArchive,
  isPreviewable,
} from '@/lib/mime'

describe('getMimeByExt', () => {
  it('FM-001: 文本类型', () => {
    expect(getMimeByExt('txt')).toBe('text/plain')
  })

  it('FM-002: 大写扩展名', () => {
    expect(getMimeByExt('PNG')).toBe('image/png')
  })

  it('FM-003: 视频类型', () => {
    expect(getMimeByExt('mp4')).toBe('video/mp4')
  })

  it('FM-004: 未知扩展名', () => {
    expect(getMimeByExt('xyz')).toBe('application/octet-stream')
  })

  it('FM-005: 空扩展名', () => {
    expect(getMimeByExt('')).toBe('application/octet-stream')
  })
})

describe('getMimeByName', () => {
  it('FM-006: 文件名查 MIME', () => {
    expect(getMimeByName('photo.jpg')).toBe('image/jpeg')
  })

  it('FM-007: 双扩展名', () => {
    expect(getMimeByName('archive.tar.gz')).toBe('application/gzip')
  })

  it('FM-008: 无扩展名', () => {
    expect(getMimeByName('noext')).toBe('application/octet-stream')
  })

  it('FM-009: 隐藏文件', () => {
    expect(getMimeByName('.hidden')).toBe('application/octet-stream')
  })
})

describe('类型判断', () => {
  it('FM-010: isImage 图片', () => {
    expect(isImage('image/png')).toBe(true)
  })

  it('FM-011: isImage 非图片', () => {
    expect(isImage('text/plain')).toBe(false)
  })

  it('FM-012: isVideo 视频', () => {
    expect(isVideo('video/mp4')).toBe(true)
  })

  it('FM-013: isAudio 音频', () => {
    expect(isAudio('audio/mpeg')).toBe(true)
  })

  it('FM-014: isPdf PDF', () => {
    expect(isPdf('application/pdf')).toBe(true)
  })

  it('FM-015: isText 文本', () => {
    expect(isText('text/plain')).toBe(true)
  })

  it('FM-016: isText JSON 归文本', () => {
    expect(isText('application/json')).toBe(true)
  })

  it('FM-017: isArchive 压缩包', () => {
    expect(isArchive('application/zip')).toBe(true)
  })

  it('FM-018: isPreviewable 可预览', () => {
    expect(isPreviewable('image/png')).toBe(true)
  })

  it('FM-019: isPreviewable 不可预览', () => {
    expect(isPreviewable('application/octet-stream')).toBe(false)
  })
})
