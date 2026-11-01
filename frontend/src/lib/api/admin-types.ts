/**
 * 管理后台 API — 类型定义
 *
 * 与后端 DTO 契约一致，snake_case → camelCase 由后端转换
 */
import type { User } from '@/types/user'

// ============================================================
// 用户类型
// ============================================================

/** 用户状态 */
export type UserStatus = 'active' | 'disabled'

/** 修改用户请求（PATCH /admin/users/:id） */
export interface UpdateUserReq {
  /** 角色 */
  role?: 'admin' | 'user'
  /** 配额（字节，0 = 不限；前端展示时转换为 GB） */
  quotaBytes?: number
  /** 状态 */
  status?: UserStatus
}

/** 用户列表项（在 User 基础上补充状态） */
export interface AdminUser extends User {
  /** 账号状态 */
  status: UserStatus
  /** 是否已冻结(软删除,可恢复)。冻结后无法登录,文件与分享保留 */
  frozen: boolean
  /** 创建时间 ISO8601 */
  createdAt: string
  /**
   * 最近登录时间 ISO8601。**字段缺失**表示从未登录（后端 omitempty 会整个省略，
   * 不会下发 null）—— 此前这里声明为 `string | null`，与后端实际字段名
   * `lastLogin` 也不一致，两者合起来会让"是否登录过"判断永远为假。
   */
  lastLoginAt?: string
}

/** 用户列表筛选条件。空值一律不参与筛选（请求层会丢弃 undefined/null）。 */
export interface AdminUserListFilter {
  /** 关键字：模糊匹配用户名 / 昵称 / 邮箱 */
  q?: string
  /** 账号状态 */
  status?: UserStatus
  /**
   * 冻结(软删除)筛选维度,与 status 禁用正交:
   * 不传/空 = 仅活跃(默认隐藏冻结); 'all' = 含冻结; 'frozen' = 仅冻结。
   */
  frozen?: 'all' | 'frozen'
  /** 角色 */
  role?: 'admin' | 'user'
  /**
   * 注册时间起点（含）。接受 YYYY-MM-DD（按 UTC 日解释）或 RFC3339。
   * 传 RFC3339 可让"哪一天"按用户本地时区判定。
   */
  createdFrom?: string
  /** 注册时间终点（含）。纯日期会被后端换算成次日零点 */
  createdTo?: string
}

/** 用户列表响应 */
export interface AdminUserListResult {
  items: AdminUser[]
  total: number
}

// ============================================================
// 用户组类型
// ============================================================

/** 用户组（与后端 groupDTO 对齐） */
export interface Group {
  id: string
  name: string
  /** 创建时间 ISO8601 */
  createdAt: string
}

/** 创建组请求（POST /admin/groups） */
export interface CreateGroupReq {
  name: string
}

// ============================================================
// 团队空间类型
// ============================================================

/** 团队空间（与后端 teamSpaceDTO 对齐） */
export interface TeamSpace {
  id: string
  name: string
  /** 空间描述（可为空字符串） */
  description: string
  /**
   * 空间图标短名（与 `createIcon` 的 ICON_MAP 键同口径，如 `folder_shared`）。
   * 空字符串表示用前端默认图标；后端只校验长度与字符集，不做白名单。
   */
  icon: string
  /** 归属管理员用户 ID（Snowflake，字符串下发） */
  ownerId: string
  /**
   * 空间在共享空间下的根目录（如 `/shared/<name>`）。
   * 成员通过该目录节点上的用户级 ACL 获得访问权；**改名不改目录**，
   * 因此它可能不等于 `/shared/<当前名称>`。
   */
  rootPath: string
  /** 成员数（列表接口返回；创建/更新响应恒为 0） */
  memberCount: number
  /** 空间目录子树的占用字节数（列表接口返回；创建/更新响应恒为 0） */
  usageBytes: number
  /** 创建时间 ISO8601 */
  createdAt: string
  /** 更新时间 ISO8601 */
  updatedAt: string
}

/** 创建团队空间请求（POST /admin/team-spaces） */
export interface CreateTeamSpaceReq {
  name: string
  description?: string
  /** 图标短名（如 `folder_shared`）；省略或空串 = 默认图标 */
  icon?: string
}

/** 更新团队空间请求（PATCH /admin/team-spaces/:id） */
export interface UpdateTeamSpaceReq {
  name: string
  description?: string
  /** 图标短名（如 `folder_shared`）；空串 = 恢复默认图标 */
  icon?: string
}

/** 空间成员 = 用户信息 + 该成员在空间根目录上的权限位掩码（与后端 teamSpaceMemberDTO 对齐） */
export type TeamSpaceMember = AdminUser & {
  /** 权限位掩码（Perm 常量按位或；成员至少有一项） */
  perm: number
}

/** 空间成员分页响应 */
export interface TeamSpaceMemberListResult {
  items: TeamSpaceMember[]
  total: number
}

// ============================================================
// 全站回收站类型
// ============================================================

/** 管理端回收站条目（与后端 adminTrashItemDTO 对齐） */
/** 成员视角的团队空间（与后端 myTeamSpaceDTO 对齐）。非管理员也能看到，仅含本人所属的空间。 */
export interface MyTeamSpace {
  id: string
  name: string
  /** 空间描述（可为空字符串） */
  description: string
  /** 空间图标短名（与 `createIcon` 的 ICON_MAP 键同口径）；空串 = 默认图标 */
  icon: string
  /** 归属管理员用户 ID（Snowflake，字符串下发） */
  ownerId: string
  /** 空间在共享空间下的根目录（如 `/shared/<name>`） */
  rootPath: string
  /** 成员数 */
  memberCount: number
  /** 空间目录子树的占用字节数 */
  usageBytes: number
  /** 当前用户在该空间根目录上的权限位掩码 */
  myPerm: number
  /** 创建时间 ISO8601 */
  createdAt: string
  /** 更新时间 ISO8601 */
  updatedAt: string
}

export interface AdminRecycleItem {
  id: string
  path: string
  name: string
  isDir: boolean
  size: number
  ownerId: string
  ownerName: string
  /** 删除时间 ISO8601 */
  deletedAt: string
  /** 到期时间 ISO8601（无则为空字符串） */
  expireAt?: string
}

/** 管理端回收站列表响应 */
export interface AdminRecycleListResult {
  items: AdminRecycleItem[]
  total: number
}

// ============================================================
// 存储后端类型
// ============================================================

/** 存储后端类型 */
export type StorageType =
  | 'local'
  | 's3'
  | 'minio'
  | 'webdav'
  | 'oss'
  | 'cos'
  | 'onedrive'

/** 存储后端（与后端 storageBackendDTO 对齐） */
export interface StorageBackend {
  id: string
  /** 显示名 */
  name: string
  /** 存储驱动类型（local/s3/minio/webdav 等） */
  driver: StorageType
  /** 是否默认后端 */
  isDefault: boolean
  /** 挂载路径 */
  mountPath: string
  /** 驱动配置（键值对，如 endpoint/bucket/region 等，敏感字段后端脱敏） */
  config: Record<string, string>
  /** 创建时间 ISO8601 */
  createdAt: string
}

/** 新增存储后端请求（POST /admin/storage） */
export interface CreateStorageReq {
  /** 后端 ID（唯一标识，创建时必填） */
  id: string
  name: string
  /** 存储驱动类型 */
  driver: StorageType
  /** 挂载路径 */
  mountPath: string
  /** 驱动配置 */
  config: Record<string, string>
  isDefault?: boolean
}

/** 修改存储后端请求（PATCH /admin/storage/:id） */
export interface UpdateStorageReq {
  name?: string
  mountPath?: string
  isDefault?: boolean
  /** 驱动配置（部分更新） */
  config?: Record<string, string>
}

// ============================================================
// 统计类型
// ============================================================

/** 系统全局统计（GET /admin/stats/system） */
export interface SystemStats {
  /** 总用户数 */
  totalUsers: number
  /** 活跃用户数（近 7 天） */
  activeUsers: number
  /** 总文件数 */
  totalFiles: number
  /** 总存储用量（字节） */
  totalUsedBytes: number
  /** 回收站条目数 */
  recycleCount: number
  /** 有效分享数（未过期） */
  activeShares: number
}

/** 用户空间排行项（GET /admin/stats/users） */
export interface UserSpaceRankItem {
  userId: number
  username: string
  nickname: string
  usedBytes: number
  quotaBytes: number
}

/** 存储后端用量项（GET /admin/stats/storage） */
export interface StorageUsageItem {
  storageId: string
  name: string
  type: StorageType
  usedBytes: number
  fileCount: number
}

/** 文件类型分布项（GET /admin/stats/filetypes） */
export interface FileTypeDistItem {
  /** 扩展名（如 'png'） */
  ext: string
  /** 文件数 */
  count: number
  /** 合计大小（字节） */
  size: number
}

/** 趋势数据点（GET /admin/stats/trend） */
export interface TrendPoint {
  /** 日期 ISO8601（天级） */
  date: string
  /** 当日上传量（字节） */
  uploadBytes: number
  /** 当日上传文件数 */
  uploadCount: number
  /** 当日活跃用户数 */
  activeUsers: number
}

/** 统计器运行状态（GET /admin/stats/status） */
export interface StatsStatus {
  /** 是否运行中 */
  running: boolean
  /** 上次统计时间 ISO8601 */
  lastRunAt: string | null
  /** 统计周期（秒） */
  interval: number
  /** 上次错误；null 表示无 */
  lastError: string | null
}

// ============================================================
// 组织架构同步类型
// ============================================================

/** 同步驱动 */
export type OrgSyncDriver = 'ldap' | 'scim' | 'api'

/** LDAP 配置（密码脱敏，hasPassword 表示是否已配置） */
export interface OrgSyncLDAPConfig {
  url: string
  bindDN: string
  hasPassword: boolean
  baseDN: string
  userFilter: string
  groupFilter: string
  userAttrMap: Record<string, string>
  groupAttr: string
  memberAttr: string
  tls: boolean
}

/** SCIM 配置（token 脱敏） */
export interface OrgSyncSCIMConfig {
  endpoint: string
  hasToken: boolean
}

/** API 同步配置（token 脱敏） */
export interface OrgSyncAPIConfig {
  usersURL: string
  groupsURL: string
  hasToken: boolean
}

/** 组织架构同步配置（GET /admin/org-sync/config） */
export interface OrgSyncConfig {
  enabled: boolean
  driver: OrgSyncDriver
  interval: string
  ldap: OrgSyncLDAPConfig
  scim: OrgSyncSCIMConfig
  api: OrgSyncAPIConfig
  defaultDeptPath: string
  autoCreateUser: boolean
  defaultRole: string
  defaultQuota: number
}

/** 组织架构同步状态（GET /admin/org-sync/status） */
export interface OrgSyncStatus {
  lastSyncAt: string | null
  changes: number
  errors: number
  running: boolean
  message: string
}

/** 更新同步配置请求（PATCH /admin/org-sync/config） */
export interface UpdateOrgSyncConfigReq {
  enabled?: boolean
  driver?: string
  interval?: string
  autoCreateUser?: boolean
  defaultRole?: string
  defaultQuota?: number
  defaultDeptPath?: string
}

// ============================================================
// 认证提供商类型
// ============================================================

/** OAuth 提供商详情（含配置信息，从后端获取） */
export interface AuthProviderInfo {
  /** 提供商 ID: github / google / oidc 等 */
  id: string
  /** 显示名 */
  name: string
  /** 是否启用 */
  enabled: boolean
  /** OAuth Client ID */
  clientId: string
  /** 回调地址 */
  redirectUri: string
  /** 授权端点 */
  authUrl: string
  /** Token 端点 */
  tokenUrl: string
  /** UserInfo 端点 */
  userInfoUrl: string
  /** 授权范围 */
  scopes: string[]
  /** 映射字段: sub/email/username/phone */
  mapField: string
  /** 是否已配置 client_secret */
  hasSecret: boolean
}

// ============================================================
// 邮件通知配置类型
// ============================================================

/** 邮件通知配置（GET/PATCH /admin/notification/config） */
export interface NotificationConfig {
  /** 是否启用邮件通知 */
  emailEnabled: boolean
  /** SMTP 主机 */
  smtpHost: string
  /** SMTP 端口 */
  smtpPort: number
  /** 发件人邮箱 */
  smtpFrom: string
  /** 发件人用户名 */
  smtpUser: string
  /** 是否已配置密码 */
  hasSmtpPassword: boolean
  /** 是否使用 TLS */
  smtpTLS: boolean
  /** 是否使用 SSL */
  smtpSSL: boolean
  /** 邮件签名名称 */
  senderName: string
}

// ============================================================
// 安全日志类型
// ============================================================

/** 安全日志条目（GET /admin/security-logs） */
export interface SecurityLogItem {
  /**
   * 日志 ID（十进制字符串）。后端主键是 Snowflake，量级约 9e16，超出 JS
   * Number 安全整数上限，用 number 接会在 JSON.parse 阶段丢精度。
   */
  id: string
  /** 用户 ID（十进制字符串，同 id 的精度考量） */
  userId: string
  username: string
  action: string
  resource: string
  ip: string
  ua: string
  status: string
  detail: string
  createdAt: string
}

/** 安全日志筛选条件。空值一律不参与筛选。 */
export interface SecurityLogListFilter {
  /** 动作，精确匹配 */
  action?: string
  /** 用户名，模糊匹配 */
  username?: string
  /** 结果 */
  status?: 'success' | 'failed'
  /** 时间起点（含）。YYYY-MM-DD 或 RFC3339 */
  from?: string
  /** 时间终点（含）。纯日期会被后端换算成次日零点 */
  to?: string
}

/** 安全日志列表结果 */
export interface SecurityLogListResult {
  items: SecurityLogItem[]
  /**
   * 匹配条数。有界计数：超过后端扫描上限（5 万）时返回该上限，
   * 此时 totalCapped 为 true，total 是下界而非精确值。
   */
  total: number
  /** total 是否触顶（真实条数 ≥ total）。触顶时分页只覆盖前 1000 页 */
  totalCapped?: boolean
  page: number
  pageSize: number
}

// ============================================================
// Go 运行时性能信息类型
// ============================================================

/** 构建设置项 */
export interface BuildSetting {
  key: string
  value: string
}

/** Go 运行时性能信息（GET /admin/runtime） */
export interface RuntimeStats {
  // 基本信息
  goVersion: string
  compiler: string
  platform: string
  goroutines: number
  cpuNum: number
  cgoCalls: number
  uptime: string
  uptimeSec: number

  // 内存统计
  memAlloc: number
  memTotalAlloc: number
  memSys: number
  memHeapAlloc: number
  memHeapSys: number
  memHeapInUse: number
  memStackInUse: number
  memNextGC: number
  memLastGC: string

  // GC 统计
  gcNum: number
  gcPauseTotal: string
  gcPauseTotalNs: number
  gcLastPause: string
  gcPercent: number
  gomaxprocs: number

  // 构建信息
  buildMainPath: string
  buildSettings: BuildSetting[]
}

// ============================================================
// 独立进程(scanner/stats/indexer)类型
// ============================================================

/** 单个扫描器/收集器状态 */
export interface DaemonItemStatus {
  name: string
  lastRun: string | null
  duration: string
  success: boolean
  error?: string
  running: boolean
}

/** 独立进程状态(通用) */
export interface DaemonStatus {
  enabled: boolean
  online: boolean
  scanners?: DaemonItemStatus[]
  collectors?: DaemonItemStatus[]
  error?: string
}

/** 触发响应 */
export interface TriggerResult {
  triggered: boolean
  message?: string
  scanner?: string
  collector?: string
}
