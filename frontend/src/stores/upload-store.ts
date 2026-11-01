/**
 * Upload Store — 上传队列管理 + localStorage 持久化。
 *
 * 职责：
 * 1. 维护上传队列（有序数组）。
 * 2. 持久化队列元信息到 localStorage（不含 File 对象）。
 * 3. 刷新页面后恢复"未完成"项的状态，标记为 restored。
 */
import { createPersistedStore, type Store } from '@/core/store'
import type { UploadProgress } from '@/lib/upload/chunked'
import {
  UPLOAD_STATUS,
  PENDING_STATUSES,
  type PersistedUploadStatus,
} from '@/lib/upload/status'
import { UPLOAD } from '@/lib/constants'
import { genId } from '@/lib/utils'
import { t } from '@/stores/i18n-store'

/** 上传任务 */
export interface UploadTask {
  id: string
  path: string
  name: string
  size: number
  mime: string
  mtime: number
  status: PersistedUploadStatus
  percent: number
  loaded: number
  speed: number
  eta: number
  uploadId: string | null
  uploadedChunks: number
  totalChunks: number
  error: string | null
  createdAt: number
  instant: boolean
  /**
   * 是否已完成「同名冲突」前置检查。
   * false 时调度器不启动该任务，由 conflict guard 探测目标路径；
   * 检查通过或用户选择覆盖后置为 true。
   */
  conflictChecked: boolean
  /**
   * 静默入队：不自动展开上传面板，只让上传球出角标/进度。
   * 用于程序化「新建文件」这类瞬时任务，避免无谓地顶出面板打断用户。
   */
  silent?: boolean
  file?: File | null
}

/** 创建上传任务的输入 */
export interface AddTaskInput {
  path: string
  name: string
  size: number
  mime: string
  mtime: number
  file: File
}

interface UploadState {
  tasks: UploadTask[]
  panelOpen: boolean
}

export const uploadStore: Store<UploadState> = createPersistedStore<UploadState>(
  'scloud-upload-store',
  { tasks: [], panelOpen: false },
  {
    // 只持久化队列元信息，不持久化 File 对象
    partialize: (state) => ({
      tasks: state.tasks.map((t) => ({
        ...t,
        file: null,
        status: t.status === UPLOAD_STATUS.done ? UPLOAD_STATUS.done : UPLOAD_STATUS.restored,
        speed: 0,
        eta: -1,
        // 刷新后重新选择文件时重新做同名冲突检查
        conflictChecked: false,
      })),
      panelOpen: state.panelOpen,
    }),
    // 恢复时标记 restored 状态
    deserialize: (raw) => {
      const tasks = Array.isArray(raw.tasks)
        // 形参名用 task 而非 t：t 是翻译函数，被同名形参遮蔽后
        // `t('upload.restored')` 会解析成调用 UploadTask，类型检查直接报错。
        ? (raw.tasks as UploadTask[]).map((task) => ({
            ...task,
            // 刷新后（重新选择文件时）重新走同名冲突检查
            conflictChecked: false,
            ...(task.status === UPLOAD_STATUS.restored
              ? { error: t('upload.restored') }
              : {}),
          }))
        : []
      return { tasks, panelOpen: !!raw.panelOpen }
    },
  },
)

export const upload = {
  get tasks() { return uploadStore.get().tasks },
  get panelOpen() { return uploadStore.get().panelOpen },

  togglePanel() {
    uploadStore.set((s) => ({ panelOpen: !s.panelOpen }))
  },
  setPanelOpen(open: boolean) {
    uploadStore.set({ panelOpen: open })
  },

  /**
   * 加入上传队列。
   * @param opts.silent 静默入队：不自动展开上传面板（只出角标/进度）。
   *   程序化「新建文件」传 true；用户主动上传/拖拽保持默认。
   */
  addTasks(inputs: AddTaskInput[], opts?: { silent?: boolean }): string[] {
    const silent = opts?.silent === true
    const now = Date.now()
    const newTasks: UploadTask[] = inputs.map((input) => ({
      id: genId(),
      path: input.path,
      name: input.name,
      size: input.size,
      mime: input.mime,
      mtime: input.mtime,
      status: UPLOAD_STATUS.queued,
      percent: 0,
      loaded: 0,
      speed: 0,
      eta: -1,
      uploadId: null,
      uploadedChunks: 0,
      totalChunks: Math.max(1, Math.ceil(input.size / UPLOAD.chunkSize)),
      error: null,
      createdAt: now,
      instant: false,
      conflictChecked: false,
      silent,
      file: input.file,
    }))
    uploadStore.set((s) => ({
      tasks: [...s.tasks, ...newTasks],
      // 静默入队不改动面板开关状态（面板本来开着就继续开着）
      panelOpen: silent ? s.panelOpen : true,
    }))
    return newTasks.map((t) => t.id)
  },

  updateProgress(id: string, progress: UploadProgress) {
    uploadStore.set((s) => ({
      tasks: s.tasks.map((t) =>
        t.id === id
          ? {
              ...t,
              status: progress.status,
              percent: progress.percent,
              loaded: progress.loaded,
              speed: progress.speed,
              eta: progress.eta,
              uploadId: progress.uploadId,
              uploadedChunks: progress.uploadedChunks,
              totalChunks: progress.totalChunks,
              error: progress.error,
            }
          : t,
      ),
    }))
  },

  setStatus(id: string, status: PersistedUploadStatus) {
    uploadStore.set((s) => ({
      tasks: s.tasks.map((t) => (t.id === id ? { ...t, status } : t)),
    }))
  },

  setError(id: string, error: string | null) {
    uploadStore.set((s) => ({
      tasks: s.tasks.map((t) =>
        t.id === id
          ? { ...t, error, status: error ? UPLOAD_STATUS.failed : t.status }
          : t,
      ),
    }))
  },

  attachFile(id: string, file: File) {
    uploadStore.set((s) => ({
      tasks: s.tasks.map((t) =>
        t.id === id
          ? { ...t, file, status: UPLOAD_STATUS.queued, error: null, conflictChecked: false }
          : t,
      ),
    }))
  },

  /** 标记目标位置存在同名冲突，等待用户选择跳过 / 覆盖 */
  setConflict(id: string) {
    uploadStore.set((s) => ({
      tasks: s.tasks.map((t) =>
        t.id === id ? { ...t, status: UPLOAD_STATUS.conflict, error: null } : t,
      ),
    }))
  },

  /**
   * 放行任务：结束同名冲突检查（无冲突 / 用户选择覆盖后）。
   * 任务回到 queued，由调度器接续上传。
   */
  markConflictChecked(id: string) {
    uploadStore.set((s) => ({
      tasks: s.tasks.map((t) =>
        t.id === id
          ? { ...t, conflictChecked: true, status: UPLOAD_STATUS.queued, error: null }
          : t,
      ),
    }))
  },

  removeTask(id: string) {
    uploadStore.set((s) => ({ tasks: s.tasks.filter((t) => t.id !== id) }))
  },

  clearCompleted() {
    uploadStore.set((s) => ({
      tasks: s.tasks.filter((t) => t.status !== UPLOAD_STATUS.done && t.status !== UPLOAD_STATUS.restored),
    }))
  },

  clearAll() {
    uploadStore.set({ tasks: [] })
  },

  pauseTask(id: string) {
    uploadStore.set((s) => ({
      tasks: s.tasks.map((t) =>
        t.id === id && (t.status === UPLOAD_STATUS.uploading || t.status === UPLOAD_STATUS.hashing)
          ? { ...t, status: UPLOAD_STATUS.paused }
          : t,
      ),
    }))
  },

  resumeTask(id: string) {
    uploadStore.set((s) => ({
      tasks: s.tasks.map((t) =>
        t.id === id && t.status === UPLOAD_STATUS.paused
          ? { ...t, status: UPLOAD_STATUS.queued }
          : t,
      ),
    }))
  },

  retryTask(id: string) {
    uploadStore.set((s) => ({
      tasks: s.tasks.map((t) =>
        t.id === id && t.status === UPLOAD_STATUS.failed
          ? {
              ...t,
              status: UPLOAD_STATUS.queued,
              error: null,
              percent: 0,
              loaded: 0,
              // 重试重新走同名冲突检查（可能因 409 失败或覆盖失败而进入 failed）
              conflictChecked: false,
            }
          : t,
      ),
    }))
  },
}

/** 选择器 */
export function selectPendingCount(tasks: UploadTask[]): number {
  return tasks.filter((t) => PENDING_STATUSES.has(t.status)).length
}

export function selectDoneCount(tasks: UploadTask[]): number {
  return tasks.filter((t) => t.status === UPLOAD_STATUS.done).length
}

export function selectFailedCount(tasks: UploadTask[]): number {
  return tasks.filter((t) => t.status === UPLOAD_STATUS.failed).length
}

export function selectOverallPercent(tasks: UploadTask[]): number {
  if (tasks.length === 0) return 0
  const totalSize = tasks.reduce((sum, t) => sum + t.size, 0)
  const uploaded = tasks.reduce((sum, t) => sum + t.loaded, 0)
  return totalSize > 0 ? Math.round((uploaded / totalSize) * 100) : 0
}
