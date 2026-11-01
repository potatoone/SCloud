/**
 * lib/upload/retry.ts 单元测试。
 *
 * @see tests/frontend/retry.md
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { withRetry, isRetryableError } from '@/lib/upload/retry'

describe('isRetryableError', () => {
  it('RTY-005: TypeError 网络错误可重试', () => {
    expect(isRetryableError(new TypeError('network'))).toBe(true)
  })

  it('RTY-006: AbortError 不可重试', () => {
    const err = new DOMException('aborted', 'AbortError')
    expect(isRetryableError(err)).toBe(false)
  })

  it('RTY-007: HTTP 500 可重试', () => {
    expect(isRetryableError({ status: 500 })).toBe(true)
  })

  it('RTY-008: HTTP 404 不可重试', () => {
    expect(isRetryableError({ status: 404 })).toBe(false)
  })

  it('RTY-009: HTTP 429 可重试', () => {
    expect(isRetryableError({ status: 429 })).toBe(true)
  })

  it('RTY-010: 业务码 5xxx 可重试', () => {
    expect(isRetryableError({ code: 5001 })).toBe(true)
  })

  it('RTY-011: 业务码 4xxx 不可重试', () => {
    expect(isRetryableError({ code: 4001 })).toBe(false)
  })
})

describe('withRetry', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('RTY-001: 首次成功不重试', async () => {
    const fn = vi.fn().mockResolvedValue(42)
    const result = await withRetry(fn, { maxRetries: 3, baseDelay: 10 })
    expect(result).toBe(42)
    expect(fn).toHaveBeenCalledTimes(1)
  })

  it('RTY-002: 重试后成功', async () => {
    const fn = vi.fn<(attempt: number) => Promise<number>>()
      .mockRejectedValueOnce(new TypeError('fail'))
      .mockResolvedValueOnce(7)

    const promise = withRetry<number>(fn, { maxRetries: 3, baseDelay: 10 })
    // 推进 fake timer 触发首次重试
    await vi.advanceTimersByTimeAsync(50)
    const result = await promise
    expect(result).toBe(7)
    expect(fn).toHaveBeenCalledTimes(2)
  })

  it('RTY-003: 超过最大重试次数后抛出最后一次错误', async () => {
    const err = new TypeError('always fail')
    const fn = vi.fn().mockRejectedValue(err)

    const promise = withRetry(fn, { maxRetries: 2, baseDelay: 10 })
    // 先挂上 catch 处理器，避免推进 timer 时出现未捕获的 rejection
    const guard = promise.catch((e) => e)
    // 推进所有 timer 让重试都执行
    await vi.advanceTimersByTimeAsync(1000)
    const caught = await guard
    expect(caught).toBe(err)
    // 1 次执行 + 2 次重试 = 3 次
    expect(fn).toHaveBeenCalledTimes(3)
  })

  it('RTY-004: 不可重试错误立即抛出不重试', async () => {
    const err = { code: 4001 }
    const fn = vi.fn().mockRejectedValue(err)

    await expect(
      withRetry(fn, { maxRetries: 3, baseDelay: 10 }),
    ).rejects.toBe(err)
    expect(fn).toHaveBeenCalledTimes(1)
  })

  it('RTY-012: AbortSignal 取消时抛出 AbortError', async () => {
    const controller = new AbortController()
    const fn = vi.fn().mockRejectedValue(new TypeError('net'))

    const promise = withRetry(fn, {
      maxRetries: 3,
      baseDelay: 10,
      signal: controller.signal,
    })
    // 等待第一次执行后取消
    await Promise.resolve()
    controller.abort()

    await expect(promise).rejects.toThrow()
    expect(fn).toHaveBeenCalledTimes(1)
  })

  it('RTY-013: 指数退避延迟', async () => {
    const fn = vi.fn<(attempt: number) => Promise<number>>()
      .mockRejectedValueOnce(new TypeError('fail'))
      .mockResolvedValueOnce(99)

    const sleepSpy = vi.spyOn(globalThis, 'setTimeout')

    const promise = withRetry<number>(fn, {
      maxRetries: 3,
      baseDelay: 100,
      maxDelay: 10_000,
    })
    // 第 2 次重试（attempt=0）等待约 100ms（不含抖动部分）
    await vi.advanceTimersByTimeAsync(200)
    const result = await promise
    expect(result).toBe(99)

    // 验证 setTimeout 被调用了一次用于退避等待
    expect(sleepSpy).toHaveBeenCalled()
    const firstDelay = sleepSpy.mock.calls[0]?.[1]
    expect(firstDelay).toBeGreaterThanOrEqual(100)
    expect(firstDelay).toBeLessThanOrEqual(150)
    sleepSpy.mockRestore()
  })
})
