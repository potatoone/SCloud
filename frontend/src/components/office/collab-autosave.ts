/**
 * 协作模式自动保存的调度器（swd / sxl / spt 共用）。
 *
 * 只管"什么时候落盘"，不管"怎么落盘"：真正的打包与写回由各编辑器的
 * saveCollab 承担（内容与资产的采集方式三者不同），本模块只提供去抖节奏。
 *
 * 两条节奏约束（与 swd 协作初次实现时一致，抽 here 供三件套复用）：
 * - **去抖**：最后一次变更后 4s 落盘，把连续输入 / 连续拖拽合并成一次写回；
 * - **最大等待 15s**：持续编辑不能把去抖无限推迟，否则长时间不离手的
 *   文档始终不落盘，崩溃即丢全部。
 *
 * 失败退避（4s 起指数递增、上限 30s）与乐观锁冲突重试由调用方在
 * `run` 里决定：只有它知道错误码语义与基准刷新方式。
 */

/** 去抖间隔：最后一次变更后多久落盘 */
const DEBOUNCE_MS = 4000
/** 持续变更时的强制落盘上限（防去抖被无限推迟） */
const MAX_WAIT_MS = 15_000

export interface CollabSaveSchedulerOptions {
  /** 执行一次落盘（内部自行处理单飞 / 冲突 / 退避） */
  run: () => void | Promise<void>
  /**
   * 是否仍可排程（协作会话已建立且编辑器未销毁）。
   * 销毁后必须停止排程 —— 否则定时器会打到已拆掉的编辑器状态上。
   */
  isEnabled?: () => boolean
  /** 去抖间隔（默认 4s；冲突重试等场景可传更小的值显式覆盖） */
  debounceMs?: number
  /** 强制落盘上限（默认 15s） */
  maxWaitMs?: number
}

export interface CollabSaveScheduler {
  /** 请求一次落盘（去抖 + 最大等待合并） */
  schedule(delayMs?: number): void
  /** 编辑器销毁时调用：取消所有排程 */
  dispose(): void
}

/**
 * 创建协作保存调度器。
 *
 * 注意：**不因连接断开而跳过排程**。断线时本地 Y.Doc 仍握着用户的改动，
 * 照常写回才能保住它们（远端稍后重连会拿到容器版本）。跳过排程等于
 * "掉线期间的编辑一律不落盘"，与提示文案承诺的"恢复连接后自动同步"矛盾。
 */
export function createCollabSaveScheduler(
  opts: CollabSaveSchedulerOptions,
): CollabSaveScheduler {
  const debounceMs = opts.debounceMs ?? DEBOUNCE_MS
  const maxWaitMs = opts.maxWaitMs ?? MAX_WAIT_MS

  let debounceTimer: ReturnType<typeof setTimeout> | null = null
  let maxWaitTimer: ReturnType<typeof setTimeout> | null = null
  /** 本轮待落盘变更的首次请求时刻（0 = 当前无排程） */
  let pendingSince = 0
  let disposed = false

  const clearTimers = (): void => {
    if (debounceTimer) {
      clearTimeout(debounceTimer)
      debounceTimer = null
    }
    if (maxWaitTimer) {
      clearTimeout(maxWaitTimer)
      maxWaitTimer = null
    }
  }

  const fire = (): void => {
    clearTimers()
    pendingSince = 0
    void opts.run()
  }

  return {
    schedule(delayMs?: number): void {
      if (disposed) return
      if (opts.isEnabled && !opts.isEnabled()) return
      if (debounceTimer) clearTimeout(debounceTimer)
      debounceTimer = setTimeout(fire, delayMs ?? debounceMs)

      const now = Date.now()
      if (!pendingSince) {
        // 本轮首次请求：同时挂上"强制落盘"上限
        pendingSince = now
        maxWaitTimer = setTimeout(fire, maxWaitMs)
        return
      }
      // 距首次请求已超过上限：立即落盘，不再等去抖
      if (now - pendingSince >= maxWaitMs) {
        fire()
        return
      }
      // 剩余窗口不足 maxWaitMs：把上限定时器提前到本轮去抖之后
      if (maxWaitTimer) {
        clearTimeout(maxWaitTimer)
        maxWaitTimer = setTimeout(fire, Math.max(0, pendingSince + maxWaitMs - now))
      }
    },
    dispose(): void {
      disposed = true
      clearTimers()
    },
  }
}
