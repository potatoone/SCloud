/**
 * 认证提供商 API — CRUD + 测试
 *
 * 类型：
 *   - email: SMTP 邮件发送
 *   - sms:   短信验证码
 *   - oauth: 第三方 OAuth/OIDC 登录
 */
import { get, post, patch, del } from '@/lib/api/client'

/** 认证提供商 */
export interface AuthProvider {
  id: string
  type: 'email' | 'sms' | 'oauth'
  name: string
  enabled: boolean
  config: Record<string, unknown>
  hasSecret: boolean
  sortOrder: number
}

/** 创建请求 */
export interface CreateAuthProviderReq {
  type: 'email' | 'sms' | 'oauth'
  name: string
  enabled: boolean
  config: Record<string, unknown>
  sortOrder?: number
}

export const authProvidersApi = {
  /** 列出所有数据库存储的提供商 */
  list: () => get<AuthProvider[]>('/admin/auth-providers/db'),

  /** 创建 */
  create: (req: CreateAuthProviderReq) => post<AuthProvider>('/admin/auth-providers', req),

  /** 更新 */
  update: (id: string, data: Record<string, unknown>) =>
    patch<AuthProvider>(`/admin/auth-providers/${id}`, data),

  /** 删除 */
  remove: (id: string) => del<void>(`/admin/auth-providers/${id}`),

  /** 测试连接 */
  test: (id: string) => post<{ message: string }>(`/admin/auth-providers/${id}/test`),
}
