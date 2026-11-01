/**
 * 文件哈希计算 — 分片增量 SHA-256。
 *
 * 设计要点：
 * 1. 使用 crypto.subtle.digest('SHA-256') 逐块增量计算，与后端 SHA256Reader 对齐。
 * 2. 输出 hex 格式的文件指纹，作为秒传/断点续传的标识。
 * 3. 支持进度回调和 AbortSignal 取消。
 * 4. 空文件返回 SHA-256 空哈希（非空字符串）。
 */

import { UPLOAD } from '@/lib/constants'
import { Sha256Incremental } from '@/lib/upload/sha256'

/** 哈希进度回调 */
export interface HashProgress {
  /** 已处理字节数 */
  loaded: number
  /** 文件总大小 */
  total: number
  /** 进度百分比（0–100） */
  percent: number
}

/** 哈希计算选项 */
export interface HashOptions {
  /** 进度回调（每块处理完调用） */
  onProgress?: (progress: HashProgress) => void
  /** 取消信号 */
  signal?: AbortSignal
  /** 分片大小（默认使用 UPLOAD.chunkSize） */
  chunkSize?: number
}

/**
 * 将 Blob 切片读取为 ArrayBuffer（可取消）。
 */
function readChunkAsArrayBuffer(
  blob: Blob,
  signal?: AbortSignal,
): Promise<ArrayBuffer> {
  if (signal?.aborted) {
    return Promise.reject(new DOMException('Read aborted', 'AbortError'))
  }

  return new Promise<ArrayBuffer>((resolve, reject) => {
    const reader = new FileReader()

    function onAbort(): void {
      reader.abort()
    }

    function cleanup(): void {
      signal?.removeEventListener('abort', onAbort)
      reader.removeEventListener('load', onLoad)
      reader.removeEventListener('error', onError)
      reader.removeEventListener('abort', onAbortEvent)
    }

    function onLoad(): void {
      cleanup()
      resolve(reader.result as ArrayBuffer)
    }

    function onError(): void {
      cleanup()
      reject(reader.error ?? new Error('FileReader error'))
    }

    function onAbortEvent(): void {
      cleanup()
      reject(new DOMException('Read aborted', 'AbortError'))
    }

    signal?.addEventListener('abort', onAbort)
    reader.addEventListener('load', onLoad)
    reader.addEventListener('error', onError)
    reader.addEventListener('abort', onAbortEvent)
    reader.readAsArrayBuffer(blob)
  })
}

/** ArrayBuffer → 小写 hex 字符串 */
function bufferToHex(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer)
  const hex: string[] = []
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]!
    hex.push(b.toString(16).padStart(2, '0'))
  }
  return hex.join('')
}

/**
 * WebCrypto 全量路径的文件大小上限（32MB）。
 * Web Crypto API 不支持流式增量 digest（MDN 明确说明必须将完整数据读入内存），
 * 小文件走 crypto.subtle（硬件加速、更快、内存可接受）；
 * 大文件走纯 JS 增量哈希（内存 O(1)，避免 2GB 文件 = 2GB 堆峰值导致页面崩溃）。
 */
const WEBCRYPTO_MAX_SIZE = 32 * 1024 * 1024

/**
 * 计算文件 SHA-256（流式，内存 O(1)）。
 *
 * - 小文件（<= 32MB）且在安全上下文：一次性读入后走 crypto.subtle.digest（硬件加速）。
 * - 大文件 / 非安全上下文：按分片循环喂入 Sha256Incremental（纯 JS 增量实现），
 *   输出与 WebCrypto 及后端 SHA256Reader 完全一致。
 */
async function hashWithSHA256(
  file: File,
  opts: HashOptions,
): Promise<string> {
  const chunkSize = opts.chunkSize ?? UPLOAD.chunkSize
  const total = file.size

  // 非安全上下文（内网以 http://IP 访问）下浏览器不提供 crypto.subtle，
  // 直接走纯 JS 流式路径；小文件且安全上下文可用 WebCrypto 一次算完。
  const canUseWebCrypto =
    total <= WEBCRYPTO_MAX_SIZE &&
    typeof crypto !== 'undefined' &&
    !!crypto.subtle

  if (canUseWebCrypto) {
    const merged = new Uint8Array(total)
    let loaded = 0
    while (loaded < total) {
      if (opts.signal?.aborted) {
        throw new DOMException('Hash aborted', 'AbortError')
      }
      const end = Math.min(loaded + chunkSize, total)
      const chunk = file.slice(loaded, end)
      const buf = await readChunkAsArrayBuffer(chunk, opts.signal)
      merged.set(new Uint8Array(buf), loaded)
      loaded = end
      opts.onProgress?.({
        loaded,
        total,
        percent: total > 0 ? Math.round((loaded / total) * 100) : 100,
      })
    }
    const digest = await crypto.subtle.digest('SHA-256', merged)
    return bufferToHex(digest)
  }

  // 大文件流式路径：逐分片喂入增量哈希器，内存只保留分片 + 64 字节块缓冲
  const hasher = new Sha256Incremental()
  let loaded = 0
  while (loaded < total) {
    if (opts.signal?.aborted) {
      throw new DOMException('Hash aborted', 'AbortError')
    }
    const end = Math.min(loaded + chunkSize, total)
    const chunk = file.slice(loaded, end)
    const buf = await readChunkAsArrayBuffer(chunk, opts.signal)
    hasher.update(new Uint8Array(buf))
    loaded = end

    opts.onProgress?.({
      loaded,
      total,
      percent: total > 0 ? Math.round((loaded / total) * 100) : 100,
    })
  }
  return hasher.digestHex()
}

/**
 * 计算文件哈希（对外主入口）。
 *
 * 使用 crypto.subtle.digest('SHA-256') 计算文件的 SHA-256 哈希，
 * 与后端 crypto.SHA256Reader 对齐。
 *
 * @param file 要计算哈希的文件
 * @param opts 进度回调 / 取消信号 / 自定义分片大小
 * @returns hex 格式的 SHA-256 哈希字符串
 */
export async function computeFileHash(
  file: File,
  opts: HashOptions = {},
): Promise<string> {
  return hashWithSHA256(file, opts)
}
