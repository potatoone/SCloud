/**
 * 锁屏「我的空间」卡片的指标：账号存储用量。
 *
 * 数据来源只有一处 —— 当前登录用户的 `usedBytes / quotaBytes`（`GET /auth/me` 下发，
 * 普通用户与管理员都有）。锁屏在**锁定态**刻意不调 me()（避免用 refresh cookie 恢复
 * 会话），此时改用 `core/session-lock` 在上锁瞬间保存的快照值，并在 tooltip 注明
 * 是锁定时的数据。
 *
 * 取不到配额（未登录 / 快照缺失 / 配额为 0）时全部显示 "–"，不做任何编造。
 */

export type AccountStatKey = 'used' | 'free' | 'quota' | 'usage'

export interface AccountStat {
  key: AccountStatKey
  /** 0~100 的环形进度；-1 表示该项没有百分比语义（只显示文字） */
  percent: number
  /** 环下方的数值文本 */
  text: string
  /** 悬停提示 */
  detail: string
}

function fmtBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) return '–'
  if (n === 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB']
  let i = 0
  let v = n
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i++
  }
  return `${v >= 10 ? v.toFixed(0) : v.toFixed(1)} ${units[i]}`
}

const UNKNOWN_DETAIL = '未获取到账号配额'

/**
 * 由用户信息算出四项空间指标。
 * @param used   已用字节（未知传 undefined/0）
 * @param quota  配额字节；<=0 视为"不限/未知" → 四项全部占位
 * @param stale  数据是否来自锁定前的快照（tooltip 会注明）
 */
export function getAccountStats(used = 0, quota = 0, stale = false): AccountStat[] {
  if (quota <= 0) {
    const empty: AccountStat[] = (['used', 'free', 'quota', 'usage'] as const).map((key) => ({
      key,
      percent: -1,
      text: '–',
      detail: UNKNOWN_DETAIL,
    }))
    return empty
  }
  const usedBytes = Math.max(0, Math.min(used, quota))
  const freeBytes = Math.max(0, quota - usedBytes)
  const pct = Math.min(100, (usedBytes / quota) * 100)
  const suffix = stale ? '（锁定时的数值）' : ''
  return [
    {
      key: 'used',
      percent: pct,
      text: fmtBytes(usedBytes),
      detail: `已用 ${fmtBytes(usedBytes)} / 配额 ${fmtBytes(quota)}${suffix}`,
    },
    {
      key: 'free',
      percent: 100 - pct,
      text: fmtBytes(freeBytes),
      detail: `还可上传 ${fmtBytes(freeBytes)}${suffix}`,
    },
    { key: 'quota', percent: -1, text: fmtBytes(quota), detail: `账号配额 ${fmtBytes(quota)}${suffix}` },
    { key: 'usage', percent: -1, text: `${pct.toFixed(0)}%`, detail: `空间使用率 ${pct.toFixed(1)}%${suffix}` },
  ]
}

/** 图标 + 标签的 i18n key（渲染层经 t() 翻译） */
export const ACCOUNT_STAT_META: Record<AccountStatKey, { icon: string; labelKey: string }> = {
  used: { icon: 'ri-database-2-line', labelKey: 'account.used' },
  free: { icon: 'ri-hard-drive-2-line', labelKey: 'account.free' },
  quota: { icon: 'ri-database-line', labelKey: 'account.quota' },
  usage: { icon: 'ri-pie-chart-line', labelKey: 'account.usage' },
}
