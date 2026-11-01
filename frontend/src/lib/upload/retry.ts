/**
 * 重试工具 — 指数退避策略。
 *
 * 用于分片上传失败后自动重试：
 * - 每次重试间隔 = baseDelay * 2^attempt（指数退避）。
 * - 超过 maxRetries 次后抛出最后一次错误。
 * - 支持 AbortSignal 提前取消。
 */

/** 重试选项 */
export interface RetryOptions {
  /** 最大重试次数（不含首次执行） */
  maxRetries?: number
  /** 基础延迟（ms），首次重试等待 baseDelay，之后翻倍 */
  baseDelay?: number
  /** 最大延迟上限（ms），退避不超过此值 */
  maxDelay?: number
  /** 取消信号 */
  signal?: AbortSignal
}

/** 默认重试配置（与 lib/constants.ts UPLOAD 保持一致） */
const DEFAULT_MAX_RETRIES = 3
const DEFAULT_BASE_DELAY = 1000
const DEFAULT_MAX_DELAY = 30_000

/** 可重试的 HTTP 状态码（5xx 服务端错误 + 408/429） */
const RETRYABLE_STATUS_CODES = new Set([408, 429, 500, 502, 503, 504])

/** 判断是否为主动取消错误（DOMException 或 Error 上的 name==='AbortError'） */
function isAbortError(err: unknown): boolean {
  return (
    (err instanceof DOMException && err.name === 'AbortError') ||
    (err instanceof Error && err.name === 'AbortError')
  )
}

/**
 * 判断错误是否可重试。
 *
 * 判定顺序（避免把"主动取消"当成网络错误重试）：
 * 1. AbortError → 不可重试（优先于 TypeError 判断）。
 * 2. TypeError（fetch 网络断开，无 HTTP 状态）→ 可重试。
 * 3. 明确 HTTP 状态（ApiError.httpStatus 或第三方错误的 .status）→ 仅 408/429/5xx 可重试。
 * 4. 业务错误码：5xxx 视为服务端错误可重试；其余（如 1xxx/4xxx）不可重试。
 */
export function isRetryableError(err: unknown): boolean {
  // 1. 主动取消一律不重试
  if (isAbortError(err)) return false

  // 2. fetch 网络错误（无 HTTP 状态）
  if (err instanceof TypeError) return true

  if (!err || typeof err !== 'object') return false

  const e = err as { code?: unknown; status?: unknown; httpStatus?: unknown }

  // 3. 明确的 HTTP 状态
  const httpStatus =
    typeof e.httpStatus === 'number'
      ? e.httpStatus
      : typeof e.status === 'number'
        ? e.status
        : undefined
  if (httpStatus !== undefined) return RETRYABLE_STATUS_CODES.has(httpStatus)

  // 4. 业务错误码
  if (typeof e.code === 'number') {
    return RETRYABLE_STATUS_CODES.has(e.code) || (e.code >= 5000 && e.code < 6000)
  }
  return false
}

/**
 * 指数退避重试执行器。
 *
 * @param fn 要执行的异步函数
 * @param opts 重试选项
 * @returns fn 的返回值
 * @throws 超过最大重试次数后抛出最后一次错误
 */
export async function withRetry<T>(
  fn: (attempt: number) => Promise<T>,
  opts: RetryOptions = {},
): Promise<T> {
  const {
    maxRetries = DEFAULT_MAX_RETRIES,
    baseDelay = DEFAULT_BASE_DELAY,
    maxDelay = DEFAULT_MAX_DELAY,
    signal,
  } = opts

  let lastError: unknown

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    // 检查取消信号
    if (signal?.aborted) {
      throw new DOMException('Retry aborted', 'AbortError')
    }

    try {
      return await fn(attempt)
    } catch (err) {
      lastError = err

      // 不可重试的错误直接抛出
      if (!isRetryableError(err)) {
        throw err
      }

      // 已达最大重试次数
      if (attempt >= maxRetries) {
        throw err
      }

      // 计算退避延迟（指数退避 + 抖动）
      const exponential = baseDelay * Math.pow(2, attempt)
      const jitter = Math.random() * baseDelay * 0.5
      const delay = Math.min(exponential + jitter, maxDelay)

      // 等待退避延迟，期间可被取消
      await sleepCancellable(delay, signal)
    }
  }

  // 理论上不会到达（循环内已 return 或 throw）
  throw lastError
}

/**
 * 可取消的 sleep。
 * 如果 signal 被取消，立即 reject AbortError。
 */
function sleepCancellable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new DOMException('Sleep aborted', 'AbortError'))
  }

  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup()
      resolve()
    }, ms)

    function onAbort(): void {
      cleanup()
      clearTimeout(timer)
      reject(new DOMException('Sleep aborted', 'AbortError'))
    }

    function cleanup(): void {
      signal?.removeEventListener('abort', onAbort)
    }

    signal?.addEventListener('abort', onAbort)
  })
}
