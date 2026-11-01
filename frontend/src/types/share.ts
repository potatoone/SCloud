/**
 * 分享类型 — 冻结契约
 * 冻结契约：修改需与后端 DTO 同步（见 docs/api/README.md）
 *
 * 与后端 DTO 字段一一对应（snake_case → camelCase 由 BFF 序列化层转换）。
 * 后端模型见 sc_shares（docs/architecture/data-model.md）。
 */

/** 分享 */
export interface Share {
  id: string
  nodeId: string
  nodeName: string
  /**
   * 分享节点的完整虚拟路径。
   * 后端 DTO 一直返回该字段，此前类型契约漏声明；管理端展示与排查需要它。
   * 节点已删除时后端留空。
   */
  nodePath?: string
  isDir: boolean
  token: string
  url: string
  /**
   * 分享备注（必填，≤100 字符）。
   * 分享链接一旦发出就独立于 ACL 权限体系（改权限不会让它失效），备注因此是
   * 用户辨认"这条链接给谁、为何发"的唯一线索。
   */
  remark: string
  hasPassword: boolean
  expireAt: string | null
  maxDownloads: number | null
  downloads: number
  createdAt: string
  /** 属主 ID（管理端全站列表使用；用户侧列表里恒为自己） */
  ownerId?: string
  /** 属主用户名（管理端）；属主已注销时为空 */
  ownerName?: string
}

/** 创建分享请求（POST /shares） */
export interface ShareCreateReq {
  path: string
  /** 分享备注（必填，1-100 字符，后端强制校验） */
  remark: string
  password?: string
  expireAt?: string | null
  maxDownloads?: number | null
}

/** 分享状态筛选值，与后端 repository.ShareStatus* 一一对应 */
export type ShareStatus = 'active' | 'expired' | 'exhausted'

/**
 * 分享列表筛选条件（GET /shares 查询参数）。
 * 空字段一律不发送 —— client 的 buildUrl 会自动丢弃 undefined/空串。
 */
export interface ShareListFilter {
  /** 模糊匹配备注或分享路径 */
  keyword?: string
  status?: ShareStatus
  /** true=仅看有密码的，false=仅看免密 */
  hasPassword?: boolean
  /** 创建时间下界，YYYY-MM-DD 或 RFC3339 */
  from?: string
  /** 创建时间上界（含当天），YYYY-MM-DD 或 RFC3339 */
  to?: string
  /** 按分享人筛选（仅管理端 /admin/shares 支持） */
  ownerId?: string
  /** 按分享人用户名筛选（仅管理端；与 ownerId 二选一，ownerId 优先） */
  owner?: string
}
