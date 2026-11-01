/**
 * 用户自添加应用 API — 列表、创建、更新、删除。
 *
 * 对应后端接口：
 * - GET    /user/apps       → 当前用户自添加应用列表
 * - POST   /user/apps       → 创建自添加应用（返回含 id）
 * - PUT    /user/apps/:id   → 更新自添加应用
 * - DELETE /user/apps/:id   → 删除自添加应用
 *
 * 所有方法基于 lib/api/client.ts 封装，自动处理 token 刷新与错误解包。
 *
 * @see docs/architecture/frontend.md
 */
import { client, del } from '@/lib/api/client'

// ============================================================
// 类型定义
// ============================================================

/** 用户自添加应用 */
export interface CustomApp {
  id: string
  name: string
  /** lucide 图标名或图片 url */
  icon: string
  /** iframe src */
  url: string
  /** 是否注入云盘文件能力（postMessage） */
  enableFileApi?: boolean
}

/** 创建自添加应用请求体 */
export interface CreateCustomAppReq {
  name: string
  icon: string
  url: string
  enableFileApi?: boolean
}

/** 更新自添加应用请求体 */
export interface UpdateCustomAppReq {
  name?: string
  icon?: string
  url?: string
  enableFileApi?: boolean
}

// ============================================================
// API 方法
// ============================================================

export const appsApi = {
  /** 获取当前用户自添加应用列表 */
  list: (signal?: AbortSignal) =>
    client.get<CustomApp[]>('/user/apps', { signal }),

  /** 创建自添加应用 */
  create: (req: CreateCustomAppReq) =>
    client.post<CustomApp>('/user/apps', req),

  /** 更新自添加应用（后端仅注册 PATCH /user/apps/:id，PUT 会 404） */
  update: (id: string, req: UpdateCustomAppReq) =>
    client.patch<void>(`/user/apps/${encodeURIComponent(id)}`, req),

  /** 删除自添加应用 */
  remove: (id: string) =>
    del<void>(`/user/apps/${encodeURIComponent(id)}`),
}
