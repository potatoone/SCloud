/**
 * 协作会话票据验证 — 与主后端（Go）对齐的 HMAC 票据。
 *
 * 格式：base64url(payloadJSON) + "." + base64url(HMAC_SHA256(payload, secret))
 * payload: { v, room, uid, name, maxEditors, exp, jti }
 *
 * 票据由主后端在 POST /files/collab-session 签发（用户登录态 + 写权限校验后），
 * 本服务只做本地验证（无需回调主后端）。
 */
import { createHmac, timingSafeEqual } from 'node:crypto'
import { config } from './config'

export interface TicketPayload {
  v: number
  /** 房间 = 文件路径（签发时绑定，防止跨文件重放） */
  room: string
  uid: number
  /**
   * 用户 ID 的十进制字符串。雪花 ID 超出 JS 安全整数上限，uid(number) 会丢精度，
   * 因此撤销标记匹配一律用本字段（缺失时回退 uid，仅兼容旧票据）。
   */
  uidStr?: string
  name: string
  /** 角色：editor 可写；viewer 只读（拒绝写入且不占编辑席位） */
  role: 'editor' | 'viewer'
  /** 编辑席位上限（主后端读取 COLLAB_MAX_EDITORS 下发，本服务执行） */
  maxEditors: number
  /** 过期时间（Unix 秒） */
  exp: number
  /** 签发时刻（Unix 秒）。撤销标记只拒绝撤销前签发的票。 */
  iat?: number
  jti: string
}

function b64urlToJson(s: string): unknown {
  return JSON.parse(Buffer.from(s, 'base64url').toString('utf8'))
}

/** 常量时间比较签名 */
function sigMatches(payload: string, sigB64: string): boolean {
  const expect = createHmac('sha256', config.secret).update(payload).digest()
  let actual: Buffer
  try {
    actual = Buffer.from(sigB64, 'base64url')
  } catch {
    return false
  }
  if (actual.length !== expect.length) return false
  return timingSafeEqual(actual, expect)
}

/**
 * 已使用票据的记录：jti → { 失效时刻, 已用次数 }（重放防护）。
 *
 * 为什么不是"严格一次性"：客户端在 connection-close 时会立刻续票并写回
 * provider.params（collab.ts 的 attachTicketRefresh），但 y-websocket 的重连
 * 可能先于续票请求返回而发生 —— 严格一次性会把这种"同一张票重连"判为攻击，
 * 表现为网络抖动后协作被判死。因此默认允许同一 jti 在有效期内使用
 * config.ticketMaxUses 次（置 1 即严格一次性），既覆盖重连竞态，又不再像此前
 * 那样"完全不校验 jti"（票据一旦泄漏即可在 TTL 内无限重放）。
 *
 * 存储是进程内的：多实例部署下各实例各自计数（单实例部署无此问题）。
 * 记录按 exp 清理（摊销清理，见 purgeExpiredJti），内存占用与"有效期内的连接数"同阶。
 */
const jtiUses = new Map<string, { expMs: number; uses: number }>()

/** 上次摊销清理时刻；避免每次校验都遍历整表 */
let lastPurgeAt = 0
/** 摊销清理间隔：票据 TTL 通常为小时级，分钟级清理足够 */
const JTI_PURGE_INTERVAL_MS = 60_000
/** 表大小的硬上限：超过即强制清理，兜住"签名校验失败不落表但合法票大量涌入"的极端情况 */
const JTI_MAX_ENTRIES = 100_000

function purgeExpiredJti(now: number): void {
  if (now - lastPurgeAt < JTI_PURGE_INTERVAL_MS && jtiUses.size < JTI_MAX_ENTRIES) return
  lastPurgeAt = now
  for (const [jti, entry] of jtiUses) {
    if (entry.expMs <= now) jtiUses.delete(jti)
  }
}

/** 记一次 jti 使用；超出上限时抛错（调用方据此拒绝升级握手） */
function consumeJti(jti: string, expMs: number, now: number): void {
  purgeExpiredJti(now)
  const entry = jtiUses.get(jti)
  if (!entry) {
    jtiUses.set(jti, { expMs, uses: 1 })
    return
  }
  entry.uses += 1
  if (entry.uses > config.ticketMaxUses) {
    throw new Error(`ticket replay detected (jti used ${entry.uses} times)`)
  }
}

/**
 * 验证票据：签名 / 过期 / 房间绑定 / jti 使用次数。
 * 失败抛出带原因的 Error（调用方决定拒绝方式）。
 *
 * 校验通过即视为"消费一次"（票据重放防护，见 jtiUses 说明）。
 */
export function verifyTicket(ticket: string, room: string): TicketPayload {
  const dot = ticket.indexOf('.')
  if (dot <= 0) throw new Error('malformed ticket')
  const payloadB64 = ticket.slice(0, dot)
  const sigB64 = ticket.slice(dot + 1)
  if (!sigMatches(payloadB64, sigB64)) throw new Error('bad signature')

  const payload = b64urlToJson(payloadB64) as Partial<TicketPayload>
  if (payload.v !== 1 || typeof payload.room !== 'string') throw new Error('bad payload')
  if (typeof payload.exp !== 'number' || payload.exp * 1000 < Date.now()) {
    throw new Error('ticket expired')
  }
  if (payload.room !== room) throw new Error('room mismatch')
  // jti 必填：签发票据的后端始终带该字段，缺失说明票据不是当前后端签发的
  if (typeof payload.jti !== 'string' || payload.jti === '') throw new Error('bad payload: no jti')
  consumeJti(payload.jti, payload.exp * 1000, Date.now())
  return payload as TicketPayload
}
