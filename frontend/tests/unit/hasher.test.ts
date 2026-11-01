/**
 * lib/upload/hasher.ts 单元测试。
 *
 * @see tests/frontend/hasher.md
 *
 * 说明：
 * - 使用真实 File 构造内存文件。
 * - crypto.subtle.digest 在 Node 20+ 内置可用。
 * - FileReader 在 jsdom 中有实现；若不可用，用 Blob.arrayBuffer() 替代。
 */
import { describe, it, expect, vi } from 'vitest'
import { computeFileHash } from '@/lib/upload/hasher'

// SHA-256("") = e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855
const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'

// SHA-256("hello") = 2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824
const HELLO_SHA256 = '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824'

describe('computeFileHash', () => {
  it('HSH-001: 空文件返回 SHA-256 空哈希', async () => {
    const file = new File([], 'empty.txt', { type: 'text/plain' })
    const hash = await computeFileHash(file)
    expect(hash).toBe(EMPTY_SHA256)
  })

  it('HSH-002: 已知内容 "hello" 返回正确哈希', async () => {
    const file = new File(['hello'], 't.txt', { type: 'text/plain' })
    const hash = await computeFileHash(file)
    expect(hash).toBe(HELLO_SHA256)
  })

  it('HSH-003: 大文件 5MB 哈希与独立计算一致', async () => {
    // 构造 5MB 随机数据
    const size = 5 * 1024 * 1024
    const buf = new Uint8Array(size)
    for (let i = 0; i < size; i++) buf[i] = i & 0xff
    const file = new File([buf], 'big.bin', { type: 'application/octet-stream' })

    const hash = await computeFileHash(file)

    // 独立计算
    const digest = await crypto.subtle.digest('SHA-256', buf)
    const expectedHex = [...new Uint8Array(digest)]
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('')

    expect(hash).toBe(expectedHex)
  })

  it('HSH-004: 进度回调被调用', async () => {
    const size = 1024 * 1024 // 1MB
    const buf = new Uint8Array(size)
    const file = new File([buf], '1mb.bin', { type: 'application/octet-stream' })

    const onProgress = vi.fn()
    await computeFileHash(file, { onProgress, chunkSize: 256 * 1024 })

    // 1MB / 256KB = 4 片，至少调用 4 次
    expect(onProgress).toHaveBeenCalled()
    expect(onProgress.mock.calls.length).toBeGreaterThanOrEqual(4)

    // 最后一次 percent = 100
    const lastCall = onProgress.mock.calls[onProgress.mock.calls.length - 1]?.[0]
    expect(lastCall?.percent).toBe(100)
  })

  it('HSH-005: AbortSignal 中途取消抛出 AbortError', async () => {
    const controller = new AbortController()
    const size = 10 * 1024 * 1024 // 10MB
    const buf = new Uint8Array(size)
    const file = new File([buf], 'big.bin', { type: 'application/octet-stream' })

    const onProgress = () => {
      // 第一次进度回调后立即取消
      controller.abort()
    }

    await expect(
      computeFileHash(file, {
        signal: controller.signal,
        chunkSize: 1024 * 1024,
        onProgress,
      }),
    ).rejects.toThrow()
  })

  it('HSH-006: 自定义分片大小哈希值一致', async () => {
    const file = new File(['hello world'], 't.txt', { type: 'text/plain' })

    const hash1 = await computeFileHash(file, { chunkSize: 1 })
    const hash2 = await computeFileHash(file, { chunkSize: 1024 })

    expect(hash1).toBe(hash2)

    // 独立验证
    const expected = await crypto.subtle.digest(
      'SHA-256',
      new TextEncoder().encode('hello world'),
    )
    const expectedHex = [...new Uint8Array(expected)]
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('')
    expect(hash1).toBe(expectedHex)
  })
})

describe('bufferToHex（通过 computeFileHash 间接测试）', () => {
  it('HSH-007: 已知 ArrayBuffer 返回正确 hex', async () => {
    // 通过 0xAB 0xCD 字节内容验证 bufferToHex 正确性
    const file = new File([new Uint8Array([0xab, 0xcd])], 'x.bin', {
      type: 'application/octet-stream',
    })

    const expected = await crypto.subtle.digest('SHA-256', new Uint8Array([0xab, 0xcd]))
    const expectedHex = [...new Uint8Array(expected)]
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('')

    const hash = await computeFileHash(file, { chunkSize: 1 })
    expect(hash).toBe(expectedHex)
    // hex 字符串应全小写
    expect(hash).toBe(hash.toLowerCase())
  })
})
