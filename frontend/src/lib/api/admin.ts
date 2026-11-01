/**
 * 管理后台 API — 用户/组/存储/统计/组织架构同步。
 *
 * 对应后端接口（@see docs/api/README.md）：
 * - GET   /admin/users                → 用户列表
 * - PATCH /admin/users/:id            → 修改用户（状态/配额/角色）
 * - GET   /admin/groups               → 组列表
 * - POST  /admin/groups               → 创建组
 * - GET   /admin/storage              → 存储后端列表
 * - POST  /admin/storage              → 新增存储后端
 * - PATCH /admin/storage/:id          → 修改存储后端
 * - GET   /admin/stats                → 统计（用量/活跃）
 * - GET   /admin/stats/system         → 系统全局统计（读 Redis 缓存）
 * - GET   /admin/stats/users          → 用户空间排行
 * - GET   /admin/stats/storage        → 存储后端用量
 * - GET   /admin/stats/filetypes      → 文件类型分布
 * - GET   /admin/stats/trend          → 趋势图（读快照表）
 * - GET   /admin/stats/status         → 统计器运行状态
 * - GET   /admin/org-sync/status      → 上次同步结果
 * - POST  /admin/org-sync/run         → 手动触发一次同步
 * - GET   /admin/org-sync/config      → 查看同步配置
 * - PATCH /admin/org-sync/config      → 更新同步配置
 *
 * 所有方法基于 lib/api/client.ts 封装，自动处理 token 刷新与错误解包。
 * 全部需 admin 权限（后端校验）。
 *
 * 类型定义已拆分至 ./admin-types.ts
 */
import { client, LONG_TIMEOUT_MS } from '@/lib/api/client'
import type { ShareListResult } from '@/lib/api/share'
import type { ShareListFilter } from '@/types/share'

// Re-export 所有类型（保持向后兼容）
export type {
  UserStatus,
  UpdateUserReq,
  AdminUser,
  AdminUserListResult,
  AdminUserListFilter,
  Group,
  CreateGroupReq,
  TeamSpace,
  CreateTeamSpaceReq,
  UpdateTeamSpaceReq,
  MyTeamSpace,
  TeamSpaceMember,
  TeamSpaceMemberListResult,
  AdminRecycleItem,
  AdminRecycleListResult,
  StorageType,
  StorageBackend,
  CreateStorageReq,
  UpdateStorageReq,
  SystemStats,
  UserSpaceRankItem,
  StorageUsageItem,
  FileTypeDistItem,
  TrendPoint,
  StatsStatus,
  OrgSyncDriver,
  OrgSyncLDAPConfig,
  OrgSyncSCIMConfig,
  OrgSyncAPIConfig,
  OrgSyncConfig,
  OrgSyncStatus,
  UpdateOrgSyncConfigReq,
  AuthProviderInfo,
  NotificationConfig,
  SecurityLogItem,
  SecurityLogListResult,
  SecurityLogListFilter,
  BuildSetting,
  RuntimeStats,
  DaemonItemStatus,
  DaemonStatus,
  TriggerResult,
} from './admin-types'

// 导入 API 方法所需的类型
import type {
  AdminUserListResult,
  AdminUser,
  AdminUserListFilter,
  UpdateUserReq,
  Group,
  CreateGroupReq,
  TeamSpace,
  CreateTeamSpaceReq,
  UpdateTeamSpaceReq,
  TeamSpaceMemberListResult,
  MyTeamSpace,
  AdminRecycleListResult,
  StorageBackend,
  CreateStorageReq,
  UpdateStorageReq,
  SystemStats,
  UserSpaceRankItem,
  StorageUsageItem,
  FileTypeDistItem,
  TrendPoint,
  StatsStatus,
  OrgSyncStatus,
  OrgSyncConfig,
  UpdateOrgSyncConfigReq,
  AuthProviderInfo,
  NotificationConfig,
  SecurityLogListResult,
  SecurityLogListFilter,
  DaemonStatus,
  TriggerResult,
  RuntimeStats,
} from './admin-types'

// ============================================================
// API 方法
// ============================================================

export const adminApi = {
  // ----------------------------------------------------------
  // 用户管理
  // ----------------------------------------------------------

  /**
   * 用户列表（支持关键字 / 状态 / 角色 / 注册时间区间筛选）。
   *
   * 此前签名是 (page, pageSize, search)，内部发 `q` 参数 —— 而后端从未读过它，
   * 搜索框一直是空转的。现已由后端支持。
   */
  listUsers: (page = 1, pageSize = 50, filter: AdminUserListFilter = {}) =>
    client.get<AdminUserListResult>('/admin/users', {
      // 请求层 buildUrl 会丢弃 undefined / null，故可直接展开 filter
      search: { page, pageSize, ...filter },
    }),

  /** 修改用户（状态/配额/角色） */
  updateUser: (id: string, req: UpdateUserReq) =>
    client.patch<AdminUser>(`/admin/users/${encodeURIComponent(id)}`, req),

  /** 冻结（软删除）用户：仅置 frozen_at,文件与分享保留,可随时恢复 */
  freezeUser: (id: string) =>
    client.delete<null>(`/admin/users/${encodeURIComponent(id)}`),

  /** 恢复（解冻）被冻结的用户 */
  restoreUser: (id: string) =>
    client.post<AdminUser>(`/admin/users/${encodeURIComponent(id)}/restore`),

  // ----------------------------------------------------------
  // 用户组管理
  // ----------------------------------------------------------

  /** 组列表（后端返回完整数组，无分页包装） */
  listGroups: () => client.get<Group[]>('/admin/groups'),

  /** 创建组 */
  createGroup: (req: CreateGroupReq) =>
    client.post<Group>('/admin/groups', req),

  /** 删除组 */
  deleteGroup: (id: string) =>
    client.delete<null>(`/admin/groups/${encodeURIComponent(id)}`),

  /** 组成员分页查询（page 从 1 起，page_size 默认 50；keyword 模糊匹配用户名/昵称） */
  listGroupMembers: (groupId: string, page = 1, pageSize = 50, keyword?: string) =>
    client.get<AdminUserListResult>(
      `/admin/groups/${encodeURIComponent(groupId)}/members`,
      { search: { page, page_size: pageSize, keyword: keyword || '' } },
    ),

  /** 将用户加入组 */
  addUserToGroup: (groupId: string, userId: string) =>
    client.post<null>(`/admin/groups/${encodeURIComponent(groupId)}/members`, { userId }),

  /** 将用户移出组 */
  removeUserFromGroup: (groupId: string, userId: string) =>
    client.delete<null>(`/admin/groups/${encodeURIComponent(groupId)}/members/${encodeURIComponent(userId)}`),

  // ----------------------------------------------------------
  // 团队空间管理
  // ----------------------------------------------------------

  /** 团队空间列表（后端返回完整数组，无分页包装） */
  listTeamSpaces: () => client.get<TeamSpace[]>('/admin/team-spaces'),

  /**
   * 成员视角的团队空间列表（GET /me/team-spaces）。
   * 非管理员可见，仅返回当前用户所属的空间，并附带本人权限位掩码。
   */
  listMyTeamSpaces: () => client.get<MyTeamSpace[]>('/me/team-spaces'),

  /** 创建团队空间 */
  createTeamSpace: (req: CreateTeamSpaceReq) =>
    client.post<TeamSpace>('/admin/team-spaces', req),

  /** 更新团队空间（名称/描述） */
  updateTeamSpace: (id: string, req: UpdateTeamSpaceReq) =>
    client.patch<TeamSpace>(`/admin/team-spaces/${encodeURIComponent(id)}`, req),

  /** 删除团队空间 */
  deleteTeamSpace: (id: string) =>
    client.delete<null>(`/admin/team-spaces/${encodeURIComponent(id)}`),

  /** 空间成员分页查询（page 从 1 起，page_size 默认 50；keyword 模糊匹配用户名/昵称） */
  listTeamSpaceMembers: (spaceId: string, page = 1, pageSize = 50, keyword?: string) =>
    client.get<TeamSpaceMemberListResult>(
      `/admin/team-spaces/${encodeURIComponent(spaceId)}/members`,
      { search: { page, page_size: pageSize, keyword: keyword || '' } },
    ),

  /** 将用户加入团队空间；perm 省略时后端套用默认掩码（读/写/上传/下载） */
  addUserToTeamSpace: (spaceId: string, userId: string, perm?: number) =>
    client.post<null>(`/admin/team-spaces/${encodeURIComponent(spaceId)}/members`, {
      userId,
      ...(perm === undefined ? {} : { perm }),
    }),

  /** 调整已有成员的空间权限位掩码（非成员返回 404，不会顺手新增成员） */
  updateTeamSpaceMemberPerm: (spaceId: string, userId: string, perm: number) =>
    client.patch<null>(
      `/admin/team-spaces/${encodeURIComponent(spaceId)}/members/${encodeURIComponent(userId)}`,
      { perm },
    ),

  /** 将用户移出团队空间 */
  removeUserFromTeamSpace: (spaceId: string, userId: string) =>
    client.delete<null>(`/admin/team-spaces/${encodeURIComponent(spaceId)}/members/${encodeURIComponent(userId)}`),

  // ----------------------------------------------------------
  // 全站回收站管理
  // ----------------------------------------------------------

  /** 全站回收站分页查询（page 从 1 起；keyword 模糊匹配名称/路径） */
  listAdminRecycle: (page = 1, pageSize = 50, keyword = '') =>
    client.get<AdminRecycleListResult>('/admin/recycle', {
      search: { page, pageSize, keyword },
    }),

  /** 还原回收项（跨用户） */
  restoreAdminRecycle: (ids: string[]) =>
    client.post<null>('/admin/recycle/restore', { ids }),

  /** 彻底删除回收项（不可逆） */
  purgeAdminRecycle: (id: string) =>
    client.delete<null>(`/admin/recycle/${encodeURIComponent(id)}`),

  // ----------------------------------------------------------
  // 存储后端管理
  // ----------------------------------------------------------

  /** 存储后端列表（后端返回完整数组，无分页包装） */
  listStorage: () => client.get<StorageBackend[]>('/admin/storage'),

  /** 新增存储后端 */
  createStorage: (req: CreateStorageReq) =>
    client.post<StorageBackend>('/admin/storage', req),

  /** 修改存储后端 */
  updateStorage: (id: string, req: UpdateStorageReq) =>
    client.patch<StorageBackend>(
      `/admin/storage/${encodeURIComponent(id)}`,
      req,
    ),

  /** 删除存储后端 */
  deleteStorage: (id: string) =>
    client.delete<null>(`/admin/storage/${encodeURIComponent(id)}`),

  // ----------------------------------------------------------
  // 统计
  // ----------------------------------------------------------

  /** 统计概览（用量/活跃） */
  getStats: () => client.get<SystemStats>('/admin/stats'),

  /** 系统全局统计（读 Redis 缓存） */
  getSystemStats: () =>
    client.get<SystemStats>('/admin/stats/system'),

  /** 用户空间排行 */
  getUserSpaceRank: (limit = 10) =>
    client.get<UserSpaceRankItem[]>('/admin/stats/users', {
      search: { limit },
    }),

  /** 存储后端用量 */
  getStorageUsage: () =>
    client.get<StorageUsageItem[]>('/admin/stats/storage'),

  /** 文件类型分布 */
  getFileTypeDist: () =>
    client.get<FileTypeDistItem[]>('/admin/stats/filetypes'),

  /** 趋势图（读快照表） */
  getTrend: (type: 'upload' | 'active' = 'upload', days = 30) =>
    client.get<TrendPoint[]>('/admin/stats/trend', {
      search: { type, days },
    }),

  /** 统计器运行状态 */
  getStatsStatus: () =>
    client.get<StatsStatus>('/admin/stats/status'),

  // ----------------------------------------------------------
  // 组织架构同步（@see docs/features/admin.md）
  // ----------------------------------------------------------

  /** 上次同步结果（时间/变更数/错误） */
  getOrgSyncStatus: () =>
    client.get<OrgSyncStatus>('/admin/org-sync/status'),

  /** 手动触发一次同步 */
  runOrgSync: () =>
    client.post<{ message: string }>('/admin/org-sync/run'),

  /** 查看同步配置（driver/interval/LDAP/SCIM/API） */
  getOrgSyncConfig: () =>
    client.get<OrgSyncConfig>('/admin/org-sync/config'),

  /** 更新同步配置 */
  updateOrgSyncConfig: (req: UpdateOrgSyncConfigReq) =>
    client.patch<OrgSyncConfig>('/admin/org-sync/config', req),

  // ----------------------------------------------------------
  // 认证提供商管理（GET /admin/auth-providers）
  // ----------------------------------------------------------

  /** 列出所有已配置的认证提供商（含未启用的） */
  listAuthProviders: () =>
    client.get<AuthProviderInfo[]>('/admin/auth-providers'),

  // ----------------------------------------------------------
  // 邮件通知配置（GET/PATCH /admin/notification/config）
  // ----------------------------------------------------------

  /** 获取邮件通知配置 */
  getNotificationConfig: () =>
    client.get<NotificationConfig>('/admin/notification/config'),

  /** 更新邮件通知配置 */
  updateNotificationConfig: (req: Partial<NotificationConfig>) =>
    client.patch<NotificationConfig>('/admin/notification/config', req),

  /** 发送测试邮件 */
  sendTestEmail: (to: string) =>
    client.post<{ ok: boolean; message: string }>('/admin/notification/test', { to }),

  // ----------------------------------------------------------
  // 安全日志（GET /admin/security-logs）
  // ----------------------------------------------------------

  /** 分页查询安全日志（支持动作 / 用户名 / 结果 / 时间区间筛选） */
  listSecurityLogs: (page = 1, pageSize = 50, filter: SecurityLogListFilter = {}) =>
    client.get<SecurityLogListResult>('/admin/security-logs', {
      search: { page, pageSize, ...filter },
    }),

  // ----------------------------------------------------------
  // 全站分享（GET /admin/shares）
  // ----------------------------------------------------------

  /**
   * 全站分享列表（支持属主 / 关键词 / 状态 / 密码 / 创建时间区间筛选）。
   *
   * 查看"谁把什么文件分享出去了"是高度敏感的操作，后端会为每次查询写一条
   * 安全日志（action = share_admin_list），因此不要做无意义的轮询。
   */
  listShares: (page = 1, pageSize = 50, filter: ShareListFilter = {}) =>
    client.get<ShareListResult>('/admin/shares', {
      search: { page, pageSize, ...filter },
    }),

  /**
   * 管理员取消任意分享（token 立即失效）。
   *
   * 分享链接独立于 ACL 权限体系 —— 用户改权限、退组、调岗都不会让已发出的链接
   * 失效，因此这是管理员对"敏感文件被对外分享"的唯一处置手段。
   * 该操作会写入安全日志（action = share_admin_revoke）。
   */
  deleteShare: (id: string) =>
    client.delete<null>(`/admin/shares/${encodeURIComponent(id)}`),

  /**
   * 批量撤销分享（管理员）。逐条走与单个撤销相同的审计路径，
   * 响应回报成功/失败计数 —— 部分失败时前端需如实提示，不能当作全部成功。
   */
  batchRevokeShares: (ids: string[]) =>
    client.post<{ deleted: number; failed: number }>('/admin/shares/batch-revoke', { ids }),

  // ----------------------------------------------------------
  // 独立进程(scanner/stats/indexer)— 状态观测与手动触发
  // ----------------------------------------------------------

  /** 扫描器状态(回收站/版本/孤儿分片) */
  getScannerStatus: () =>
    client.get<DaemonStatus>('/admin/scanner/status'),

  /** 手动触发全部扫描器 */
  triggerAllScanners: () =>
    client.post<TriggerResult>('/admin/scanner/trigger', undefined, { timeout: LONG_TIMEOUT_MS }),

  /** 手动触发单个扫描器(recycle/version/orphan) */
  triggerScanner: (name: string) =>
    client.post<TriggerResult>(`/admin/scanner/trigger/${name}`, undefined, { timeout: LONG_TIMEOUT_MS }),

  /** 统计器状态(用户/存储/系统/类型) */
  getStatsDaemonStatus: () =>
    client.get<DaemonStatus>('/admin/stats-daemon/status'),

  /** 手动触发全部统计收集器 */
  triggerAllStats: () =>
    client.post<TriggerResult>('/admin/stats-daemon/trigger'),

  /** 手动触发单个统计收集器(user/storage/system/filetype) */
  triggerStats: (name: string) =>
    client.post<TriggerResult>(`/admin/stats-daemon/trigger/${name}`),

  /** 索引服务状态(健康检查) */
  getIndexerStatus: () =>
    client.get<DaemonStatus>('/admin/indexer/status'),

  /** 手动触发全量重建索引（长任务，使用长超时） */
  reindex: () =>
    client.post<TriggerResult>('/admin/indexer/reindex', undefined, { timeout: LONG_TIMEOUT_MS }),

  // ----------------------------------------------------------
  // Go 运行时性能信息
  // ----------------------------------------------------------

  /** 获取 Go 运行时性能信息（内存/GC/协程） */
  getRuntimeStats: () =>
    client.get<RuntimeStats>('/admin/runtime'),
}
