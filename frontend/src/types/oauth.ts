/**
 * OAuth 类型 — 冻结契约
 * 冻结契约：修改需与后端 DTO 同步（见 docs/api/README.md）
 *
 * OAuthProvider 为配置派生类型（非 DB 表）；OAuthIdentity 对应 sc_external_identities。
 *
 * OAuthProvider 字段与 backend/internal/http/response/response.go 的
 * OAuthProviderDTO 一一对应：
 *   Provider string `json:"provider"`
 *   Name     string `json:"name"`
 *   Icon     string `json:"icon,omitempty"`
 * 注意：不是 id / enabled —— 后端只返回"已启用"的列表，
 * "启用与否"由接口本身保证，无需字段；拼跳转 URL 时用 provider。
 */

/** OAuth/OIDC 提供商（登录页渲染按钮用） */
export interface OAuthProvider {
  /** 提供商标识：github / google / oidc 等（后端字段名 provider，不是 id） */
  provider: string
  /** 显示名 */
  name: string
  /** 图标 url；后端 omitempty，可能缺省 */
  icon?: string
}

/** 已绑定的第三方身份 */
export interface OAuthIdentity {
  id: string // sc_external_identities.id
  provider: string
  externalId: string
  createdAt: string
}
