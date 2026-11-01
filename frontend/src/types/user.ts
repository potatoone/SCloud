/** 用户 */
export interface User {
  id: string
  username: string
  nickname: string
  email: string | null
  avatar: string | null
  role: 'admin' | 'user'
  quotaBytes: number
  usedBytes: number
  groups: { id: string; name: string }[]
}

/** WebDAV 应用密码 */
export interface AppPassword {
  id: string
  name: string
  createdAt: string
  lastUsedAt: string | null
  password?: string
}
