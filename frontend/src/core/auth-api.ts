/** 认证 API */
import { get, post } from '@/lib/api/client'
import type { User } from '@/types/user'

export interface LoginReq { username: string; password: string }
export interface LoginResult { user: User; accessToken: string }
export interface RegisterReq {
  username: string; password: string; nickname?: string; email?: string
}
export interface ForgotPasswordReq {
  username: string
}
export interface ResetPasswordReq {
  username: string; code: string; newPassword: string
}
export interface UnlockReq {
  pin: string
}
export interface SetLockPINReq {
  pin: string
  oldPin?: string
}
export interface CheckSessionResult {
  valid: boolean
  user?: User
}
export interface LockPINStatusResult {
  /** 是否已设置锁屏 PIN */
  hasPin: boolean
}

export const authApi = {
  login: (req: LoginReq) => post<LoginResult>('/auth/login', req),
  register: (req: RegisterReq) => post<void>('/auth/register', req),
  forgotPassword: (req: ForgotPasswordReq) => post<{ devCode?: string }>('/auth/forgot-password', req),
  resetPassword: (req: ResetPasswordReq) => post<void>('/auth/reset-password', req),
  logout: () => post<void>('/auth/logout'),
  me: (signal?: AbortSignal) => get<LoginResult>('/auth/me', { signal }),
  /** PIN 解锁已登录用户 */
  unlock: (req: UnlockReq) => post<LoginResult>('/auth/unlock', req),
  /** 检查当前会话是否有效 */
  checkSession: () => get<CheckSessionResult>('/auth/session-check'),
  /** 设置/修改锁屏 PIN（已设置时需提供 oldPin） */
  setLockPIN: (req: SetLockPINReq) => post<{ message: string }>('/auth/lock-pin', req),
  /** 查询锁屏 PIN 是否已设置（只读；需登录） */
  getLockPINStatus: (signal?: AbortSignal) =>
    get<LockPINStatusResult>('/auth/lock-pin/status', { signal }),
}
