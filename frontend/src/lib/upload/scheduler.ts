/**
 * Upload Scheduler — 上传调度器。
 *
 * 监听 uploadStore 变化，自动启动 queued 状态的上传任务。
 * 控制并发数（UPLOAD.maxConcurrency），处理暂停 / 恢复 / 重试。
 *
 * 状态机驱动：
 * - queued（无 engine）         → 创建 engine，调用 start()
 * - queued（engine 状态 paused） → 调用 resume()
 * - queued（engine 状态 failed） → 调用 retry()
 * - paused                       → 调用 engine.pause()
 * - 任务被 removeTask 删除       → 调用 engine.cancel() 并清理
 */
import { uploadStore, upload, type UploadTask } from '@/stores/upload-store'
import { ChunkedUploaderEngine } from '@/lib/upload/chunked'
import { UPLOAD_STATUS, isTerminalStatus } from '@/lib/upload/status'
import { UPLOAD } from '@/lib/constants'

class UploadScheduler {
  /** task ID → engine 实例 */
  private engines = new Map<string, ChunkedUploaderEngine>()
  /** 正在处理的 task ID（含异步等待中的） */
  private running = new Set<string>()
  /** store 订阅取消函数 */
  private unsub: (() => void) | null = null
  /** 防止重入（emitProgress → store.set → tick 会重入） */
  private ticking = false

  /** 启动调度器 */
  start(): void {
    if (this.unsub) return
    this.unsub = uploadStore.subscribe(() => this.tick())
    this.tick()
  }

  /** 停止调度器 */
  stop(): void {
    this.unsub?.()
    this.unsub = null
  }

  /** 调度一轮 */
  private tick(): void {
    if (this.ticking) return
    this.ticking = true
    try {
      this.doTick()
    } finally {
      this.ticking = false
    }
  }

  private doTick(): void {
    const { tasks } = uploadStore.get()
    const currentIds = new Set(tasks.map((t) => t.id))

    // 1. 清理已删除任务的 engine
    for (const [id, engine] of this.engines) {
      if (!currentIds.has(id)) {
        this.engines.delete(id)
        this.running.delete(id)
        engine.cancel().catch(() => {})
      }
    }

    // 2. 处理暂停：store 状态为 paused 但 engine 仍在运行
    for (const task of tasks) {
      if (task.status === UPLOAD_STATUS.paused) {
        const engine = this.engines.get(task.id)
        if (engine?.isRunning()) {
          engine.pause()
          this.running.delete(task.id)
        }
      }
    }

    // 3. 启动 queued 任务（受并发限制）
    for (const task of tasks) {
      if (this.running.size >= UPLOAD.maxConcurrency) break
      if (task.status !== UPLOAD_STATUS.queued) continue
      if (!task.file) continue          // restored 任务无 File 对象，跳过
      // 未完成同名冲突前置检查的任务交给 conflict guard；
      // 检查通过（conflictChecked=true）会写回 store 并再次触发本轮调度
      if (!task.conflictChecked) continue
      if (this.running.has(task.id)) continue

      const engine = this.engines.get(task.id)
      if (engine) {
        // 恢复或重试
        this.running.add(task.id)
        const action =
          engine.getStatus() === UPLOAD_STATUS.paused
            ? () => engine.resume()
            : () => engine.retry()
        this.runEngine(task.id, action)
      } else {
        // 新任务
        this.running.add(task.id)
        this.startTask(task)
      }
    }
  }

  /** 启动新上传任务 */
  private async startTask(task: UploadTask): Promise<void> {
    const engine = new ChunkedUploaderEngine(task.file!, {
      path: task.path,
      name: task.name,
      size: task.size,
      mtime: task.mtime,
      onProgress: (progress) => {
        upload.updateProgress(task.id, progress)
        // 终态时释放并发槽位并调度下一轮
        if (
          isTerminalStatus(progress.status) ||
          progress.status === UPLOAD_STATUS.paused
        ) {
          this.running.delete(task.id)
          // done/failed 为终态：释放 engine（连带 File 引用），防止内存滞留。
          // 重试路径会重新创建 engine；paused 保留 engine 以支持 resume。
          if (isTerminalStatus(progress.status)) {
            this.engines.delete(task.id)
          }
          this.tick()
          // 上传完成时通知文件列表刷新
          if (progress.status === UPLOAD_STATUS.done) {
            document.dispatchEvent(
              new CustomEvent('scloud:files-changed', { detail: { path: task.path } }),
            )
          }
        }
      },
    })
    this.engines.set(task.id, engine)

    try {
      await engine.start()
    } catch {
      // 错误已通过 onProgress 回调更新到 store
    } finally {
      this.running.delete(task.id)
      this.tick()
    }
  }

  /** 恢复 / 重试引擎 */
  private async runEngine(taskId: string, action: () => Promise<unknown>): Promise<void> {
    try {
      await action()
    } catch {
      // 错误已通过 onProgress 回调更新到 store
    } finally {
      this.running.delete(taskId)
      this.tick()
    }
  }
}

/** 全局上传调度器单例 */
export const uploadScheduler = new UploadScheduler()
