/**
 * OAuth / OIDC API — 身份提供商、绑定/解绑、已绑身份列表。
 *
 * 对应后端接口（@see docs/features/auth.md）：
 * - GET    /auth/oauth/providers           → 列出已启用的 provider（前端渲染按钮）
 * - GET    /auth/oauth/:provider           → 跳转到 IdP 授权页（登录，带 state）
 * - GET    /auth/oauth/:provider/callback  → IdP 回调，换 token + 签发本地 JWT
 * - POST   /auth/oauth/bind                → 已登录用户绑定第三方（两阶段，防 CSRF）：
 *     ① 发起：{ provider }             → { authorizeUrl }（服务端生成一次性 state，10 分钟有效）
 *     ② 完成：{ provider, code, state } → { identity }（state 必须与当前登录用户一致）
 * - DELETE /auth/oauth/bind/:identityId    → 解绑第三方身份
 * - GET    /auth/oauth/identities          → 我的已绑身份列表
 *
 * 类型契约见 types/oauth.ts（冻结，仅 import，不修改）。
 *
 * 所有方法基于 lib/api/client.ts 封装，自动处理 token 刷新与错误解包。
 */
import { client, del } from '@/lib/api/client'
import { clientApiBase } from '@/lib/env'
import type { OAuthProvider, OAuthIdentity } from '@/types/oauth'

// ============================================================
// 本地类型定义（不在冻结契约 types/*.ts 中，按需在此定义）
// ============================================================

/** 绑定第一阶段请求（POST /auth/oauth/bind，发起，不带 code） */
export interface OAuthBindStartReq {
  /** 提供商 id（如 github / google / oidc） */
  provider: string
}

/** 绑定第一阶段响应 */
export interface OAuthBindAuthorizeResult {
  /** 需要跳转到的 IdP 授权地址（服务端已内嵌一次性 state） */
  authorizeUrl: string
}

/** 绑定第二阶段请求（POST /auth/oauth/bind，完成，带 code + state） */
export interface OAuthBindCompleteReq {
  /** 提供商 id */
  provider: string
  /** IdP 回调返回的授权码 */
  code: string
  /** 发起阶段服务端生成的一次性 state（IdP 原样回传），必须与当前登录用户一致 */
  state: string
}

/** 绑定结果 */
export interface BindOAuthResult {
  /** 绑定后的身份记录 */
  identity: OAuthIdentity
}

// ============================================================
// API 方法
// ============================================================

export const oauthApi = {
  /** 列出已启用的 provider（登录页渲染按钮用） */
  listProviders: (signal?: AbortSignal) =>
    client.get<OAuthProvider[]>('/auth/oauth/providers', { signal }),

  /**
   * 跳转到 IdP 授权页（GET /auth/oauth/:provider）。
   * 该接口返回 302 重定向，前端通过 location.href 跳转。
   * 直接构造同源 BFF 地址，由浏览器携带 cookie 发起。
   */
  authorizeUrl: (provider: string, redirect?: string): string => {
    const base = clientApiBase.replace(/\/$/, '')
    const path = `/auth/oauth/${encodeURIComponent(provider)}`
    if (redirect) {
      const params = new URLSearchParams({ redirect })
      return `${base}${path}?${params.toString()}`
    }
    return `${base}${path}`
  },

  /**
   * 触发 OAuth 登录跳转（浏览器导航到 IdP）。
   * 成功后回调回前端 /oauth/success；失败回 /oauth/error?msg=...。
   */
  startLogin: (provider: string, redirect?: string): void => {
    if (typeof window !== 'undefined') {
      window.location.href = oauthApi.authorizeUrl(provider, redirect)
    }
  },

  /**
   * 绑定第一阶段：已登录用户请求 IdP 授权地址（POST /auth/oauth/bind，仅 { provider }）。
   * 服务端生成一次性 state（10 分钟有效、绑定当前登录用户）内嵌到返回的 authorizeUrl 中。
   * 调用方随后 `window.location.href = authorizeUrl` 跳转到 IdP；
   * 回跳后携 code + state 调用 bind() 完成绑定。
   */
  getBindAuthorizeUrl: (provider: string) =>
    client.post<OAuthBindAuthorizeResult>('/auth/oauth/bind', { provider } as OAuthBindStartReq),

  /**
   * 绑定第二阶段：IdP 回跳后携 code + state 完成绑定（POST /auth/oauth/bind）。
   * state 一次性、必须等于当前登录用户，否则服务端拒绝（防 CSRF）。
   */
  bind: (req: OAuthBindCompleteReq) =>
    client.post<BindOAuthResult>('/auth/oauth/bind', req),

  /**
   * 便捷方法：发起绑定（两阶段中的第一阶段）——请求 authorizeUrl 并立即跳转 IdP。
   */
  startBind: async (provider: string): Promise<void> => {
    const { authorizeUrl } = await oauthApi.getBindAuthorizeUrl(provider)
    if (typeof window !== 'undefined') window.location.href = authorizeUrl
  },

  /** 解绑第三方身份 */
  unbind: (identityId: string) =>
    del<void>(`/auth/oauth/bind/${encodeURIComponent(identityId)}`),

  /** 我的已绑身份列表 */
  listIdentities: (signal?: AbortSignal) =>
    client.get<OAuthIdentity[]>('/auth/oauth/identities', { signal }),
}
