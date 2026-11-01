/**
 * 上传状态机 — 单一真相源。
 *
 * 此前上传状态在三个地方各自用字符串字面量表达（chunked 引擎 / scheduler / upload-store），
 * 一旦拼写漂移就会导致状态判断静默失效。这里收敛为常量对象 + 类型 + 判定集合，
 * 三处统一引用。
 *
 * 注意：深度重构（以 scheduler 为唯一权威、消除 engine/store 双真相源）风险高，
 * 本轮仅做"状态值定义收敛"这一安全子集，其余维持现状。
 */

/** 上传状态常量（避免散落字符串字面量） */
export const UPLOAD_STATUS = {
  /** 排队等待调度 */
  queued: 'queued',
  /** 正在计算哈希 */
  hashing: 'hashing',
  /** 正在上传分片 */
  uploading: 'uploading',
  /** 正在合并分片 */
  merging: 'merging',
  /** 已暂停 */
  paused: 'paused',
  /** 失败 */
  failed: 'failed',
  /** 目标位置存在同名文件，等待用户选择跳过 / 覆盖（不占用并发槽位） */
  conflict: 'conflict',
  /** 完成 */
  done: 'done',
  /** 页面刷新后从持久化恢复、尚需重新选择文件的占位状态（仅 upload-store 使用） */
  restored: 'restored',
} as const

/** 上传状态 */
export type UploadStatus =
  | 'queued'
  | 'hashing'
  | 'uploading'
  | 'merging'
  | 'paused'
  | 'failed'
  | 'conflict'
  | 'done'

/** 持久化下载状态（含恢复占位） */
export type PersistedUploadStatus = UploadStatus | 'restored'

/** 运行中状态（占并发槽位） */
export const RUNNING_STATUSES: ReadonlySet<UploadStatus> = new Set([
  UPLOAD_STATUS.hashing,
  UPLOAD_STATUS.uploading,
  UPLOAD_STATUS.merging,
])

/** 终态（不再变化，可释放 engine） */
export const TERMINAL_STATUSES: ReadonlySet<PersistedUploadStatus> = new Set([
  UPLOAD_STATUS.done,
  UPLOAD_STATUS.failed,
])

/** 待处理状态（尚未完成；conflict 等待用户决策，不计入） */
export const PENDING_STATUSES: ReadonlySet<PersistedUploadStatus> = new Set([
  UPLOAD_STATUS.queued,
  UPLOAD_STATUS.hashing,
  UPLOAD_STATUS.uploading,
  UPLOAD_STATUS.merging,
])

/** 是否为运行中状态 */
export function isRunningStatus(status: PersistedUploadStatus): boolean {
  return RUNNING_STATUSES.has(status as UploadStatus)
}

/** 是否为终态 */
export function isTerminalStatus(status: PersistedUploadStatus): boolean {
  return TERMINAL_STATUSES.has(status)
}
