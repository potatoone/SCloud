/**
 * 用户 API — 当前用户、资料更新、应用密码管理。
 *
 * 对应后端接口（@see docs/features/auth.md、docs/api/README.md）：
 * - GET    /user/profile             → 当前用户资料（与 /auth/me 互补，含可编辑字段）
 * - PATCH  /user/profile             → 更新昵称/邮箱/头像
 * - POST   /user/password            → 修改登录密码
 * - GET    /auth/app-passwords       → 应用密码列表（WebDAV 用）
 * - POST   /auth/app-passwords       → 创建应用密码（仅本次返回明文）
 * - DELETE /auth/app-passwords/:id   → 删除应用密码
 *
 * 应用密码归 auth 模块（路由注册见 backend/internal/http/router/routes.go），
 * 此前这里写成 /user/app-passwords（后端不存在该路径）导致整块功能 404。
 *
 * 类型契约见 types/user.ts（冻结，仅 import，不修改）。
 * 所有方法基于 lib/api/client.ts 封装，自动处理 token 刷新与错误解包。
 *
 * @see docs/api/README.md
 */
import { client, del } from '@/lib/api/client'
import type { User, AppPassword } from '@/types/user'

// ============================================================
// 本地类型定义（不在冻结契约 types/*.ts 中，按需在此定义）
// ============================================================

/** 更新资料请求体 */
export interface UpdateProfileReq {
  nickname?: string
  email?: string | null
  avatar?: string | null
}

/** 修改密码请求体 */
export interface ChangePasswordReq {
  /** 旧密码 */
  oldPassword: string
  /** 新密码 */
  newPassword: string
}

/** 创建应用密码请求体 */
export interface CreateAppPasswordReq {
  /** 用途标签（如 "WebDAV 电脑端"） */
  name: string
}

/**
 * 后端应用密码响应的原始结构。
 *
 * 注意字段名差异：后端 AppPasswordDTO 用 `lastUsed`（无时缺省），
 * 而冻结契约 types/user.ts 用 `lastUsedAt: string | null`
 * （见 backend/internal/http/response/response.go 的 AppPasswordDTO）。
 * 差异在 toAppPassword 一处收敛，不扩散到调用方。
 */
interface RawAppPassword {
  id: string
  name: string
  createdAt: string
  lastUsed?: string
  password?: string
}

/** 后端响应 → 前端冻结契约类型 */
function toAppPassword(raw: RawAppPassword): AppPassword {
  return {
    id: raw.id,
    name: raw.name,
    createdAt: raw.createdAt,
    lastUsedAt: raw.lastUsed ?? null,
    ...(raw.password ? { password: raw.password } : {}),
  }
}

// ============================================================
// API 方法
// ============================================================

export const userApi = {
  /** 获取当前用户可编辑资料 */
  getProfile: (signal?: AbortSignal) =>
    client.get<User>('/user/profile', { signal }),

  /** 更新资料（昵称/邮箱/头像） */
  updateProfile: (req: UpdateProfileReq) =>
    client.patch<User>('/user/profile', req),

  /** 修改登录密码 */
  changePassword: (req: ChangePasswordReq) =>
    client.post<void>('/user/password', req),

  // ---- 应用密码（WebDAV Basic 认证用，后端路径为 /auth/app-passwords） ----

  /** 应用密码列表 */
  listAppPasswords: async (signal?: AbortSignal): Promise<AppPassword[]> => {
    const raw = await client.get<RawAppPassword[]>('/auth/app-passwords', { signal })
    return (raw ?? []).map(toAppPassword)
  },

  /**
   * 创建应用密码。
   * 后端仅在此处返回明文密码一次（AppPassword.password），
   * 前端应提示用户立即保存，后续无法再查看。
   */
  createAppPassword: async (req: CreateAppPasswordReq): Promise<AppPassword> =>
    toAppPassword(await client.post<RawAppPassword>('/auth/app-passwords', req)),

  /** 删除应用密码 */
  deleteAppPassword: (id: string) =>
    del<void>(`/auth/app-passwords/${encodeURIComponent(id)}`),
}
