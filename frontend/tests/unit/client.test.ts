/**
 * lib/api/client 单元测试。
 *
 * Mock 策略：vi.stubGlobal('fetch')，按 URL 分发到 primary / refresh 处理器。
 *
 * 覆盖：
 * - { code, message, data } 解包与业务错误抛出
 * - 非 JSON 响应 → ApiError（httpStatus）
 * - 401 → 自动刷新 token → 用新 token 重试原请求
 * - 并发 401 → 仅发起一次刷新（refreshPromise 去重）
 * - 刷新失败 → 抛 ApiError(1001)
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

import { get, setAccessToken, getAccessToken } from '@/lib/api/client'
import { ApiError } from '@/types/api'

interface MockCall {
  url: string
  init?: RequestInit
}

/** 当前 primary 响应队列：每次非 refresh 请求依次消费 */
let primaryQueue: Array<{ status: number; body?: unknown }> = []
/** refresh 端点行为：可注入延迟以模拟并发窗口 */
let refreshImpl: () => Promise<Response> = async () =>
  jsonResponse({ code: 0, message: 'ok', data: { accessToken: 'token-new' } })

const fetchMock = vi.fn(async (url: string, _init?: RequestInit): Promise<Response> => {
  if (String(url).includes('/auth/refresh')) return refreshImpl()
  const next = primaryQueue.shift()
  if (!next) throw new Error('unexpected request: ' + String(url))
  if (next.body === undefined) return emptyResponse(next.status)
  return jsonResponse(next.body, next.status)
})

// 记录调用以便断言 headers
const calls: Record<string, MockCall> = {}
const wrappedFetch = vi.fn(async (url: string, init?: RequestInit): Promise<Response> => {
  calls[String(url)] = { url: String(url), init }
  return fetchMock(url, init)
})

/** 空响应体 */
function emptyResponse(status: number): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: 'Error',
    headers: new Headers(),
    text: async () => '',
  } as unknown as Response
}

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : 'Error',
    headers: new Headers(),
    text: async () => JSON.stringify(body),
    json: async () => body,
  } as unknown as Response
}

describe('lib/api/client', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', wrappedFetch)
    // vi.fn 是模块级单例，调用计数必须每个用例清零，否则 toHaveBeenCalledTimes 断言会累积
    fetchMock.mockClear()
    wrappedFetch.mockClear()
    primaryQueue = []
    for (const k of Object.keys(calls)) delete calls[k]
    setAccessToken('token-old')
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    setAccessToken(null)
  })

  it('code=0 时解包 data 返回', async () => {
    primaryQueue = [{ status: 200, body: { code: 0, message: 'ok', data: { hello: 1 } } }]
    const data = await get<{ hello: number }>('/files/list')
    expect(data).toEqual({ hello: 1 })
    expect(getAccessToken()).toBe('token-old')
  })

  it('code!=0 时抛出业务 ApiError（无 httpStatus）', async () => {
    primaryQueue = [{ status: 200, body: { code: 1002, message: '业务失败', data: null } }]
    const err = await get('/files/list').catch((e) => e)
    expect(err).toBeInstanceOf(ApiError)
    expect((err as ApiError).code).toBe(1002)
    expect((err as ApiError).message).toBe('业务失败')
    expect((err as ApiError).httpStatus).toBeUndefined()
  })

  it('非 JSON 响应抛出 ApiError 并携带 httpStatus', async () => {
    primaryQueue = []
    wrappedFetch.mockImplementationOnce(async () =>
      ({
        ok: false,
        status: 502,
        statusText: 'Bad Gateway',
        headers: new Headers(),
        text: async () => '<html>proxy error</html>',
      }) as unknown as Response,
    )
    const err = await get('/files/list').catch((e) => e)
    expect(err).toBeInstanceOf(ApiError)
    expect((err as ApiError).httpStatus).toBe(502)
  })

  it('204 空响应返回 undefined', async () => {
    wrappedFetch.mockImplementationOnce(
      async () =>
        ({
          ok: true,
          status: 204,
          statusText: 'No Content',
          headers: new Headers(),
          text: async () => '',
        }) as unknown as Response,
    )
    const data = await get('/files/list')
    expect(data).toBeUndefined()
  })

  it('401 时自动刷新 token 并用新 token 重试原请求', async () => {
    primaryQueue = [
      { status: 401 },
      { status: 200, body: { code: 0, message: 'ok', data: 'after-refresh' } },
    ]

    const data = await get<string>('/files/list')
    expect(data).toBe('after-refresh')
    expect(getAccessToken()).toBe('token-new')

    // 刷新请求恰好一次，且重试请求携带了新 token
    expect(Object.keys(calls).filter((u) => u.includes('/auth/refresh'))).toHaveLength(1)
    const retryInit = Object.values(calls).find(
      (c) => c && c.url.includes('/files/list') && (c.init?.headers as Record<string, string>)?.Authorization?.includes('token-new'),
    )
    expect(retryInit).toBeDefined()
  })

  it('并发 401 只发起一次刷新（共享 refreshPromise）', async () => {
    let resolveRefresh: (r: Response) => void = () => {}
    refreshImpl = () =>
      new Promise<Response>((resolve) => {
        resolveRefresh = resolve
      })

    primaryQueue = [{ status: 401 }, { status: 401 }]

    const p1 = get('/files/list')
    const p2 = get('/files/list')

    // 两个请求都已发出且都命中 401，等待共享的刷新结果
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(3) // 2 次 primary + 1 次 refresh
    })
    const fetchCallsBeforeRetry = fetchMock.mock.calls.length

    resolveRefresh(jsonResponse({ code: 0, message: 'ok', data: { accessToken: 'token-2' } }))

    // 刷新成功后各自重试原请求
    primaryQueue.push({ status: 200, body: { code: 0, message: 'ok', data: 'r1' } })
    primaryQueue.push({ status: 200, body: { code: 0, message: 'ok', data: 'r2' } })

    const [r1, r2] = await Promise.all([p1, p2])
    expect(r1).toBe('r1')
    expect(r2).toBe('r2')
    expect(getAccessToken()).toBe('token-2')

    // 刷新端点只被调用了一次；总调用 = 3（刷新前）+ 2（各自重试）
    expect(Object.keys(calls).filter((u) => u.includes('/auth/refresh'))).toHaveLength(1)
    expect(fetchMock.mock.calls.length).toBe(fetchCallsBeforeRetry + 2)
  })

  it('刷新失败时抛出 ApiError(1001)', async () => {
    refreshImpl = async () => emptyResponse(401)
    primaryQueue = [{ status: 401 }]

    const err = await get('/files/list').catch((e) => e)
    expect(err).toBeInstanceOf(ApiError)
    expect((err as ApiError).code).toBe(1001)
    expect((err as ApiError).message).toContain('登录已过期')
  })
})
