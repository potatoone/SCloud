import { type ApiResult, ApiError } from '@/types/api'
import { clientApiBase, env } from '@/lib/env'
import { isPublicPath } from '@/lib/constants'
import { t } from '@/stores/i18n-store'

/** 业务错误码:无操作权限(与后端 ErrCodeNoPermission 对齐)。 */
export const ERR_CODE_NO_PERMISSION = 2001

/**
 * API 错误钩子 — 由应用层注册,用于统一提示(典型:403 无权限)。
 *
 * 不在 client 内部直接弹 toast:client 是最底层的数据访问层,引入 UI 组件
 * 会形成 lib → components 的反向依赖。注册式钩子把"提示策略"留在应用层,
 * 同时保证所有 API 错误的提示口径统一,而不是各页面各写一套。
 */
let apiErrorHook: ((err: ApiError) => void) | null = null

/** 注册 / 注销 API 错误钩子(传 null 注销)。 */
export function setApiErrorHook(fn: ((err: ApiError) => void) | null): void {
  apiErrorHook = fn
}

function notifyApiError(err: ApiError): void {
  if (!apiErrorHook) return
  try {
    apiErrorHook(err)
  } catch {
    // 提示失败绝不能影响业务调用链
  }
}

/**
 * 统一抛错入口:先通知钩子,再抛出。
 * 所有错误出口都走这里,避免漏掉某一处导致提示口径不一致。
 */
function fail(code: number, message: string, httpStatus?: number): never {
  const err = new ApiError(code, message, httpStatus)
  notifyApiError(err)
  throw err
}

/**
 * fetch 封装 — 统一请求/响应处理。
 *
 * 职责：
 * 1. 基础路径：Vite 代理 /api/v1（开发）/ 同源 /api/v1（生产）/ 直连后端（可配）。
 * 2. 请求/响应统一 JSON，自动解包 { code, message, data }：
 *    - code === 0 → 返回 data。
 *    - code !== 0 → 抛 ApiError(code, message)。
 * 3. 401 自动刷新 token（/auth/refresh），失败则跳登录页。
 * 4. 流式/二进制单独导出 requestBlob、uploadChunk。
 */

/** 是否在浏览器环境 */
const isBrowser = typeof window !== 'undefined'

/** 内存中的 access token（不存 localStorage，安全考虑） */
let accessToken: string | null = null

/** 设置 access token（登录/刷新后调用） */
export function setAccessToken(token: string | null) {
  accessToken = token
}

/** 获取当前 access token */
export function getAccessToken(): string | null {
  return accessToken
}

/** token 刷新锁（防止并发刷新） */
let refreshPromise: Promise<boolean> | null = null

/**
 * 尝试刷新 token。
 * 通过 /auth/refresh 接口（cookie 自动携带）刷新令牌。
 * 成功返回 true，失败返回 false。
 */
async function refreshAuthToken(): Promise<boolean> {
  if (!isBrowser) return false

  // 防止并发刷新
  if (refreshPromise) return refreshPromise

  refreshPromise = (async () => {
    const base = clientApiBase.replace(/\/$/, '')
    try {
      // 多标签页会并发刷新，后端每次刷新都会轮转 refresh_token。
      // 若本次恰好拿到被其它标签页轮转掉的旧 token，退避后重试一次即可成功
      // （浏览器会自动带上最新的 cookie）。避免一次失败就跳登录页、
      // 从而取消在途的下载/预览请求。
      for (let attempt = 0; attempt < 2; attempt++) {
        if (attempt > 0) await new Promise((r) => setTimeout(r, 400))
        try {
          const resp = await fetch(`${base}/auth/refresh`, {
            method: 'POST',
            credentials: 'include',
            headers: { 'Content-Type': 'application/json' },
          })

          if (!resp.ok) continue

          const json: ApiResult<{ accessToken: string }> = await resp.json()
          if (json.code !== 0) continue

          // 存储 refresh 返回的新 access token
          if (json.data?.accessToken) {
            accessToken = json.data.accessToken
          }
          return true
        } catch {
          // 网络异常 → 进入下一次重试
        }
      }
      return false
    } finally {
      refreshPromise = null
    }
  })()

  return refreshPromise
}

/** 是否已发起登录跳转（防止并发 401 重复赋值 location 造成在途请求被反复取消） */
let redirecting = false

/**
 * 401 处理：尝试刷新 token，失败则跳登录页。
 * 在公开路径（login/register/oauth/share/lockscreen/setup）上不重定向，避免循环。
 */
async function handle401(): Promise<boolean> {
  const ok = await refreshAuthToken()
  if (ok || !isBrowser || redirecting) return ok

  const currentPath = window.location.pathname
  // 已在公开页 → 不重定向，让调用方自行处理 401
  if (isPublicPath(currentPath)) {
    return false
  }
  redirecting = true
  const fullPath = currentPath + window.location.search
  window.location.href = `/login?redirect=${encodeURIComponent(fullPath)}`
  // 跳转可能被 beforeunload 拦截（编辑器"留在页面"）或被浏览器扩展阻断:
  // 此时 redirecting 若永不复位,后续所有 401 都不再重定向,界面永久卡在
  // "登录已过期"却回不去登录页。超时复位对已成功的跳转无副作用（页面卸载）。
  setTimeout(() => { redirecting = false }, 3000)
  return false
}

/**
 * 构建完整 URL（含查询参数）。
 * @param path API 路径（如 '/files/list'）
 * @param search 查询参数对象
 */
function buildUrl(
  path: string,
  search?: Record<string, unknown>,
): string {
  const base = clientApiBase.replace(/\/$/, '')
  const p = path.startsWith('/') ? path : `/${path}`
  const url = `${base}${p}`

  if (!search) return url

  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(search)) {
    if (value === undefined || value === null) continue
    params.append(key, String(value))
  }
  const qs = params.toString()
  return qs ? `${url}?${qs}` : url
}

/** GET 请求的额外选项 */
interface GetOptions {
  search?: Record<string, unknown>
  signal?: AbortSignal
  /** 超时(ms);0 表示不限时;不传用默认 30s。长任务(zip/unzip/reindex)应传 LONG_TIMEOUT_MS。 */
  timeout?: number
}

/** 写请求（POST/PUT/PATCH/DELETE）的额外选项 */
interface WriteOptions {
  signal?: AbortSignal
  /** 超时(ms);0 表示不限时;不传用默认 30s。长任务(zip/unzip/reindex)应传 LONG_TIMEOUT_MS。 */
  timeout?: number
}

/** JSON 请求默认超时（30s）— 防止请求无限挂起 */
const REQUEST_TIMEOUT_MS = 30_000
/**
 * 长任务超时（10min）— zip/unzip/reindex 等由服务端异步执行、前端轮询状态的请求,
 * 不应在 30s 就被 AbortSignal 误杀（R4 P2: 长任务前端报失败但服务端仍在跑）。
 */
export const LONG_TIMEOUT_MS = 10 * 60_000

/**
 * 将用户 signal 与默认超时组合为一个 signal。
 * timeoutMs 为 0 表示不附加超时（仅受用户 signal 或网络控制）,用于长任务。
 * 优先使用 AbortSignal.any；不支持时手动组合。
 */
function withTimeout(signal?: AbortSignal | null, timeoutMs?: number): AbortSignal | undefined {
  const ms = timeoutMs ?? REQUEST_TIMEOUT_MS
  if (ms <= 0) {
    return signal ?? undefined
  }
  const timeoutSignal = AbortSignal.timeout(ms)
  if (!signal) return timeoutSignal
  if (typeof AbortSignal.any === 'function') {
    return AbortSignal.any([signal, timeoutSignal])
  }
  // 手动组合：任一源中止则中止组合 signal
  const controller = new AbortController()
  const abort = () => controller.abort()
  if (signal.aborted || timeoutSignal.aborted) {
    controller.abort()
    return controller.signal
  }
  signal.addEventListener('abort', abort, { once: true })
  timeoutSignal.addEventListener('abort', abort, { once: true })
  return controller.signal
}

/**
 * 核心请求函数（内部）。
 * 统一处理 JSON 请求/响应、401 刷新、错误解包。
 */
async function doRequest<T>(
  url: string,
  init: RequestInit,
  timeoutMs?: number,
): Promise<T> {
  const defaultHeaders: Record<string, string> = {
    'Content-Type': 'application/json',
  }

  // 设置 Authorization 头
  if (accessToken) {
    defaultHeaders['Authorization'] = `Bearer ${accessToken}`
  }

  // FormData 由浏览器自动设置 Content-Type（含 boundary）
  if (init.body instanceof FormData) {
    delete defaultHeaders['Content-Type']
  }

  const resp = await fetch(url, {
    ...init,
    signal: withTimeout(init.signal as AbortSignal | null | undefined, timeoutMs),
    headers: {
      ...defaultHeaders,
      ...init.headers,
    },
    credentials: 'include',
  })

  // 401 自动刷新重试
  if (resp.status === 401) {
    const refreshed = await handle401()
    if (refreshed) {
      // 重试原始请求（重建 headers，确保包含 refresh 后的新 access token）
      const retryHeaders: Record<string, string> = {
        'Content-Type': 'application/json',
      }
      if (accessToken) {
        retryHeaders['Authorization'] = `Bearer ${accessToken}`
      }
      if (init.body instanceof FormData) {
        delete retryHeaders['Content-Type']
      }
      const retryResp = await fetch(url, {
        ...init,
        signal: withTimeout(init.signal as AbortSignal | null | undefined, timeoutMs),
        headers: {
          ...retryHeaders,
          ...init.headers,
        },
        credentials: 'include',
      })
      return parseResponse<T>(retryResp)
    }
    fail(1001, t('api.sessionExpired', { default: '登录已过期，请重新登录' }))
  }

  return parseResponse<T>(resp)
}

/**
 * 解析响应体。
 */
async function parseResponse<T>(resp: Response): Promise<T> {
  // 204 No Content
  if (resp.status === 204) {
    return undefined as T
  }

  // 读取响应文本，避免空 body 时 .json() 抛出
  const text = await resp.text()
  if (!text) {
    // 空响应体 — 非 2xx 视为错误，2xx 视为无数据
    if (!resp.ok) {
      fail(resp.status, t('api.requestFailed', { status: resp.statusText || String(resp.status), default: '请求失败: {status}' }), resp.status)
    }
    return undefined as T
  }

  let json: ApiResult<T>
  try {
    json = JSON.parse(text)
  } catch {
    // 响应不是合法 JSON（可能是代理错误页面）
    fail(resp.status, t('api.nonJsonResponse', { status: String(resp.status), default: '服务器返回了非 JSON 响应 (HTTP {status})' }), resp.status)
  }

  if (json.code !== 0) {
    // 文案由后端下发(已按后端语言策略生成),这里只负责统一通知与抛出
    fail(json.code, json.message)
  }

  return json.data
}

// ============================================================
// 公开 API
// ============================================================

/**
 * 通用请求（低层级），可传任意 RequestInit。
 * @param path API 路径（如 '/files/list'）
 * @param opts RequestInit
 * @returns 解包后的 data（类型 T）
 */
export async function request<T>(
  path: string,
  opts?: RequestInit,
  timeoutMs?: number,
): Promise<T> {
  const url = buildUrl(path)
  return doRequest<T>(url, opts ?? {}, timeoutMs)
}

/**
 * GET 请求。
 */
export function get<T>(
  path: string,
  opts?: GetOptions,
): Promise<T> {
  const url = buildUrl(path, opts?.search)
  return doRequest<T>(url, {
    method: 'GET',
    signal: opts?.signal,
  }, opts?.timeout)
}

/**
 * POST 请求。
 */
export function post<T>(
  path: string,
  body?: unknown,
  opts?: WriteOptions,
): Promise<T> {
  return request<T>(path, {
    method: 'POST',
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: opts?.signal,
  }, opts?.timeout)
}

/**
 * PUT 请求。
 */
export function put<T>(
  path: string,
  body?: unknown,
  opts?: WriteOptions,
): Promise<T> {
  return request<T>(path, {
    method: 'PUT',
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: opts?.signal,
  }, opts?.timeout)
}

/**
 * PATCH 请求。
 */
export function patch<T>(
  path: string,
  body?: unknown,
  opts?: WriteOptions,
): Promise<T> {
  return request<T>(path, {
    method: 'PATCH',
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: opts?.signal,
  }, opts?.timeout)
}

/**
 * DELETE 请求。
 */
export function del<T>(
  path: string,
  opts?: WriteOptions,
): Promise<T> {
  return request<T>(path, {
    method: 'DELETE',
    signal: opts?.signal,
  }, opts?.timeout)
}

/**
 * 代理链路失败时的直连回退前缀。
 *
 * 开发环境前端走 Vite 代理（/api → 后端）。若该链路上的某层中断了响应，
 * 浏览器侧表现为 net::ERR_FAILED / TypeError: Failed to fetch。
 * 同源代理模式下取后端地址作为回退前缀；已是直连模式则为空。
 *
 * 注意：本模块会被 Node 环境的协作测试（vitest.collab.config.ts）直接导入，
 * 模块顶层不得无条件访问 window，否则导入即抛 ReferenceError。
 */
// 回退端口跟随 VITE_API_URL 而非写死 :8080:自定义后端端口时,同源代理
// 与直连回退必须指向同一实例,否则代理能通、回退却打到默认端口。
const apiFallbackPort = (() => {
  try {
    return new URL(env.apiUrl).port || '8080'
  } catch {
    return '8080'
  }
})()

const directFallbackPrefix =
  import.meta.env.DEV && !clientApiBase.startsWith('http') && typeof window !== 'undefined'
    ? `${window.location.protocol}//${window.location.hostname}:${apiFallbackPort}`
    : ''

/**
 * 二进制请求（带直连回退）。
 *
 * 网络级失败（区别于 HTTP 4xx/5xx）时改用后端地址直连重试一次：
 * 后端 CORS 已允许开发端口，并暴露 Content-Disposition / Content-Length。
 */
async function fetchBlob(
  url: string,
  opts: RequestInit | undefined,
  headers: Record<string, string>,
): Promise<Response> {
  const init: RequestInit = {
    ...opts,
    credentials: 'include',
    headers: { ...headers, ...(opts?.headers as Record<string, string> | undefined) },
  }
  try {
    return await fetch(url, init)
  } catch (err) {
    // 主动取消（AbortError）不走直连回退，直接抛出
    if (err instanceof DOMException && err.name === 'AbortError') throw err
    if (!directFallbackPrefix || url.startsWith('http')) throw err
    return fetch(`${directFallbackPrefix}${url}`, init)
  }
}

/**
 * 二进制/Blob 请求（下载文件等）。
 * 返回 Blob + 响应头（用于获取文件名等）。
 */
export async function requestBlob(
  path: string,
  opts?: RequestInit,
): Promise<{ blob: Blob; headers: Headers }> {
  const url = buildUrl(path)

  const headers: Record<string, string> = {}
  if (accessToken) {
    headers['Authorization'] = `Bearer ${accessToken}`
  }

  const resp = await fetchBlob(url, opts, headers)

  if (resp.status === 401) {
    const refreshed = await handle401()
    if (refreshed) {
      // 重新构建 headers（含刷新后的新 token），避免递归 401 循环
      const retryHeaders: Record<string, string> = {}
      if (accessToken) retryHeaders['Authorization'] = `Bearer ${accessToken}`
      const retryResp = await fetchBlob(buildUrl(path), opts, retryHeaders)
      if (!retryResp.ok) {
        fail(retryResp.status, t('api.requestFailed', { status: retryResp.statusText, default: '请求失败: {status}' }), retryResp.status)
      }
      const retryBlob = await retryResp.blob()
      return { blob: retryBlob, headers: retryResp.headers }
    }
    fail(1001, t('api.sessionExpired', { default: '登录已过期，请重新登录' }))
  }

  if (!resp.ok) {
    fail(resp.status, t('api.requestFailed', { status: resp.statusText, default: '请求失败: {status}' }), resp.status)
  }

  const blob = await resp.blob()
  return { blob, headers: resp.headers }
}

/** 分片大小：单次响应体越大，越容易被中间层中断（实测 >2MB 起开始出问题）。 */
const MEDIA_CHUNK_SIZE = 2 * 1024 * 1024

/** 分片失败时的重试次数（网络级错误）。 */
const CHUNK_RETRY = 2

/**
 * 分片拉取大文件（音频预览 / 下载）。
 *
 * 背景：本机环境下「单个响应体过大」的请求会被中断，表现为
 * `net::ERR_FAILED 200 (OK)` / `TypeError: Failed to fetch`，且只有小文件能成功。
 * （已排除后端：同 URL 用 curl 可拿到完整字节；也已排除 FlClash 系统代理。）
 * 这里先探测总长度，再用若干带 Range 的小请求拼接，规避单次响应体过大；
 * 后端 /preview 与 /files/download 均原生支持 Range（返回 206）。
 *
 * 不支持 Range（无 Content-Range）时回退为一次性请求。
 */
/** 分片下载选项：在标准 RequestInit 基础上扩展进度回调（仅支持 Range 时有效） */
export interface ChunkedBlobOptions extends RequestInit {
  onProgress?: (loaded: number, total: number) => void
}

export async function requestChunkedBlob(
  path: string,
  opts?: ChunkedBlobOptions,
): Promise<{ blob: Blob; headers: Headers }> {
  const baseHeaders = (opts?.headers as Record<string, string> | undefined) ?? {}
  const onProgress = opts?.onProgress

  // 探测：bytes=0-0 只取 1 字节。
  // - 返回 206（支持 Range）→ 从 Content-Range 读总长度，走分片路径
  // - 返回 200（不支持 Range）→ 响应体即完整文件，直接使用，避免整文件下载两遍
  // 探测本身可能因 401/403/5xx/网络中断而抛错:此时退化为不带 Range 的
  // 整文件单次下载,避免整个下载链路因一次探测失败而直接失败。
  let probe: { blob: Blob; headers: Headers }
  try {
    probe = await requestBlob(path, {
      ...opts,
      headers: { ...baseHeaders, Range: 'bytes=0-0' },
    })
  } catch {
    return requestBlob(path, opts)
  }
  const contentRange = probe.headers.get('Content-Range')
  if (!contentRange) {
    // 无 Range 支持：探测响应已是完整文件
    return probe
  }
  const total = Number(/\/(\d+)\s*$/.exec(contentRange)?.[1])

  // 长度未知 / 小文件 → 一次性请求（探测仅浪费 1 字节）。
  if (!Number.isFinite(total) || total <= MEDIA_CHUNK_SIZE) {
    return requestBlob(path, opts)
  }

  const contentType = probe.headers.get('Content-Type') || probe.blob.type || 'application/octet-stream'

  // 分片拉取。优先 OPFS：边下边写临时文件，分片不全量驻留内存；
  // 不支持 OPFS 时回退内存合并（尽快合并释放）。
  const opfsWriter = await tryOpenOpfsWriter()
  const parts: Blob[] = []
  let loaded = 0

  for (let start = 0; start < total; start += MEDIA_CHUNK_SIZE) {
    const end = Math.min(start + MEDIA_CHUNK_SIZE - 1, total - 1)
    let lastErr: unknown
    for (let attempt = 0; attempt <= CHUNK_RETRY; attempt++) {
      try {
        const { blob } = await requestBlob(path, {
          ...opts,
          headers: { ...baseHeaders, Range: `bytes=${start}-${end}` },
        })
        if (opfsWriter) await opfsWriter.write(blob)
        else parts.push(blob)
        loaded += blob.size
        onProgress?.(loaded, total)
        lastErr = undefined
        break
      } catch (err) {
        lastErr = err
      }
    }
    if (lastErr) {
      await opfsWriter?.cleanup()
      // 分片重试耗尽:丢弃已合并的分片,退化为整文件单次下载作为最后兜底;
      // 若整文件同样失败,抛回原始分片错误以便上层识别真实原因。
      try {
        return await requestBlob(path, opts)
      } catch {
        throw lastErr
      }
    }
  }

  if (opfsWriter) {
    const file = await opfsWriter.finish()
    return { blob: file, headers: probe.headers }
  }

  // 内存回退：立即合并，让分片引用尽早释放
  return { blob: new Blob(parts, { type: contentType }), headers: probe.headers }
}

// ============================================================
// OPFS 合并支持
// ============================================================

interface OpfsWriter {
  write(blob: Blob): Promise<void>
  /** 关闭写入并返回 File */
  finish(): Promise<File>
  /** 中止时清理临时文件 */
  cleanup(): Promise<void>
}

/** 尝试打开 OPFS 临时文件写入器；不支持或失败时返回 null */
async function tryOpenOpfsWriter(): Promise<OpfsWriter | null> {
  try {
    if (typeof navigator === 'undefined' || !navigator.storage?.getDirectory) return null
    const root = await navigator.storage.getDirectory()
    const name = `.scloud-blob-merge-${Date.now()}-${Math.random().toString(36).slice(2)}`
    const handle = await root.getFileHandle(name, { create: true })
    const writable = await handle.createWritable()
    let finished = false
    return {
      async write(blob) {
        await writable.write(blob)
      },
      async finish() {
        await writable.close()
        finished = true
        const file = await handle.getFile()
        // File 对象已持有数据引用，可安全移除临时条目
        try { await root.removeEntry(name) } catch { /* ignore */ }
        return file
      },
      async cleanup() {
        try { if (!finished) await (writable as unknown as { abort: () => Promise<void> }).abort() } catch { /* ignore */ }
        try { await root.removeEntry(name) } catch { /* ignore */ }
      },
    }
  } catch {
    return null
  }
}

/**
 * 上传分片。
 *
 * @param path 上传接口路径
 * @param chunk 分片数据
 * @param extra 额外表单字段
 * @param signal 取消信号
 * @returns 后端响应（已解包 data）
 */
export async function uploadChunk<T>(
  path: string,
  chunk: Blob,
  extra?: Record<string, string>,
  signal?: AbortSignal,
): Promise<T> {
  const url = buildUrl(path)

  const formData = new FormData()
  if (extra) {
    for (const [key, value] of Object.entries(extra)) {
      formData.append(key, value)
    }
  }
  formData.append('chunk', chunk)

  const headers: Record<string, string> = {}
  if (accessToken) {
    headers['Authorization'] = `Bearer ${accessToken}`
  }

  const resp = await fetch(url, {
    method: 'POST',
    body: formData,
    credentials: 'include',
    signal,
    headers,
  })

  if (resp.status === 401) {
    const refreshed = await handle401()
    if (refreshed) {
      // 重试时重建 headers（含刷新后的新 token），避免递归 401 循环
      const retryHeaders: Record<string, string> = {}
      if (accessToken) retryHeaders['Authorization'] = `Bearer ${accessToken}`
      const retryFormData = new FormData()
      if (extra) {
        for (const [key, value] of Object.entries(extra)) {
          retryFormData.append(key, value)
        }
      }
      retryFormData.append('chunk', chunk)
      const retryResp = await fetch(buildUrl(path), {
        method: 'POST',
        body: retryFormData,
        credentials: 'include',
        signal,
        headers: retryHeaders,
      })
      return parseResponse<T>(retryResp)
    }
    fail(1001, t('api.sessionExpired', { default: '登录已过期，请重新登录' }))
  }

  return parseResponse<T>(resp)
}

/**
 * 覆盖保存二进制文件内容（PUT，body 为原始字节）。
 * 用于自研文档编辑器（swd/sxl/spt）保存；响应已解包 data。
 */
export async function putBinary<T>(
  path: string,
  body: Blob,
  search?: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<T> {
  const url = buildUrl(path, search)
  const headers: Record<string, string> = {}
  if (accessToken) {
    headers['Authorization'] = `Bearer ${accessToken}`
  }

  const resp = await fetch(url, {
    method: 'PUT',
    body,
    credentials: 'include',
    signal,
    headers,
  })

  if (resp.status === 401) {
    const refreshed = await handle401()
    if (refreshed) {
      // 重试时重建 headers（含刷新后的新 token），避免递归 401 循环
      const retryHeaders: Record<string, string> = {}
      if (accessToken) retryHeaders['Authorization'] = `Bearer ${accessToken}`
      const retryResp = await fetch(buildUrl(path, search), {
        method: 'PUT',
        body,
        credentials: 'include',
        signal,
        headers: retryHeaders,
      })
      return parseResponse<T>(retryResp)
    }
    fail(1001, t('api.sessionExpired', { default: '登录已过期，请重新登录' }))
  }

  return parseResponse<T>(resp)
}

/**
 * 导出 API client 对象，便于链式调用风格。
 */
export const client = {
  get,
  post,
  put,
  patch,
  delete: del,
  request,
  requestBlob,
  putBinary,
  uploadChunk,
}
