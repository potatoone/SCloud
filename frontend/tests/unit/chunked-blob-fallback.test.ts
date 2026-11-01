import { afterEach, describe, expect, it, vi } from 'vitest'

import { requestChunkedBlob } from '@/lib/api/client'

/**
 * CG-02 回归：分片下载的「探测 / 分片」两条异常路径必须退化为整文件单次下载。
 *
 * 背景：requestChunkedBlob 原先直接 await Range 探测，探测本身 401/403/5xx 或
 * 网络中断会让整个下载直接失败；分片重试耗尽也直接 throw，二者都没有
 * 「不做 Range 的整文件单次下载」兜底。
 *
 * 这里用 stub fetch 制造真实 HTTP 失败（不 mock 同模块内的 requestBlob），
 * 保证测到的是生产代码的分支行为。jsdom 的 Blob 与 undici Response 不兼容，
 * 因此响应体直接给字符串，由 fetch 内部转成 Blob。
 */
const asText = async (blob: Blob): Promise<string> =>
  new TextDecoder().decode(await blob.arrayBuffer())

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('CG-02 requestChunkedBlob 整文件兜底', () => {
  it('Range 探测异常(500)时退化为不带 Range 的整文件单次下载', async () => {
    const inits: (RequestInit | undefined)[] = []
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      inits.push(init)
      if (inits.length === 1) return new Response('probe failed', { status: 500 })
      return new Response('FALLBACK-OK', { status: 200 })
    })
    vi.stubGlobal('fetch', fetchMock)

    const r = await requestChunkedBlob('/files/download?path=/a.bin')
    expect(await asText(r.blob)).toBe('FALLBACK-OK')
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(new Headers(inits[0]?.headers).get('Range')).toBe('bytes=0-0')
    expect(new Headers(inits[1]?.headers).has('Range')).toBe(false)
  })

  it('分片重试耗尽后退化为整文件单次下载', async () => {
    const ranges: (string | null)[] = []
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const range = new Headers(init?.headers).get('Range')
      ranges.push(range)
      if (range === 'bytes=0-0') {
        // 声明一个远大于分片阈值的总长度，确保进入分片路径
        return new Response('x', {
          status: 206,
          headers: { 'Content-Range': 'bytes 0-0/99999999' },
        })
      }
      if (range) return new Response('chunk failed', { status: 500 })
      return new Response('WHOLE-FILE', { status: 200 })
    })
    vi.stubGlobal('fetch', fetchMock)

    const r = await requestChunkedBlob('/files/download?path=/big.bin')
    expect(await asText(r.blob)).toBe('WHOLE-FILE')
    expect(ranges.at(-1)).toBeNull()
  })
})
