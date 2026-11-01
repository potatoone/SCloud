/**
 * 会话锁（锁屏）状态 —— 单一来源。
 *
 * 背景（R5 实测缺陷）：此前"锁定屏幕"只是 `router.navigate('/lockscreen')`，
 * 既没有清理内存里的 accessToken，也没有任何跨刷新 / 跨标签页的状态位。
 * 后果是：锁定后直接在地址栏访问 /files（或刷新、后退）就能完整加载文件
 * 列表与数据 —— 锁屏与 PIN 形同虚设。
 *
 * 现在把"是否已锁"做成显式状态：
 *   - 内存 + sessionStorage：刷新、前进/后退、手输 URL 都不丢失；
 *   - 用 sessionStorage 而不是 localStorage：只约束当前标签页，关闭标签即解除，
 *     不会把另一台设备/另一个浏览器的会话也锁死；
 *   - BroadcastChannel：其它标签页同步上锁 / 解锁；
 *   - 上锁即清空内存令牌与用户态：锁定期间不存在"可直接调用的凭据"。
 */
import { router } from '@/core/router'
import { authChannel } from '@/core/auth-channel'
import { auth } from '@/stores/auth-store'
import { setAccessToken } from '@/lib/api/client'
import { ROUTES } from '@/lib/constants'
import type { User } from '@/types/user'

const LOCK_FLAG = 'scloud:locked'
const LOCK_SNAPSHOT = 'scloud:locked-user'

/**
 * 锁屏期间保留的最小用户快照（仅用于锁屏页显示昵称/头像/空间用量）。
 * 刻意不含任何凭据字段。
 *
 * usedBytes / quotaBytes 是**用量数值**，不是凭据，且锁定期间不刷新 ——
 * 锁屏的「我的空间」卡据此显示，并在 tooltip 注明是锁定时的数值。
 */
interface LockSnapshot {
  id: string
  username: string
  nickname?: string
  avatar?: string
  role: string
  usedBytes?: number
  quotaBytes?: number
}

function readSnapshot(): LockSnapshot | null {
  try {
    const raw = sessionStorage.getItem(LOCK_SNAPSHOT)
    return raw ? (JSON.parse(raw) as LockSnapshot) : null
  } catch {
    return null
  }
}

/** 当前标签页是否处于锁定态。 */
export function isLocked(): boolean {
  try {
    return sessionStorage.getItem(LOCK_FLAG) === '1'
  } catch {
    return false
  }
}

/** 取出锁屏页用于展示的用户快照（可能为空）。 */
export function lockedUser(): User | null {
  const snap = readSnapshot()
  if (!snap) return null
  return snap as unknown as User
}

/**
 * 锁定当前会话并跳转到锁屏页。
 *
 * @param redirectPath 解锁后回跳的路径；缺省取当前地址。
 * @param broadcast 是否广播到其它标签页（收到广播的标签页会自行上锁）。
 */
export function lockScreen(redirectPath?: string, broadcast = true): void {
  const user = auth.user
  if (user) {
    const snap: LockSnapshot = {
      id: String((user as { id?: string | number }).id ?? ''),
      username: user.username,
      nickname: (user as { nickname?: string }).nickname,
      avatar: (user as { avatar?: string }).avatar,
      role: user.role,
      usedBytes: user.usedBytes,
      quotaBytes: user.quotaBytes,
    }
    try {
      sessionStorage.setItem(LOCK_SNAPSHOT, JSON.stringify(snap))
    } catch { /* 存储不可用时仅影响锁屏页展示 */ }
  }

  try {
    sessionStorage.setItem(LOCK_FLAG, '1')
  } catch {
    /* 极端情况下存储不可用时，仍按内存态继续（锁屏页会直接要求登录） */
  }

  // 关键：清掉内存令牌与用户态，锁定期间不得留有可用凭据。
  setAccessToken(null)
  auth.clear()

  if (broadcast) authChannel.post({ type: 'lock', redirect: redirectPath })

  const target = redirectPath ?? window.location.pathname + window.location.search
  router.navigate(`${ROUTES.lockscreen}?redirect=${encodeURIComponent(target)}`)
}

/** 解除锁定（解锁成功后调用），并同步其它标签页。 */
export function unlockScreen(broadcast = true): void {
  try {
    sessionStorage.removeItem(LOCK_FLAG)
    sessionStorage.removeItem(LOCK_SNAPSHOT)
  } catch { /* 忽略 */ }
  if (broadcast) authChannel.post({ type: 'unlock' })
}
