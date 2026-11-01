/**
 * API 客户端 — 统一入口。
 *
 * 本文件重新导出 lib/api/client.ts 的全部功能，
 * 保留 core/api.ts 路径以兼容旧引用。
 *
 * 功能：
 * 1. 基础路径 /api/v1（或直连后端地址）
 * 2. 自动解包 { code, message, data }
 * 3. 401 自动刷新 token，失败跳登录
 * 4. 支持 FormData、二进制下载、分片上传
 */
export {
  get,
  post,
  put,
  patch,
  del,
  request,
  requestBlob,
  uploadChunk,
  client,
} from '@/lib/api/client'

// 重新导出类型
export type { ApiResult } from '@/types/api'
export { ApiError } from '@/types/api'
