/**
 * 分片上传核心引擎。
 *
 * 状态机：
 *   queued → hashing → uploading → merging → done
 *                        │  ▲
 *                        ▼  │
 *                     paused │
 *                        └──── failed ──retry──► uploading
 *
 * 流程：
 * 1. hasher.ts 计算文件哈希（增量、可显示进度）。
 * 2. POST /upload/init → 秒传命中则直接 done；否则返回 uploadId + 已传分片。
 * 3. 跳过已传分片，逐片 POST /upload/chunk（每片失败自动重试）。
 * 4. 全部完成 POST /upload/complete。
 *
 * 支持暂停 / 续传 / 重试：
 * - pause() 中止当前 AbortController，状态 → paused。
 * - resume() 重新 init 获取进度，跳过已传分片继续。
 * - retry()  从 failed 状态重新开始上传。
 */

import { UPLOAD } from '@/lib/constants'
import { computeFileHash, type HashProgress } from '@/lib/upload/hasher'
import { withRetry } from '@/lib/upload/retry'
import {
  initUpload,
  uploadFileChunk,
  completeUpload,
  getUploadStatus,
  abortUpload,
  isInstantResult,
} from '@/lib/api/upload'
import type { FileNode } from '@/types/file'
import { UPLOAD_STATUS, isRunningStatus, type UploadStatus } from '@/lib/upload/status'

// ============================================================
// 类型定义
// ============================================================

// 状态值统一定义在 lib/upload/status.ts（单一真相源）；此处再导出以兼容既有引用。
export type { UploadStatus } from '@/lib/upload/status'

/** 上传进度回调 */
export interface UploadProgress {
  /** 当前状态 */
  status: UploadStatus
  /** 已上传字节数 */
  loaded: number
  /** 文件总大小 */
  total: number
  /** 进度百分比（0–100） */
  percent: number
  /** 上传速度（字节/秒） */
  speed: number
  /** 预计剩余时间（秒，-1 表示未知） */
  eta: number
  /** 上传会话 ID（init 后才有值） */
  uploadId: string | null
  /** 已完成分片数 */
  uploadedChunks: number
  /** 总分片数 */
  totalChunks: number
  /** 错误信息（failed 状态时） */
  error: string | null
}

/** 分片上传选项 */
export interface ChunkedUploadOptions {
  /** 目标目录路径（规范路径） */
  path: string
  /** 文件名（可包含文件夹相对路径，如 "subfolder/file.txt"） */
  name: string
  /** 文件大小 */
  size: number
  /** 文件最后修改时间（Unix 秒） */
  mtime: number
  /** 分片大小（默认 UPLOAD.chunkSize = 5MB） */
  chunkSize?: number
  /** 进度回调 */
  onProgress?: (progress: UploadProgress) => void
  /** 外部取消信号（与内部 pause 共享） */
  signal?: AbortSignal
}

/** 分片上传完成结果 */
export interface ChunkedUploadResult {
  /** 上传的文件节点 */
  node: FileNode
  /** 是否秒传 */
  instant: boolean
  /**
   * 是否因暂停/取消而提前返回。
   * true 时 node 为空壳占位（`{} as FileNode`）——调用方必须先检查本字段,
   * 否则会把"暂停"误当成"上传完成"（拿不到有效节点）。
   */
  paused?: boolean
}

// ============================================================
// 核心类：ChunkedUploaderEngine
// ============================================================

/**
 * 分片上传引擎（纯逻辑，不绑定 React）。
 *
 * 每个 ChunkedUploaderEngine 实例管理一个文件的上传生命周期。
 * 通过 start() / pause() / resume() / retry() 控制状态。
 */
export class ChunkedUploaderEngine {
  private file: File
  private opts: ChunkedUploadOptions
  private chunkSize: number
  private totalChunks: number

  private status: UploadStatus = UPLOAD_STATUS.queued
  private uploadId: string | null = null
  private uploadedSet: Set<number> = new Set()
  private loaded: number = 0
  private error: string | null = null

  private abortController: AbortController | null = null
  private speedTracker: SpeedTracker | null = null
  /** 外部 signal 的 abort 处理器引用（只在 start() 注册一次，resume/retry 不叠加） */
  private externalAbortHandler: (() => void) | null = null
  /** 哈希阶段达到的进度百分比（0~100），上传阶段用 max 平滑过渡防止进度回跳 */
  private hashPhasePercent = 0

  constructor(file: File, opts: ChunkedUploadOptions) {
    this.file = file
    this.opts = opts
    this.chunkSize = opts.chunkSize ?? UPLOAD.chunkSize
    this.totalChunks = Math.max(1, Math.ceil(file.size / this.chunkSize))
  }

  // ---- 状态查询 ----

  /** 当前状态 */
  getStatus(): UploadStatus {
    return this.status
  }

  /** 是否运行中（hashing / uploading / merging） */
  isRunning(): boolean {
    return isRunningStatus(this.status)
  }

  /** 是否已完成 */
  isDone(): boolean {
    return this.status === UPLOAD_STATUS.done
  }

  /** 获取 uploadId */
  getUploadId(): string | null {
    return this.uploadId
  }

  // ---- 控制方法 ----

  /**
   * 开始上传（从 queued 或 failed 状态进入）。
   * 完整流程：hash → init → chunks → complete。
   */
  async start(): Promise<ChunkedUploadResult> {
    this.reset()
    this.hashPhasePercent = 0
    this.abortController = new AbortController()
    this.bindExternalSignal()
    return this.runPipeline()
  }

  /**
   * 暂停上传。
   * 中止当前网络请求，状态 → paused。
   */
  pause(): void {
    if (!this.isRunning()) return
    this.abortController?.abort()
    this.setStatus(UPLOAD_STATUS.paused)
  }

  /**
   * 恢复上传。
   * 重新 init 获取已传分片，跳过已传的分片继续上传。
   */
  async resume(): Promise<ChunkedUploadResult> {
    if (this.status !== UPLOAD_STATUS.paused && this.status !== UPLOAD_STATUS.failed) return this.runPipeline()
    this.abortController = new AbortController()
    // 外部 signal 监听已在 start() 注册（handler 常驻），无需重复添加
    return this.runPipeline()
  }

  /**
   * 重试（从 failed 状态重新开始）。
   * 重新 init 获取进度，跳过已传分片继续上传。
   */
  async retry(): Promise<ChunkedUploadResult> {
    this.error = null
    this.hashPhasePercent = 0
    this.abortController = new AbortController()
    // 外部 signal 监听已在 start() 注册（handler 常驻），无需重复添加
    return this.runPipeline()
  }

  /**
   * 取消上传并清理后端临时分片。
   *
   * 注意：必须在 abort() 之前将状态设为 'failed'，
   * 否则 runPipeline 的 catch 块会把 abort 误判为 pause（返回伪成功结果）。
   */
  async cancel(): Promise<void> {
    // 先标记 failed，让 runPipeline 的 catch 不再把 abort 当作 pause
    this.setStatus(UPLOAD_STATUS.failed)
    this.error = '已取消'
    this.abortController?.abort()
    if (this.uploadId) {
      try {
        await abortUpload(this.uploadId)
      } catch {
        // 忽略清理失败
      }
    }
  }

  // ---- 内部实现 ----

  /** 重置内部状态（不清理已完成的 init 信息） */
  private reset(): void {
    this.uploadId = null
    this.uploadedSet.clear()
    this.loaded = 0
    this.error = null
    this.speedTracker = null
  }

  /**
   * 绑定外部取消信号（幂等）。
   * 只在 start() 调用时注册一次，保存 handler 引用；重复调用先移除旧监听，
   * 避免 resume/retry 反复叠加 abort 监听器。
   */
  private bindExternalSignal(): void {
    if (!this.opts.signal) return
    if (this.externalAbortHandler) {
      this.opts.signal.removeEventListener('abort', this.externalAbortHandler)
    }
    this.externalAbortHandler = () => {
      this.abortController?.abort()
    }
    this.opts.signal.addEventListener('abort', this.externalAbortHandler)
  }

  /** 上传管线：hash → init → chunks → complete */
  private async runPipeline(): Promise<ChunkedUploadResult> {
    const signal = this.abortController!.signal

    try {
      // ---- 步骤 1: 计算哈希 ----
      if (!this.uploadId && this.status !== UPLOAD_STATUS.paused && this.status !== UPLOAD_STATUS.failed) {
        this.setStatus(UPLOAD_STATUS.hashing)
        this.emitProgress()
        await this.doHash(signal)
      }

      // ---- 步骤 2: 初始化 / 秒传检查 ----
      if (this.uploadId) {
        // resume 场景：重新查询已传分片
        const status = await getUploadStatus(this.uploadId, signal)
        this.uploadedSet = new Set(status.uploaded)
        this.loaded = this.uploadedSet.size * this.chunkSize
      } else {
        // 首次：计算哈希后 init
        const hash = await this.ensureHashed(signal)
        const initResult = await initUpload({
          path: this.opts.path,
          name: this.opts.name,
          size: this.opts.size,
          sha256: hash,
          mtime: this.opts.mtime,
        }, signal)

        // 秒传命中 → 直接完成
        if (isInstantResult(initResult)) {
          this.loaded = this.opts.size
          this.setStatus(UPLOAD_STATUS.done)
          this.emitProgress()
          return { node: initResult.node, instant: true }
        }

        this.uploadId = initResult.uploadId
        this.uploadedSet = new Set(initResult.uploaded)
        this.loaded = this.uploadedSet.size * this.chunkSize
      }

      // ---- 步骤 3: 分片上传 ----
      // 若已被 pause / cancel 中止，提前退出，不覆盖 paused 状态
      if (signal.aborted) {
        throw new DOMException('Aborted', 'AbortError')
      }
      this.setStatus(UPLOAD_STATUS.uploading)
      this.speedTracker = new SpeedTracker()
      this.emitProgress()

      await this.uploadChunks(signal)

      // ---- 步骤 4: 合并 ----
      if (signal.aborted) {
        throw new DOMException('Aborted', 'AbortError')
      }
      this.setStatus(UPLOAD_STATUS.merging)
      this.emitProgress()

      const hash = await this.ensureHashed(signal)
      const completeResult = await completeUpload({
        uploadId: this.uploadId,
        path: this.opts.path,
        name: this.opts.name,
        sha256: hash,
      }, signal)

      this.loaded = this.opts.size
      this.setStatus(UPLOAD_STATUS.done)
      this.emitProgress()

      return { node: completeResult.node, instant: false }

    } catch (err) {
      // pause / cancel 导致的中止不算失败：
      // - pause() 已将状态设为 'paused'
      // - 若中止发生在 setStatus('uploading') 之前，status 仍为 'paused'；
      //   若发生在之后，需根据 signal.aborted 恢复为 'paused'
      if (this.isAbortError(err) && signal.aborted && this.status !== UPLOAD_STATUS.failed) {
        if (this.status !== UPLOAD_STATUS.paused) this.setStatus(UPLOAD_STATUS.paused)
        // paused 标志显式区分"暂停返回"与"完成返回"：
        // 此前返回 { node: {} as FileNode } 的伪成功结果,调用方无法区分,
        // 拿到的 node 是空壳却无从察觉。
        return { node: {} as FileNode, instant: false, paused: true }
      }

      const msg = err instanceof Error ? err.message : String(err)
      // cancel() 已写入「已取消」文案 → 不被 abort 的 err.message 覆盖
      if (this.error !== '已取消') {
        this.error = msg
      }
      this.setStatus(UPLOAD_STATUS.failed)
      this.emitProgress()
      throw err
    }
  }

  /** 计算文件哈希（增量） */
  private hashedValue: string | null = null

  private async ensureHashed(signal: AbortSignal): Promise<string> {
    if (this.hashedValue !== null) return this.hashedValue
    await this.doHash(signal)
    return this.hashedValue!
  }

  private async doHash(signal: AbortSignal): Promise<void> {
    if (this.hashedValue !== null) return

    this.setStatus(UPLOAD_STATUS.hashing)
    this.emitProgress()

    this.hashedValue = await computeFileHash(this.file, {
      signal,
      chunkSize: this.chunkSize,
      onProgress: (p: HashProgress) => {
        // 哈希阶段进度映射到 UploadProgress
        this.loaded = 0 // hashing 阶段 loaded 保持 0，进度用 percent
        // 记录哈希阶段进度基准（占 10%），供上传阶段平滑过渡
        this.hashPhasePercent = Math.round(p.percent * 0.1)
        this.emitProgress({ hashPercent: p.percent })
      },
    })
  }

  /** 逐片上传（跳过已传分片，每片失败自动重试） */
  private async uploadChunks(signal: AbortSignal): Promise<void> {
    for (let i = 0; i < this.totalChunks; i++) {
      if (signal.aborted) throw new DOMException('Aborted', 'AbortError')
      if (this.uploadedSet.has(i)) continue

      await withRetry(
        async (_attempt) => {
          const start = i * this.chunkSize
          const end = Math.min(start + this.chunkSize, this.file.size)
          const blob = this.file.slice(start, end)

          await uploadFileChunk(
            this.uploadId!,
            i,
            this.totalChunks,
            blob,
            signal,
          )

          this.uploadedSet.add(i)
          this.loaded = Math.min(
            this.uploadedSet.size * this.chunkSize,
            this.file.size,
          )
          this.speedTracker?.tick(this.loaded)
          this.emitProgress()
        },
        {
          maxRetries: UPLOAD.maxRetries,
          baseDelay: UPLOAD.retryDelay,
          signal,
        },
      )
    }
  }

  // ---- 工具方法 ----

  private setStatus(s: UploadStatus): void {
    this.status = s
  }

  /** 发出进度回调 */
  private emitProgress(extra?: { hashPercent?: number }): void {
    if (!this.opts.onProgress) return

    const speed = this.speedTracker?.speed ?? 0
    const eta = speed > 0
      ? Math.ceil((this.opts.size - this.loaded) / speed)
      : -1

    let percent: number
    if (this.status === UPLOAD_STATUS.hashing && extra?.hashPercent != null) {
      percent = Math.round(extra.hashPercent * 0.1) // 哈希占 10% 进度
    } else if (this.opts.size > 0) {
      const loadedPct = Math.round((this.loaded / this.opts.size) * 100)
      // 上传阶段：以哈希阶段基准做下限，防止哈希完成瞬间进度回跳
      percent = Math.max(this.hashPhasePercent, loadedPct)
    } else {
      percent = 100
    }

    this.opts.onProgress({
      status: this.status,
      loaded: this.loaded,
      total: this.opts.size,
      percent,
      speed,
      eta,
      uploadId: this.uploadId,
      uploadedChunks: this.uploadedSet.size,
      totalChunks: this.totalChunks,
      error: this.error,
    })
  }

  private isAbortError(err: unknown): boolean {
    return err instanceof DOMException && err.name === 'AbortError'
  }
}

// ============================================================
// 速度追踪器
// ============================================================

/**
 * 简易上传速度追踪器。
 * 滑动窗口统计最近 N 秒的速度。
 */
class SpeedTracker {
  private samples: { time: number; loaded: number }[] = []
  private lastLoaded = 0
  private lastTime = 0
  speed = 0

  tick(loaded: number): void {
    const now = performance.now()

    if (this.lastTime > 0) {
      const dt = (now - this.lastTime) / 1000
      if (dt > 0) {
        const delta = loaded - this.lastLoaded
        if (delta > 0) {
          this.samples.push({ time: now, loaded })
          // 保留最近 5 秒的样本
          const cutoff = now - 5000
          this.samples = this.samples.filter((s) => s.time >= cutoff)

          const first = this.samples[0]
          const last = this.samples[this.samples.length - 1]!
          const timeSpan = (last.time - first.time) / 1000
          if (timeSpan > 0) {
            this.speed = Math.round((last.loaded - first.loaded) / timeSpan)
          }
        }
      }
    }

    this.lastLoaded = loaded
    this.lastTime = now
  }
}

// ============================================================
// 工具函数：分片切分 & 已传集合
// ============================================================

/**
 * 计算文件的总分片数。
 */
export function calcTotalChunks(fileSize: number, chunkSize = UPLOAD.chunkSize): number {
  return Math.max(1, Math.ceil(fileSize / chunkSize))
}
