/**
 * 下载管理器 — 用户主动"保存到本机"的下载统一入口。
 *
 * 解决两类问题（R4：下载取消 / 跨标签页同步）：
 *  1. 可取消：每次下载绑定一个 AbortController，UI 可随时中止底层 fetch；
 *     分片下载链路已支持 signal，取消即中断剩余分片请求。
 *  2. 跨标签页同步：通过 BroadcastChannel('scloud:downloads') 在同源标签页间
 *     广播下载状态。某一标签页发起的下载会以"leader"身份真正拉取字节，
 *     其它标签页仅镜像状态并显示取消按钮；取消消息由 leader 处理并 abort 自身的
 *     AbortController，从而实现"任意标签页都能取消"的真实中止。
 */

import { filesApi, filenameFromDisposition, saveBlob } from '@/lib/api/files'

export type DownloadStatus = 'pending' | 'active' | 'done' | 'error' | 'canceled'

export interface DownloadState {
  id: string
  path: string
  filename: string
  loaded: number
  total: number
  status: DownloadStatus
  error?: string
  /** 真正执行拉取的标签页 id；其它标签页收到状态后仅镜像 */
  tabId: string
  startedAt: number
}

const CHANNEL_NAME = 'scloud:downloads'

/** 本标签页唯一 id（刷新后变化，仅用于本轮会话内的 leader 判定） */
const tabId =
  typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `tab-${Date.now()}-${Math.random().toString(36).slice(2)}`

type ChannelMsg =
  | { kind: 'state'; state: DownloadState }
  | { kind: 'cancel'; id: string }

/** 路径 → 稳定 id（同一文件多次点击只产生一个下载任务） */
function idOf(path: string): string {
  let h = 5381
  for (let i = 0; i < path.length; i++) {
    h = (h * 33) ^ path.charCodeAt(i)
  }
  return `dl-${(h >>> 0).toString(36)}-${path.length}`
}

function basename(path: string): string {
  return path.split('/').pop() || path
}

function isAbort(err: unknown): boolean {
  return (
    err instanceof DOMException &&
    (err.name === 'AbortError' || err.name === 'TimeoutError')
  )
}

class DownloadManager {
  private downloads = new Map<string, DownloadState>()
  private controllers = new Map<string, AbortController>()
  private listeners = new Set<(list: DownloadState[]) => void>()
  private autoRemoveTimer = new Map<string, ReturnType<typeof setTimeout>>()
  private channel: BroadcastChannel | null = null

  constructor() {
    if (typeof BroadcastChannel !== 'undefined') {
      this.channel = new BroadcastChannel(CHANNEL_NAME)
      this.channel.addEventListener('message', (e: MessageEvent<ChannelMsg>) =>
        this.onRemote(e.data),
      )
    }
  }

  /** 当前所有下载（按开始时间排序） */
  list(): DownloadState[] {
    return [...this.downloads.values()].sort((a, b) => a.startedAt - b.startedAt)
  }

  /** 订阅状态变化；立即以当前状态回调一次，返回取消订阅函数 */
  subscribe(cb: (list: DownloadState[]) => void): () => void {
    this.listeners.add(cb)
    cb(this.list())
    return () => this.listeners.delete(cb)
  }

  /** 发起一次下载（若同一文件正在下载则忽略） */
  start(path: string): void {
    const id = idOf(path)
    const existing = this.downloads.get(id)
    if (existing && (existing.status === 'pending' || existing.status === 'active')) {
      return
    }

    const controller = new AbortController()
    this.controllers.set(id, controller)
    const state: DownloadState = {
      id,
      path,
      filename: basename(path),
      loaded: 0,
      total: 0,
      status: 'pending',
      tabId,
      startedAt: Date.now(),
    }
    this.downloads.set(id, state)
    this.broadcast(state)
    this.emit()

    void this.run(id, controller.signal)
  }

  /** 取消下载：本标签页是 leader 则直接 abort；否则请 leader 标签页 abort */
  cancel(id: string): void {
    const local = this.controllers.get(id)
    if (local) {
      local.abort()
    } else {
      this.channel?.postMessage({ kind: 'cancel', id } satisfies ChannelMsg)
    }
    const s = this.downloads.get(id)
    if (s && (s.status === 'pending' || s.status === 'active')) {
      s.status = 'canceled'
      this.broadcast(s)
      this.emit()
      this.scheduleAutoRemove(id)
    }
  }

  /** 用户手动移除（仅本地视图，已结束的任务） */
  remove(id: string): void {
    this.clearAutoRemove(id)
    this.downloads.delete(id)
    this.emit()
  }

  private async run(id: string, signal: AbortSignal): Promise<void> {
    const state = this.downloads.get(id)
    if (!state) return
    state.status = 'active'

    try {
      const { blob, headers } = await filesApi.download(state.path, {
        signal,
        onProgress: (loaded, total) => {
          const s = this.downloads.get(id)
          if (!s) return
          s.loaded = loaded
          s.total = total
          this.broadcast(s)
          this.emit()
        },
      })
      if (signal.aborted) throw new DOMException('aborted', 'AbortError')
      const filename = filenameFromDisposition(headers.get('Content-Disposition'), state.path)
      saveBlob(blob, filename)
      state.loaded = state.total || 1
      state.status = 'done'
    } catch (err) {
      if (signal.aborted || isAbort(err)) {
        state.status = 'canceled'
      } else {
        state.status = 'error'
        state.error = err instanceof Error ? err.message : 'download failed'
      }
    } finally {
      this.controllers.delete(id)
      this.broadcast(state)
      this.emit()
      this.scheduleAutoRemove(id)
    }
  }

  private scheduleAutoRemove(id: string): void {
    this.clearAutoRemove(id)
    const timer = setTimeout(() => this.remove(id), 4000)
    this.autoRemoveTimer.set(id, timer)
  }

  private clearAutoRemove(id: string): void {
    const t = this.autoRemoveTimer.get(id)
    if (t) {
      clearTimeout(t)
      this.autoRemoveTimer.delete(id)
    }
  }

  private onRemote(msg: ChannelMsg): void {
    if (msg.kind === 'cancel') {
      // 本标签页若正在拉取该下载，则真正中止
      this.controllers.get(msg.id)?.abort()
      return
    }
    // state 广播：镜像其它标签页的下载进度
    const incoming = msg.state
    const local = this.downloads.get(incoming.id)
    // 本标签页是 leader 时以本地权威状态为准，忽略镜像
    if (local && local.tabId === tabId) return
    this.downloads.set(incoming.id, incoming)
    this.emit()
    if (incoming.status !== 'pending' && incoming.status !== 'active') {
      this.scheduleAutoRemove(incoming.id)
    }
  }

  private broadcast(state: DownloadState): void {
    this.channel?.postMessage({ kind: 'state', state } satisfies ChannelMsg)
  }

  private emit(): void {
    const list = this.list()
    this.listeners.forEach((l) => l(list))
  }
}

/** 全局单例：所有标签页共享同一跨页同步通道 */
export const downloadManager = new DownloadManager()
