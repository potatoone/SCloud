/**
 * Upload Conflict Guard — 同名冲突前置检查与决策。
 *
 * 上传任务进入 queued 后、调度器启动前，先探测目标路径是否已存在同名项：
 * 1. 探测不存在（或探测失败，由后端 init 的 409 兜底）→ 标记 conflictChecked 放行；
 * 2. 探测命中同名文件/目录 → 任务进入 conflict 状态并弹窗，用户选择：
 *    - 跳过：移除任务（不上传）；
 *    - 覆盖：把既有同名项移入回收站，放行上传；
 *    - 关闭弹窗：保持 conflict，可点任务上的「处理」重新弹窗。
 *
 * 弹窗串行（一次一个），探测失败不阻塞其他任务。
 */
import { uploadStore, upload, type UploadTask } from '@/stores/upload-store'
import { filesApi } from '@/lib/api/files'
import { conflictDialog, type ConflictChoice } from '@/components/ui'
import { t } from '@/stores/i18n-store'
import { UPLOAD_STATUS } from '@/lib/upload/status'

/** 拼接目标目录与文件名（name 可能携带相对子路径，如 "sub/file.txt"） */
function joinPath(dir: string, name: string): string {
  const base = dir.endsWith('/') ? dir : `${dir}/`
  return `${base}${name}`
}

/** 探测最大并发（批量添加任务时避免逐个串行等待） */
const MAX_CONCURRENT_CHECKS = 4

class ConflictGuard {
  /** store 订阅取消函数 */
  private unsub: (() => void) | null = null
  /** 探测中的任务 ID（防止 store 订阅重入重复探测） */
  private inFlight = new Set<string>()
  /** 待展示弹窗的冲突任务（串行，一次一个） */
  private dialogQueue: string[] = []
  /** 是否有弹窗打开中 */
  private dialogOpen = false
  /** taskId → 命中的同名项是否为目录（决定弹窗文案） */
  private hitIsDir = new Map<string, boolean>()

  /** 启动守卫 */
  start(): void {
    if (this.unsub) return
    this.unsub = uploadStore.subscribe(() => this.tick())
    this.tick()
  }

  /** 停止守卫 */
  stop(): void {
    this.unsub?.()
    this.unsub = null
  }

  /** 对已处于 conflict 的任务重新弹出选择框（任务操作按钮「处理」入口） */
  reopen(taskId: string): void {
    const task = uploadStore.get().tasks.find((t) => t.id === taskId)
    if (!task || task.status !== UPLOAD_STATUS.conflict) return
    if (!this.dialogQueue.includes(taskId)) this.dialogQueue.push(taskId)
    void this.processDialogs()
  }

  /** 调度一轮：对尚未探测的 queued 任务发起探测（限制并发） */
  private tick(): void {
    const pending = uploadStore.get().tasks.filter(
      (t) =>
        t.status === UPLOAD_STATUS.queued &&
        !!t.file &&
        !t.conflictChecked &&
        !this.inFlight.has(t.id),
    )
    for (const task of pending) {
      if (this.inFlight.size >= MAX_CONCURRENT_CHECKS) break
      this.inFlight.add(task.id)
      void this.checkTask(task).finally(() => {
        this.inFlight.delete(task.id)
        this.tick()
      })
    }
  }

  /** 探测目标路径是否已存在同名项，并驱动后续流程 */
  private async checkTask(task: UploadTask): Promise<void> {
    const fullPath = joinPath(task.path, task.name)
    // 不写初始值:try 与 catch 两条路径都会赋值。
    let exists: boolean
    let isDir = false
    try {
      const hit = await filesApi.properties(fullPath)
      exists = true
      isDir = hit.type === 'dir'
    } catch {
      // 不存在（业务码 3001）→ 无冲突；探测失败（网络 / 权限）无法判定，
      // 同样放行，交由后端 init 的同名 409 兜底，避免探测故障阻塞上传
      exists = false
    }

    // 探测期间任务可能已被移除 / 暂停 / 重试，状态变化时不再处理
    const current = uploadStore.get().tasks.find((t) => t.id === task.id)
    if (!current || current.status !== UPLOAD_STATUS.queued) return

    if (!exists) {
      upload.markConflictChecked(task.id)
      return
    }

    this.hitIsDir.set(task.id, isDir)
    upload.setConflict(task.id)
    if (!this.dialogQueue.includes(task.id)) this.dialogQueue.push(task.id)
    void this.processDialogs()
  }

  /** 串行展示冲突弹窗 */
  private async processDialogs(): Promise<void> {
    if (this.dialogOpen) return
    const taskId = this.dialogQueue.shift()
    if (!taskId) return

    const task = uploadStore.get().tasks.find((t) => t.id === taskId)
    if (!task || task.status !== UPLOAD_STATUS.conflict) {
      void this.processDialogs()
      return
    }

    this.dialogOpen = true
    try {
      const choice = await conflictDialog({
        name: task.name,
        isDir: this.hitIsDir.get(taskId) ?? false,
      })
      await this.applyChoice(taskId, choice)
    } finally {
      this.dialogOpen = false
      void this.processDialogs()
    }
  }

  /** 应用用户选择（null = 关闭弹窗，保持待处理） */
  private async applyChoice(taskId: string, choice: ConflictChoice | null): Promise<void> {
    const task = uploadStore.get().tasks.find((t) => t.id === taskId)
    if (!task || task.status !== UPLOAD_STATUS.conflict) return

    if (choice === 'skip') {
      upload.removeTask(taskId)
      this.hitIsDir.delete(taskId)
      return
    }

    if (choice === 'overwrite') {
      try {
        // 覆盖 = 既有同名项移入回收站（可恢复），随后放行上传
        await filesApi.delete([joinPath(task.path, task.name)])
        upload.markConflictChecked(taskId)
        this.hitIsDir.delete(taskId)
        // 已有文件被移走，通知文件列表刷新
        document.dispatchEvent(
          new CustomEvent('scloud:files-changed', { detail: { path: task.path } }),
        )
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        upload.setError(taskId, t('upload.overwriteFailed', { msg }))
      }
    }
  }
}

/** 全局同名冲突守卫单例 */
export const conflictGuard = new ConflictGuard()

/** 供任务操作按钮调用：对冲突任务重新弹出选择框 */
export function reopenConflictDialog(taskId: string): void {
  conflictGuard.reopen(taskId)
}
