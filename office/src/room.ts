/**
 * 协作房间 — Yjs 文档会话（纯中继，不解析文档格式）。
 *
 * 架构（核心实现全在客户端，服务端只管交互数据）：
 * - swd 容器 ↔ Y.Doc 的转换全部在浏览器端完成（frontend/src/lib/office）；
 *   服务端持有的 Y.Doc 只是**状态缓存**：客户端连接时经 y-websocket 协议
 *   双向 sync（首个连接的客户端把本地全量状态推给服务端），服务端不解码内容。
 * - 持久化责任在客户端：编辑端把 Y.Doc 打包回 swd 直接回写主后端
 *   （PUT /files/binary）。服务端无保存流程，崩溃只丢客户端去抖保存窗口
 *   内的增量——与旧方案（服务端打包保存）的丢失窗口一致。
 *
 * 协议：y-protocols 标准 sync(0)/awareness(1) 消息（与 y-websocket 客户端兼容）。
 * 席位：票据携带 maxEditors（主后端读 COLLAB_MAX_EDITORS 下发），编辑席满则拒连。
 * 生命周期：房间空闲（无连接）超时 → 销毁内存态；房间总数受 config.maxRooms 约束；
 * 正常退出直接结束（无 flush），崩溃退出走 shutdownAllRooms 等待在途快照落盘。
 */
import * as Y from 'yjs'
import { WebSocket } from 'ws'
import * as syncProtocol from 'y-protocols/sync'
import * as awarenessProtocol from 'y-protocols/awareness'
import * as encoding from 'lib0/encoding'
import * as decoding from 'lib0/decoding'
import type { IncomingMessage } from 'node:http'

import { config } from './config'
import type { TicketPayload } from './ticket'
import { loadSnapshot, saveSnapshot } from './snapshot'

/** y-websocket 协议消息类型 */
const MESSAGE_SYNC = 0
const MESSAGE_AWARENESS = 1

/**
 * 自定义消息类型：播种权仲裁（K23）。
 *
 * 4/5 是刻意挑的：y-websocket 已占用 0(sync) / 1(awareness) / 2(auth) /
 * 3(queryAwareness)，挑未占用值才不会被标准客户端误读。旧客户端也不会因为
 * 收到 5 而出错 —— y-websocket 对未登记类型只打一条 console.error。
 */
const MESSAGE_SEED_REQUEST = 4
const MESSAGE_SEED_GRANT = 5

/**
 * 播种租约时长。
 *
 * 必须有过期时间：拿到权的一端若崩溃/抛错没播种，租约会一直占着，后续所有人
 * 一律被拒 → 房间永远空着，编辑者看到"0 段 0 字符"。这是"加锁"最典型的新毒态，
 * 所以租约不是"房内只签一次"，而是"签一次、SEED_LEASE_MS 后自动释放"。
 * 最长代价是极端情况下延迟这么久才自愈，远好过永久毒状态。
 */
const SEED_LEASE_MS = 30_000

/** 房间无连接后的保留时长（期间可重连恢复），到点销毁内存态 */
const ROOM_IDLE_MS = 30_000

/**
 * 房间最长存活时间，到点回收（断开所有连接 + 销毁内存态）。
 *
 * Yjs 删除内容只留墓碑，持续编辑会让服务端 Y.Doc 单调膨胀且从不整理；
 * 定期回收让房间回到"空房间"状态，由重连的客户端在首轮 sync 把本地全量
 * 状态推回来重建 —— 内容不丢（任一在线客户端都持有完整正文）。
 */
const ROOM_MAX_LIFETIME_MS = 6 * 60 * 60 * 1000

/**
 * 单连接待发送字节上限（背压保护）。
 * 慢客户端会让 ws 内部缓冲无限堆积；超限时主动断开，客户端自动重连并
 * 全量重同步，避免个别慢连接拖垮服务端内存。
 */
const MAX_BUFFERED_BYTES = 8 * 1024 * 1024

interface ConnMeta {
  /** 该连接上报过的 awareness clientID（断开时清理光标） */
  controlledIds: number[]
  /** 连接归属的用户 ID（字符串形式，避免雪花 ID 精度丢失）；撤销时按它匹配 */
  uid: string
}

export class Room {
  /** 房间 = 文件路径 */
  readonly path: string
  readonly ydoc = new Y.Doc()
  readonly awareness: awarenessProtocol.Awareness

  private conns = new Map<WebSocket, ConnMeta>()
  private editors = 0
  private maxEditors: number
  private destroyTimer: NodeJS.Timeout | null = null
  /** 房间创建时刻（用于 ROOM_MAX_LIFETIME_MS 回收） */
  private readonly createdAt = Date.now()
  /** 已销毁标记：销毁后的 close 回调等异步事件不应再操作本房间 */
  private destroyed = false
  /**
   * 快照回填是否完成。回填完成前不响应客户端的 sync（延迟到 ready 后主动发
   * syncStep1 触发重同步），避免客户端在房间内容尚未就绪时拿到空态。
   */
  private ready = false
  /** 在途的快照落盘 Promise（进程收尾时等待它，见 destroyAndFlush） */
  private snapshotFlush: Promise<unknown> = Promise.resolve()
  /**
   * 播种租约（K23）：同一房间同一时刻只签发一份播种权。
   * 持有者断开或租约过期即释放，见 SEED_LEASE_MS 与 handleSeedRequest。
   */
  private seedLease: { conn: WebSocket; expiresAt: number } | null = null

  // 模块级注册表创建房间（见文件底部 getOrCreateRoom），无跨模块实例化风险
  constructor(path: string, maxEditors: number) {
    this.path = path
    // 0 = 不限制（主后端 COLLAB_MAX_EDITORS=0 的约定）
    this.maxEditors = maxEditors > 0 ? maxEditors : 0
    this.awareness = new awarenessProtocol.Awareness(this.ydoc)
    // 内容变更 → 广播（origin 为某连接时排除发起连接；不落盘——持久化在客户端）
    this.ydoc.on('update', (update: Uint8Array, origin: unknown) => {
      this.broadcastSync(update, origin instanceof WebSocket ? origin : undefined)
    })
    // 光标/在线状态 → 广播（排除发起连接）；origin 为某连接时把新增 clientID
    // 记入该连接名下（断开时定向清理光标，与 y-websocket 服务端同一策略）
    this.awareness.on('update', (
      { added, updated, removed }: { added: number[]; updated: number[]; removed: number[] },
      origin: unknown,
    ) => {
      if (origin instanceof WebSocket) {
        const meta = this.conns.get(origin)
        if (meta) meta.controlledIds.push(...added)
      }
      const changed = [...added, ...updated, ...removed]
      if (changed.length === 0) return
      const encoder = encoding.createEncoder()
      encoding.writeVarUint(encoder, MESSAGE_AWARENESS)
      encoding.writeVarUint8Array(encoder, awarenessProtocol.encodeAwarenessUpdate(this.awareness, changed))
      const data = encoding.toUint8Array(encoder)
      for (const [conn] of this.conns) {
        if (conn !== origin) this.sendTo(conn, data)
      }
    })
    // 空房间也有寿命：创建后即排程销毁（首个连接在 bind 里取消），
    // 否则"连接失败 / 无人连上"的空房间会永久占着注册表
    this.scheduleDestroy()
    // 异步回填快照（若有）：完成后置 ready 并通知已连接的客户端重新 sync。
    // 必须放在构造末尾 —— 房间创建是同步的，bind 才能立即注册 message 监听，
    // 否则客户端连接后立刻发的 syncStep1 会因监听尚未注册而丢失。
    void this.restore()
  }

  /** 异步回填快照；完成后置 ready 并对已连接客户端发 syncStep1 触发重同步 */
  private async restore(): Promise<void> {
    const snap = await loadSnapshot(this.path)
    if (this.destroyed) return // 期间房间可能已空闲销毁
    if (snap && snap.data.length > 0) {
      try {
        Y.applyUpdate(this.ydoc, snap.data)
        console.log(`[room ${this.path}] restored snapshot (${snap.data.length} bytes, v${snap.version})`)
      } catch (err) {
        console.warn(`[room ${this.path}] snapshot apply failed:`, err)
      }
    }
    this.ready = true
    for (const [conn] of this.conns) {
      this.sendSyncHello(conn)
      this.sendSyncState(conn)
    }
  }

  /** 主动发 syncStep1，触发客户端回复 syncStep2 完成内容同步 */
  private sendSyncHello(conn: WebSocket): void {
    if (conn.readyState !== WebSocket.OPEN) return
    const enc = encoding.createEncoder()
    encoding.writeVarUint(enc, MESSAGE_SYNC)
    syncProtocol.writeSyncStep1(enc, this.ydoc)
    try {
      conn.send(encoding.toUint8Array(enc))
    } catch {
      /* ignore */
    }
  }

  /**
   * 主动发 syncStep2（服务端当前全量状态）。
   *
   * 为什么必须发：y-websocket 客户端**只在收到 step2 时**才把 `synced` 置 true
   * （见 y-websocket.js messageHandlers[messageSync]：仅 messageYjsSyncStep2 会
   * 触发 emitSynced）。而 ready 之前到达的客户端 step1 会被丢弃（见 on('message')），
   * restore 完成后若只补发 step1，客户端会回 step2、服务端应用后不再回复 ——
   * 客户端永远收不到 step2，**协作会话建立不起来**（前端表现为 4s sync 超时后
   * 静默回退单机）。配置了 SCLOUD_OFFICE_BACKEND 时 restore 要发一次真实 HTTP，
   * 客户端几乎必然落在 ready 之前，因此这不是边缘情况而是常态。
   */
  private sendSyncState(conn: WebSocket): void {
    if (conn.readyState !== WebSocket.OPEN) return
    const enc = encoding.createEncoder()
    encoding.writeVarUint(enc, MESSAGE_SYNC)
    syncProtocol.writeSyncStep2(enc, this.ydoc)
    try {
      conn.send(encoding.toUint8Array(enc))
    } catch {
      /* ignore */
    }
  }

  /** 编辑席位数（对外状态） */
  get editorCount(): number {
    return this.editors
  }

  /**
   * 向单个连接发送，带背压保护。
   * 缓冲超过 MAX_BUFFERED_BYTES 时主动断开该连接（客户端会自动重连并全量重同步），
   * 而不是继续堆积 ws 内部缓冲。异常吞掉：单个连接的发送失败不应中断广播循环。
   */
  private sendTo(conn: WebSocket, data: Uint8Array): void {
    if (conn.readyState !== WebSocket.OPEN) return
    if (conn.bufferedAmount > MAX_BUFFERED_BYTES) {
      // 慢连接：断开让它重连并全量重同步，而不是无限堆积缓冲拖垮进程
      try {
        conn.close(1009, 'backpressure')
      } catch {
        /* ignore */
      }
      return
    }
    try {
      conn.send(data)
    } catch {
      /* ignore */
    }
  }

  /**
   * 播种权仲裁（K23）。
   *
   * 房间为空时多个客户端可能同时判定"该我播种"，各插一份 → CRDT 并列合并 →
   * 正文翻倍。房间是否为空由**客户端**判定（只有它认得文档格式，服务端不解析
   * 正文），服务端只做它唯一能做对的事：**同一时刻只签发一份播种权**。
   *
   * 拒发的三种情况：
   *  - viewer：它的写入本来就进不了房间（sync 分支已拒），给它权只会让真正的
   *    播种者被误拒；
   *  - 快照回填未完成（!ready）：此刻的"空"是假的，回填完可能就有内容；
   *  - 租约被**另一个仍在连接中**的端持有且未过期。
   */
  private handleSeedRequest(ws: WebSocket, isEditor: boolean): void {
    if (!isEditor || !this.ready) {
      this.sendSeedGrant(ws, false)
      return
    }
    const now = Date.now()
    const held = this.seedLease
    if (held && held.conn !== ws && held.conn.readyState === WebSocket.OPEN && held.expiresAt > now) {
      this.sendSeedGrant(ws, false)
      return
    }
    this.seedLease = { conn: ws, expiresAt: now + SEED_LEASE_MS }
    this.sendSeedGrant(ws, true)
  }

  /** 回播种裁定：`[MESSAGE_SEED_GRANT, 0|1]` */
  private sendSeedGrant(ws: WebSocket, granted: boolean): void {
    const enc = encoding.createEncoder()
    encoding.writeVarUint(enc, MESSAGE_SEED_GRANT)
    encoding.writeVarUint(enc, granted ? 1 : 0)
    this.sendTo(ws, encoding.toUint8Array(enc))
  }

  /** 广播 Y.Doc 增量（sync/update 消息，排除发起连接） */
  private broadcastSync(update: Uint8Array, exclude?: WebSocket): void {
    const encoder = encoding.createEncoder()
    encoding.writeVarUint(encoder, MESSAGE_SYNC)
    syncProtocol.writeUpdate(encoder, update)
    const data = encoding.toUint8Array(encoder)
    for (const [conn] of this.conns) {
      if (conn !== exclude) this.sendTo(conn, data)
    }
  }

  /**
   * 接入连接。编辑席满时关闭（4003），由前端回退单机模式。
   */
  bind(ws: WebSocket, ticket: TicketPayload, req: IncomingMessage): void {
    // 席位上限按「最新票据与房间当前值的较大者」合并,使 COLLAB_MAX_EDITORS
    // 热更对存活房间立即生效(放宽方向);取较大值是为了不把已在线的编辑者
    // 突然挤下线。0 表示不限制,等价于正无穷。
    const asBound = (v: number) => (v > 0 ? v : Number.POSITIVE_INFINITY)
    const merged = Math.max(asBound(this.maxEditors), asBound(ticket.maxEditors))
    this.maxEditors = Number.isFinite(merged) ? merged : 0

    // 房间存活超上限 → 回收（断开房内所有连接并销毁）。
    //
    // 仅在房内存在 **editor** 连接时才回收：editor 重连后会用 sync step2 把本地
    // 全量状态（与原房间同一批 CRDT 条目）推回空房间完成重建，各端合并幂等。
    // 而 viewer 的写入被丢弃、无法回填 —— 若房间只剩 viewer，回收会留下
    // "空房间 + 仍持有旧条目的 viewer"：此后若有 editor 打开并从容器重新播种
    // （新 clientID 的新条目），viewer 会把两批条目并列合并，**在自己视图里看到
    // 重复正文**（editor 收不到 viewer 的旧条目，保存不受影响，属显示层问题）。
    //
    // 纯 viewer 房间不回收也无害：无人可写，其 Y.Doc 不会增长（无墓碑累积），
    // 且全员断开后仍会按空闲逻辑销毁 —— 那时不存在持有状态的连接。
    if (this.isExpired() && this.editors > 0) {
      ws.close(4004, 'room recycled')
      this.destroy()
      return
    }
    // maxEditors === 0 表示不限制（含 viewer 连接不占编辑席位）
    if (ticket.role !== 'viewer' && this.maxEditors > 0 && this.editors >= this.maxEditors) {
      ws.close(4003, 'editors full')
      return
    }
    const isEditor = ticket.role !== 'viewer'
    if (isEditor) this.editors++
    const meta: ConnMeta = {
      controlledIds: [],
      uid: ticket.uidStr ?? String(ticket.uid),
    }
    this.conns.set(ws, meta)
    if (this.destroyTimer) {
      clearTimeout(this.destroyTimer)
      this.destroyTimer = null
    }

    // 建立连接：快照回填完成后主动发 sync step1（官方 y-websocket 服务端行为）。
    // 回填未完成前不发 —— 否则客户端拿到的 step2 是空态；ready 后由 restore()
    // 统一补发。只发 awareness 不够：客户端等不到服务端内容时会在 4s 超时后回退单机。
    if (this.ready) {
      this.sendSyncHello(ws)
      this.sendSyncState(ws)
    }

    // 初始 awareness 全量（在线状态/光标颜色，与内容无关，立即发）
    const hello = encoding.createEncoder()
    encoding.writeVarUint(hello, MESSAGE_AWARENESS)
    encoding.writeVarUint8Array(
      hello,
      awarenessProtocol.encodeAwarenessUpdate(this.awareness, [...this.awareness.getStates().keys()]),
    )
    if (ws.readyState === WebSocket.OPEN) ws.send(encoding.toUint8Array(hello))

    ws.on('message', (data) => {
      let msg: decoding.Decoder
      try {
        msg = decoding.createDecoder(new Uint8Array(data as Buffer))
      } catch {
        return
      }
      try {
        const type = decoding.readVarUint(msg)
        if (type === MESSAGE_SYNC) {
          // 快照回填中：先忽略 sync，等 restore() 置 ready 后发 syncStep1 触发
          // 客户端重新走完整同步（客户端会在收到 step1 后回 step2）
          if (!this.ready) return
          const encoder = encoding.createEncoder()
          encoding.writeVarUint(encoder, MESSAGE_SYNC)
          if (isEditor) {
            // step1 → 回 step2；step2/update → 应用（origin=ws，广播时排除自身）
            syncProtocol.readSyncMessage(msg, encoder, this.ydoc, ws)
          } else {
            // viewer（只读）：只允许完成握手取到服务端状态，不得回写。
            // step2 / update 会把本地内容合并进房间 Y.Doc —— 那等于绕过只读
            // 约束把改动写进协作文档，因此只处理 step1（readSyncStep1 只编码
            // 响应、不改动 doc），其余子类型丢弃。
            const subType = decoding.readVarUint(msg)
            if (subType === syncProtocol.messageYjsSyncStep1) {
              syncProtocol.readSyncStep1(msg, encoder, this.ydoc)
            }
          }
          // 判据必须是"编码器里有没有负载"（length > 1）。
          // readSyncMessage 返回的是**消息类型**：step1 返回 0 → 原判据 >0 为假，
          // 刚写好的整篇 step2 被丢弃（客户端永远拿不到初始内容）；
          // update 返回 2 → 又发出只有一个类型字节的空 sync 消息。
          if (encoding.length(encoder) > 1 && ws.readyState === WebSocket.OPEN) {
            ws.send(encoding.toUint8Array(encoder))
          }
        } else if (type === MESSAGE_AWARENESS) {
          // clientID 归属由 awareness 'update' 事件统一收集（见上）
          const update = decoding.readVarUint8Array(msg)
          awarenessProtocol.applyAwarenessUpdate(this.awareness, update, ws)
        } else if (type === MESSAGE_SEED_REQUEST) {
          this.handleSeedRequest(ws, isEditor)
        }
      } catch (err) {
        console.error(`[room ${this.path}] message error:`, err)
      }
    })

    ws.on('close', () => {
      if (!this.conns.delete(ws)) return
      // 播种者中途退出：立即释放租约，让还在房里的端不必等 TTL 过期才能补播种
      if (this.seedLease?.conn === ws) this.seedLease = null
      if (meta.controlledIds.length > 0) {
        awarenessProtocol.removeAwarenessStates(this.awareness, meta.controlledIds, null)
      }
      if (isEditor) this.editors--
      if (this.conns.size === 0) this.scheduleDestroy()
    })
    ws.on('error', () => {
      try {
        ws.close()
      } catch {
        /* ignore */
      }
    })
    void req
  }

  /** 是否已超过最长存活时间 */
  private isExpired(): boolean {
    return Date.now() - this.createdAt >= ROOM_MAX_LIFETIME_MS
  }

  /**
   * 销毁房间并释放全部资源。
   *
   * 必须显式销毁 Y.Doc：awareness 内部有一个每 3s 的 setInterval，
   * 只有 destroy() 才会 clearInterval —— 此前仅 `registry.delete()` 摘除引用，
   * 定时器与整个房间对象（Room/Y.Doc/Awareness）都因闭包引用而无法回收，
   * 长跑进程会持续泄漏定时器与内存。
   */
  private destroy(): void {
    if (this.destroyed) return
    this.destroyed = true
    if (this.destroyTimer) {
      clearTimeout(this.destroyTimer)
      this.destroyTimer = null
    }
    // 先编码快照（必须在 ydoc.destroy() 之前），非空房间才写。
    // encodeStateAsUpdate 生成无墓碑的紧凑态 —— 每次销毁/重建即顺带压缩，
    // 解决长期编辑 Y.Doc 只增不减的问题。
    let snapshot: Uint8Array | null = null
    try {
      if (this.ydoc.store.clients.size > 0) {
        snapshot = Y.encodeStateAsUpdate(this.ydoc)
      }
    } catch {
      snapshot = null
    }
    // 回收场景：先断开所有连接（客户端会自动重连并重建房间）
    for (const [conn] of this.conns) {
      try {
        conn.close(4004, 'room recycled')
      } catch {
        /* ignore */
      }
    }
    this.conns.clear()
    // ydoc.destroy() 会连带销毁 awareness（y-protocols 内部绑定了 doc 的 'destroy'）
    this.ydoc.destroy()
    registry.delete(this.path)
    // 异步落盘（不阻塞销毁；saveSnapshot 自身吞掉失败，快照是增强功能）。
    // 记在 snapshotFlush 上：崩溃退出路径用 destroyAndFlush 等它，避免最后一份快照丢失。
    if (snapshot) {
      this.snapshotFlush = saveSnapshot(this.path, snapshot)
    }
    console.log(
      `[room ${this.path}] destroyed (age=${Math.round((Date.now() - this.createdAt) / 1000)}s, snapshot=${snapshot ? `${snapshot.length}B` : 'none'})`,
    )
  }

  /** 是否已销毁（getOrCreateRoom 用它排除"注册表尚未摘除"的窗口） */
  get isDestroyed(): boolean {
    return this.destroyed
  }

  /**
   * 销毁并等待快照落盘（进程收尾路径，见 shutdownAllRooms）。
   * 常规销毁仍是 fire-and-forget（见 destroy 注释）：只有崩溃退出需要等，
   * 否则在途的 saveSnapshot 会随 process.exit 一起被丢掉。
   */
  async destroyAndFlush(): Promise<void> {
    this.destroy()
    await this.snapshotFlush
  }

  /** 房间内在线用户 ID（去重，撤销轮询用） */
  connectedUserIDs(): string[] {
    const ids = new Set<string>()
    for (const meta of this.conns.values()) ids.add(meta.uid)
    return [...ids]
  }

  /** 关闭指定用户的全部连接，返回关闭数量（撤销权限时调用） */
  closeUser(uid: string, code: number, reason: string): number {
    if (!uid) return 0
    let closed = 0
    for (const [conn, meta] of this.conns) {
      if (meta.uid !== uid) continue
      try {
        conn.close(code, reason)
      } catch {
        /* ignore */
      }
      closed++
    }
    return closed
  }

  /** 房间空闲 → 销毁内存态（文档持久化在客户端，无保存责任） */
  private scheduleDestroy(): void {
    if (this.destroyed) return
    if (this.destroyTimer) clearTimeout(this.destroyTimer)
    // 超过最长存活时间的房间不再享受 30s 宽限：立即销毁，尽快释放累积的墓碑
    const delay = this.isExpired() ? 0 : ROOM_IDLE_MS
    this.destroyTimer = setTimeout(() => {
      this.destroyTimer = null
      if (this.conns.size > 0) return // 期间已有新连接
      this.destroy()
    }, delay)
  }
}

/** 房间注册表 */
const registry = new Map<string, Room>()

/** 房间数达上限时抛出：由调用方（main.ts）转成拒绝握手，而不是静默失败 */
export class RoomLimitError extends Error {
  constructor(readonly rooms: number) {
    super(`room limit reached (${rooms})`)
    this.name = 'RoomLimitError'
  }
}

/**
 * 获取或创建房间（同步）。
 *
 * 房间创建是同步的，快照回填在 Room 构造内异步进行（见 restore()）——这是刻意
 * 设计：bind 必须紧跟 handleUpgrade 同步执行、立即注册 ws 的 message 监听，否则
 * 客户端连接后马上发送的 syncStep1 会因监听尚未注册而被 ws 丢弃（表现为"协作
 * 拿不到内容"）。快照回填完成后由 restore() 置 ready 并补发 syncStep1。
 *
 * 房间数受 config.maxRooms 约束：path 由客户端提供（= 文件路径），无上限时
 * 恶意枚举路径即可让房间对象（每个含 Y.Doc、awareness 定时器与 Map）无界增长。
 *
 * @throws RoomLimitError 已达上限且该路径尚无房间
 */
export function getOrCreateRoom(path: string, maxEditors: number): Room {
  const existing = registry.get(path)
  // 显式排除已销毁的房间：destroy() 内同步摘除注册表，理论上取不到已销毁实例，
  // 但一旦 destroy 将来出现异步插入点，返回它会让新连接绑到已 destroy 的
  // Y.Doc 上（表现为"协作连上却永远拿不到内容"）。
  if (existing && !existing.isDestroyed) return existing
  if (registry.size >= config.maxRooms) {
    throw new RoomLimitError(registry.size)
  }
  const room = new Room(path, maxEditors)
  registry.set(path, room)
  console.log(`[room ${path}] created (maxEditors=${maxEditors})`)
  return room
}

/**
 * 进程收尾：关闭全部房间并等待快照落盘（未捕获异常后的优雅退出，见 main.ts）。
 * 只调 destroy() 的话，在途的 saveSnapshot 会随 process.exit 一起丢失 ——
 * 那正是崩溃场景下最需要保住的一份状态。
 */
export async function shutdownAllRooms(): Promise<void> {
  const rooms = [...registry.values()]
  await Promise.allSettled(rooms.map((room) => room.destroyAndFlush()))
}

/** 当前全部房间的在线用户 ID（去重，撤销轮询用） */
export function onlineUserIDs(): string[] {
  const ids = new Set<string>()
  for (const room of registry.values()) {
    if (room.isDestroyed) continue
    for (const uid of room.connectedUserIDs()) ids.add(uid)
  }
  return [...ids]
}

/** 关闭指定用户在全部房间的连接，返回关闭数量 */
export function closeUserEverywhere(uid: string, code: number, reason: string): number {
  let closed = 0
  for (const room of registry.values()) {
    if (room.isDestroyed) continue
    closed += room.closeUser(uid, code, reason)
  }
  return closed
}
