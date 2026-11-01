/** 统一响应体 */
export interface ApiResult<T> {
  code: number
  message: string
  data: T
}

/** 业务错误 */
export class ApiError extends Error {
  code: number
  /**
   * HTTP 状态码。
   * 仅当错误来自非 2xx 的 HTTP 响应时存在；纯业务错误（code 来自响应体）为 undefined。
   * 用于把"HTTP 状态"与"业务码"分开，避免重试判定把两者混为一谈。
   */
  httpStatus?: number
  constructor(code: number, message: string, httpStatus?: number) {
    super(message)
    this.name = 'ApiError'
    this.code = code
    this.httpStatus = httpStatus
  }
}
