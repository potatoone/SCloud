/**
 * 上传 API — 分片上传 / 秒传 / 断点续传。
 *
 * 对应后端接口（@see docs/features/upload.md）：
 * - POST   /upload/init      → 初始化上传 / 秒传检查
 * - POST   /upload/chunk     → 分片上传（multipart FormData）
 * - POST   /upload/complete   → 合并分片
 * - GET    /upload/status    → 查询已上传分片（断点续传）
 * - POST   /upload/abort     → 取消并清理临时分片
 */

import type { FileNode } from '@/types/file'
import { client, uploadChunk } from '@/lib/api/client'

// ============================================================
// 类型定义（与后端 API 文档契约一致）
// ============================================================

/** POST /upload/init 请求体 */
export interface UploadInitRequest {
  /** 目标目录路径（规范路径，如 "/docs"） */
  path: string
  /** 文件名 */
  name: string
  /** 文件大小（字节） */
  size: number
  /** 文件哈希（hex） */
  sha256: string
  /** 文件最后修改时间（Unix 秒） */
  mtime: number
}

/** POST /upload/init 响应（秒传命中） */
export interface UploadInitInstantResult {
  /** 是否秒传 */
  instant: true
  /** 秒传命中的文件节点 */
  node: FileNode
}

/** POST /upload/init 响应（需要上传） */
export interface UploadInitUploadResult {
  /** 上传会话 ID */
  uploadId: string
  /** 已上传的分片索引列表（断点续传） */
  uploaded: number[]
  /** 分片大小（字节） */
  chunkSize: number
}

/** POST /upload/init 响应（联合类型） */
export type UploadInitResult = UploadInitInstantResult | UploadInitUploadResult

/** 类型守卫：秒传命中 */
export function isInstantResult(
  r: UploadInitResult,
): r is UploadInitInstantResult {
  return (r as UploadInitInstantResult).instant === true
}

/** POST /upload/chunk 响应 */
export interface UploadChunkResult {
  /** 本次上传的分片索引 */
  index: number
  /** 已上传分片数 */
  uploaded: number
}

/** POST /upload/complete 请求体 */
export interface UploadCompleteRequest {
  uploadId: string
  path: string
  name: string
  sha256: string
}

/** POST /upload/complete 响应 */
export interface UploadCompleteResult {
  /** 合并后的文件节点 */
  node: FileNode
}

/** GET /upload/status 响应 */
export interface UploadStatusResult {
  /** 上传会话 ID */
  uploadId: string
  /** 已上传的分片索引列表 */
  uploaded: number[]
  /** 分片大小（字节） */
  chunkSize: number
  /** 总分片数 */
  total: number
}

// ============================================================
// API 函数
// ============================================================

/**
 * 初始化上传 / 秒传检查。
 * POST /upload/init
 */
export function initUpload(
  body: UploadInitRequest,
  signal?: AbortSignal,
): Promise<UploadInitResult> {
  return client.post<UploadInitResult>('/upload/init', body, { signal })
}

/**
 * 分片上传（multipart FormData）。
 * POST /upload/chunk
 *
 * @param uploadId 上传会话 ID
 * @param index 当前分片索引（从 0 开始）
 * @param total 总分片数
 * @param chunk 分片二进制数据
 * @param signal 取消信号
 */
export function uploadFileChunk(
  uploadId: string,
  index: number,
  total: number,
  chunk: Blob,
  signal?: AbortSignal,
): Promise<UploadChunkResult> {
  return uploadChunk<UploadChunkResult>('/upload/chunk', chunk, {
    uploadId,
    index: String(index),
    total: String(total),
  }, signal)
}

/**
 * 合并分片。
 * POST /upload/complete
 */
export function completeUpload(
  body: UploadCompleteRequest,
  signal?: AbortSignal,
): Promise<UploadCompleteResult> {
  return client.post<UploadCompleteResult>('/upload/complete', body, { signal })
}

/**
 * 查询上传进度（断点续传）。
 * GET /upload/status?uploadId=
 */
export function getUploadStatus(
  uploadId: string,
  signal?: AbortSignal,
): Promise<UploadStatusResult> {
  return client.get<UploadStatusResult>('/upload/status', {
    search: { uploadId },
    signal,
  })
}

/**
 * 取消上传并清理临时分片。
 * POST /upload/abort
 */
export function abortUpload(uploadId: string): Promise<void> {
  return client.post<void>('/upload/abort', { uploadId })
}
