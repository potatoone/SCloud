/**
 * 协作会话撤销轮询（B3 即时收权）。
 *
 * 主后端在 ACL 降权/撤权、账号禁用/改密/踢下线时写撤销标记；本服务每
 * config.revokePollMs 用当前在线 uid 查询一次，命中即：
 *   - 关闭该用户已建连的会话（close code 4403）
 *   - 记入本地拒绝集合，直到标记 TTL 结束，阻止其重连
 *     （office 不回调主后端鉴权，本地集合是唯一的重连拦截面）
 *
 * 未配置 SCLOUD_OFFICE_BACKEND 时整体禁用（纯内存中继没有后端可查），
 * 此时只剩票据 15min TTL 兜底。
 */
import { config } from './config'
import { closeUserEverywhere, onlineUserIDs } from './room'

/** 自定义关闭码：协作权限已被撤销（4000-4999 为应用保留段） */
export const CLOSE_REVOKED = 4403

/** uid → { 撤销时刻, 本地拒绝截止 }（ms） */
interface Revocation {
  at: number
  until: number
}
const revocations = new Map<string, Revocation>()

/**
 * 该用户的「这张票据」是否已被撤销。
 *
 * 只拒绝撤销时刻**之前**签发的票（iat < at）：用户被重新授权后重新走
 * /collab-session 签出的新票（iat >= at）不应被旧标记误拒 —— 否则一次误降权
 * 会让该用户在整个 15min 标记窗口内都无法再协作。
 */
export function isUserRevoked(uid: string, iatSec?: number): boolean {
  const r = revocations.get(uid)
  if (!r) return false
  if (Date.now() >= r.until) {
    revocations.delete(uid)
    return false
  }
  // 票据未带签发时刻（旧票）：按最保守处理，撤销窗口内一律拒绝。
  if (!iatSec || iatSec <= 0) return true
  return iatSec * 1000 < r.at
}

/** 记录撤销并关闭其连接；at/ttl 由主后端返回 */
function applyRevocation(uid: string, atMs: number, ttlMs: number): void {
  const until = atMs + ttlMs
  const prev = revocations.get(uid)
  if (!prev || until > prev.until) revocations.set(uid, { at: atMs, until })
  const closed = closeUserEverywhere(uid, CLOSE_REVOKED, 'permission revoked')
  if (closed > 0) {
    console.log(`[office] revoked user ${uid}: closed ${closed} connection(s)`)
  }
}

let lastPurgeAt = 0
function purgeExpired(now: number): void {
  if (now - lastPurgeAt < 60_000) return
  lastPurgeAt = now
  for (const [uid, r] of revocations) {
    if (now >= r.until) revocations.delete(uid)
  }
}

async function pollOnce(): Promise<void> {
  if (!config.backend) return
  // 不按本地拒绝集合过滤：撤销窗口内的 uid 仍需上报，
  // 否则主后端无法把「同一用户的新撤销」补进来。
  const uids = onlineUserIDs()
  if (uids.length === 0) return
  const url = `${config.backend}/api/v1/internal/office/revocations?uids=${encodeURIComponent(uids.join(','))}`
  const res = await fetch(url, { headers: { 'X-Office-Secret': config.secret } })
  if (!res.ok) {
    console.warn(`[office] revocations query failed: HTTP ${res.status}`)
    return
  }
  const body = (await res.json()) as {
    data?: { revoked?: { userId: string; at: number }[]; ttlMs?: number }
  }
  const ttlMs = body.data?.ttlMs ?? 900_000
  for (const item of body.data?.revoked ?? []) {
    if (item.userId) applyRevocation(item.userId, item.at, ttlMs)
  }
}

/** 启动轮询；返回停止函数（测试/收尾用） */
export function startRevocationPoller(): () => void {
  if (!config.backend) {
    console.warn('[office] SCLOUD_OFFICE_BACKEND 未配置，协作会话撤销轮询已禁用')
    return () => {}
  }
  const timer = setInterval(() => {
    purgeExpired(Date.now())
    pollOnce().catch((err) => {
      console.warn('[office] revocations poll error:', err instanceof Error ? err.message : err)
    })
  }, config.revokePollMs)
  timer.unref?.()
  return () => clearInterval(timer)
}
