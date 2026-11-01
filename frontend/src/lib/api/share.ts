/**
 * 分享相关 API — 创建/列表/更新/取消分享，以及公开访问（校验/浏览/下载）。
 *
 * @see docs/features/share.md
 *
 * 所有方法基于 lib/api/client.ts 封装，自动处理 token 刷新与错误解包。
 * 管理接口（/shares）需登录；公开访问（/s/:token）无需登录。
 */
import { client, del, requestChunkedBlob } from '@/lib/api/client'
import { clientApiBase } from '@/lib/env'
import { saveBlob, filenameFromDisposition } from '@/lib/api/files'
import type { Share, ShareCreateReq, ShareListFilter } from '@/types/share'
import type { NodeType } from '@/types/file'

// ============================================================
// 本地类型定义（不在冻结契约 types/*.ts 中，按需在此定义）
// ============================================================

/** 创建分享响应（POST /shares 返回） */
export interface ShareCreateResult {
  id: string
  token: string
  url: string
  hasPassword: boolean
}

/** 更新分享请求（PATCH /shares/:id） */
export interface ShareUpdateReq {
  /** 新备注；备注为必填项，后端拒绝改成空串 */
  remark?: string
  /** 新密码；传空字符串或 null 表示移除密码保护 */
  password?: string | null
  /** 过期时间 ISO8601；null 表示永久 */
  expireAt?: string | null
  /** 最大下载次数；null 表示不限 */
  maxDownloads?: number | null
}

/** 分享列表响应（GET /shares） */
export interface ShareListResult {
  items: Share[]
  total: number
}

/** 公开分享元信息（GET /s/:token 返回） */
export interface ShareMeta {
  /** 分享节点名称 */
  name: string
  /** 是否目录 */
  isDir: boolean
  /** 是否需要密码（当前请求未携带 verify cookie 时为 true） */
  needPassword: boolean
  /** 过期时间 ISO8601；null 表示永久 */
  expireAt: string | null
}

/** 密码校验响应（POST /s/:token/verify 返回） */
export interface ShareVerifyResult {
  /** 是否验证成功 */
  verified: boolean
}

/** 公开分享文件列表项（GET /s/:token/list 返回，FileNode 精简版） */
export interface ShareFileItem {
  name: string
  path: string
  type: NodeType
  size: number
  mime: string
  ext: string
  updatedAt: string
}

/** 公开分享文件列表响应 */
export interface ShareFileListResult {
  items: ShareFileItem[]
  total: number
}

// ============================================================
// API 方法
// ============================================================

export const shareApi = {
  // ----------------------------------------------------------
  // 管理接口（需登录）
  // ----------------------------------------------------------

  /** 创建分享 */
  create: (req: ShareCreateReq) =>
    client.post<ShareCreateResult>('/shares', req),

  /**
   * 我的分享列表（服务端分页；后端默认 pageSize=50、上限 500）。
   *
   * filter 中的空字段不会被发送（client.buildUrl 丢弃 undefined 与空串），
   * 后端据此理解为"该维度不限制"，因此调用方无需手动剔除空值。
   */
  list: (page = 1, pageSize = 50, filter: ShareListFilter = {}) =>
    client.get<ShareListResult>('/shares', { search: { page, pageSize, ...filter } }),

  /** 更新分享（密码/有效期/下载限额） */
  update: (id: string, req: ShareUpdateReq) =>
    client.patch<void>(`/shares/${encodeURIComponent(id)}`, req),

  /** 取消分享（token 立即失效） */
  delete: (id: string) =>
    del<void>(`/shares/${encodeURIComponent(id)}`),

  // ----------------------------------------------------------
  // 公开访问（无需登录）
  // ----------------------------------------------------------

  /** 获取分享元信息 + 是否需密码 */
  getMeta: (token: string) =>
    client.get<ShareMeta>(`/s/${encodeURIComponent(token)}`),

  /** 提交密码校验（成功后下发短期访问 cookie） */
  verify: (token: string, password: string) =>
    client.post<ShareVerifyResult>(
      `/s/${encodeURIComponent(token)}/verify`,
      { password },
    ),

  /** 浏览分享目录（后端支持 page/pageSize 分页：page 从 1 起，pageSize 默认 50，上限 500） */
  listDir: (token: string, path: string, page = 1, pageSize = 50) =>
    client.get<ShareFileListResult>(
      `/s/${encodeURIComponent(token)}/list`,
      { search: { path, page, pageSize } },
    ),

  /** 构建下载 URL（用于 <a href> 直接触发下载） */
  downloadUrl: (token: string, path: string) =>
    `${clientApiBase.replace(/\/$/, '')}/s/${encodeURIComponent(token)}/download?path=${encodeURIComponent(path)}`,

  /** 下载分享文件/目录 zip（返回 Blob + 响应头）；大文件分片拉取 */
  download: (token: string, path: string) =>
    requestChunkedBlob(
      `/s/${encodeURIComponent(token)}/download?path=${encodeURIComponent(path)}`,
    ),
}

// ============================================================
// 工具函数
// ============================================================

/**
 * 触发浏览器下载分享文件/目录 zip。
 * 从响应头 Content-Disposition 解析文件名，回退到路径末尾段。
 *
 * @param token 分享 token
 * @param path  分享内相对路径
 */
export async function downloadShareFile(
  token: string,
  path: string,
): Promise<void> {
  const { blob, headers } = await shareApi.download(token, path)
  saveBlob(blob, filenameFromDisposition(headers.get('Content-Disposition'), path))
}
