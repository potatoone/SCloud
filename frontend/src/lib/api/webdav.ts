/**
 * WebDAV API — 获取当前用户的 WebDAV 挂载信息。
 *
 * 对应后端接口（@see docs/features/webdav.md）：
 * - GET /webdav/info → { url, username }
 *
 * 挂载信息展示入口在个人资料页的应用密码区块（pages/profile.ts），
 * 该区块同时负责创建 WebDAV 所需的「应用密码」（Basic 认证密码，
 * 非登录密码。应用密码管理见 lib/api/user.ts）。
 */
import { client } from '@/lib/api/client'

// ============================================================
// 本地类型定义
// ============================================================

/** WebDAV 挂载信息（字段与后端 response.WebDAVInfoDTO 一一对应） */
export interface WebdavInfo {
  /** 挂载地址（含用户名路径，如 https://host/dav/alice） */
  url: string
  /** 登录用户名：WebDAV Basic 认证的用户名（密码使用应用密码） */
  username: string
}

// ============================================================
// API 方法
// ============================================================

export const webdavApi = {
  /** 获取 WebDAV 挂载地址与用户名 */
  info: (signal?: AbortSignal) =>
    client.get<WebdavInfo>('/webdav/info', { signal }),
}
