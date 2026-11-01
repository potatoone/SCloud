/**
 * 播种权仲裁（K23）
 *
 * 背景：房间为空时多个客户端几乎同时打开同一文档，会各自判定"该我播种"，
 * 于是各插一份正文 —— CRDT 把两份并列合并 → **正文翻倍**。此前靠
 * 200~700ms 随机退避 + 二次确认把各端错开，那是**概率缓解**：两次退避撞在
 * 一起（或某端机器慢、sync 到达晚）时仍会翻倍。
 *
 * 彻底消除需要服务端仲裁，因为只有服务端能看到"同一房间的全部连接"。
 * 这里定义最小协议（两个新消息类型，payload 各 1 字节）：
 *
 *   客户端 → 服务端 `[4]`        申请播种权
 *   服务端 → 客户端 `[5, 0|1]`   裁定：1 = 你播种，0 = 已有人持有租约
 *
 * 三条必须守住的性质（每条都对应一个真实的坑）：
 *  1. **租约必须有过期时间**。拿到权的一端若崩溃/抛错没播种，租约不会自己消失，
 *     后续所有人一律被拒 → 房间永远空着。这正是"加锁"最容易引入的新毒态
 *     （known-issues K23 明确警告过）。服务端给租约带 TTL，过期后重新开放申请。
 *  2. **版本错配必须安全**。旧版 office 只认消息类型 0/1，收到 `[4]` 会静默丢弃，
 *     客户端等不到裁定 → 判定 `unsupported` → 调用方退回随机退避 + 二次确认。
 *     绝不能因为服务端不认识这条消息就退化成"谁都不播种"。
 *  3. **只有拿到租约才播种**。被拒的一端改为"等播种者的内容同步过来"，
 *     而不是自己也写一份 —— 否则仲裁形同虚设。
 */
import type { WebsocketProvider } from 'y-websocket'

/** 客户端 → 服务端：申请播种权（无负载） */
export const SEED_MSG_REQUEST = 4
/** 服务端 → 客户端：后跟 1 字节裁定值 */
export const SEED_MSG_GRANT = 5

/** 等不到裁定时长：超过即认定服务端不支持仲裁（旧版 office） */
const VERDICT_TIMEOUT_MS = 1500

const WS_OPEN = 1

export type SeedVerdict =
  /** 拿到播种权 */
  | 'granted'
  /** 已有别人持有租约：不要播种，等它的内容同步过来 */
  | 'denied'
  /** 服务端不支持仲裁（旧版 / 连接不可用）：调用方退回概率缓解 */
  | 'unsupported'

/**
 * 把 WS 消息负载统一成 Uint8Array。
 * 浏览器侧 y-websocket 设了 `binaryType='arraybuffer'`（data 为 ArrayBuffer），
 * Node 侧 `ws` 可能给 Buffer —— 两边都要能读，否则协作集成测试与真实浏览器
 * 会得到不同结果。
 */
function toBytes(data: unknown): Uint8Array | null {
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
  }
  return null
}

/**
 * 向 office 服务申请播种权。
 *
 * 解析走自己的 `message` 监听器而不是 `provider.messageHandlers`：
 * 后者会把 lib0 的 Decoder 暴露给调用方，为此要在前端直接依赖 `lib0`
 * （它只是 y-websocket 的传递依赖）。`messageHandlers` 仍登记一个空实现 ——
 * 只为挡掉 y-websocket 对未知消息类型的 `console.error('Unable to compute message')`。
 */
export function requestSeedGrant(
  provider: WebsocketProvider,
  timeoutMs: number = VERDICT_TIMEOUT_MS,
): Promise<SeedVerdict> {
  const ws = provider.ws
  if (!ws || ws.readyState !== WS_OPEN) return Promise.resolve('unsupported' as const)
  provider.messageHandlers[SEED_MSG_GRANT] = () => {
    /* 负载由下面的 message 监听器解析 */
  }

  return new Promise<SeedVerdict>((resolve) => {
    let settled = false
    const finish = (v: SeedVerdict): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      ws.removeEventListener('message', listener)
      resolve(v)
    }
    const listener = ((ev: MessageEvent) => {
      const bytes = toBytes(ev?.data)
      if (!bytes || bytes.length < 2 || bytes[0] !== SEED_MSG_GRANT) return
      finish(bytes[1] === 1 ? 'granted' : 'denied')
    }) as EventListener
    const timer = setTimeout(() => finish('unsupported'), timeoutMs)
    ws.addEventListener('message', listener)
    try {
      ws.send(new Uint8Array([SEED_MSG_REQUEST]))
    } catch {
      finish('unsupported')
    }
  })
}

/**
 * 轮询等待条件成立（播种被拒后等别人的内容同步过来）。
 * 用轮询而非事件：房间是否"有正文"取决于文档格式，只有调用方知道，
 * 给它一个谓词比在协议里再开一条语义通道简单得多。
 */
export async function waitFor(
  predicate: () => boolean,
  timeoutMs: number,
  intervalMs = 100,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (predicate()) return true
    if (Date.now() >= deadline) return false
    await new Promise((r) => setTimeout(r, intervalMs))
  }
}
