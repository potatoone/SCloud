/**
 * office 服务配置 — 环境变量读取。
 *
 * 与主后端的约定：
 * - SCLOUD_OFFICE_SECRET：与主后端一致的 HMAC 共享密钥（票据验证 + 内部端点鉴权）。
 * - SCLOUD_OFFICE_BACKEND：主后端地址（如 http://localhost:8080）。可选：
 *   配置后启用「房间快照持久化」（房间销毁时把 Y.Doc 压缩快照写回主后端、
 *   重建时拉取回填），未配置则退化为纯内存中继（行为同旧版）。
 *   编辑席位数经票据（COLLAB_MAX_EDITORS）下发，无需在此配置。
 */

/** 缺失必填项时抛出（启动即失败，避免带病运行） */
function requireEnv(key: string): string {
  const v = process.env[key]
  if (!v) {
    console.error(`[office] missing required env: ${key}`)
    process.exit(1)
  }
  return v
}

/** 可选的正整数环境变量：缺失用默认值，非法值告警后用默认值（不因一个可选键拒绝启动） */
function intEnv(key: string, fallback: number): number {
  const raw = process.env[key]
  if (!raw) return fallback
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0) {
    console.warn(`[office] invalid ${key}=${raw}, fallback to ${fallback}`)
    return fallback
  }
  return Math.floor(n)
}

export const config = {
  port: Number(process.env.PORT ?? 8200),
  secret: requireEnv('SCLOUD_OFFICE_SECRET'),
  /** 主后端地址；空 = 禁用快照持久化（纯内存中继） */
  backend: (process.env.SCLOUD_OFFICE_BACKEND ?? '').replace(/\/+$/, ''),
  /**
   * 同时存在的房间数上限（超出直接拒绝新房间，已有房间不受影响）。
   * 房间 = 文件路径，路径由登录用户凭票据打开，正常使用远低于此值；
   * 上限用来兜住"畸形/恶意枚举路径"导致的房间对象（每房间含 Y.Doc 与定时器）无界增长。
   */
  maxRooms: intEnv('SCLOUD_OFFICE_MAX_ROOMS', 200),
  /**
   * 同一张票据（jti）在有效期内允许的使用次数。
   * 1 = 严格一次性；默认 5 是为了容忍客户端"断线重连可能先于续票返回"的竞态
   * （见 ticket.ts 的说明）。取值越大，泄漏票据的可用窗口越长。
   */
  ticketMaxUses: intEnv('SCLOUD_OFFICE_TICKET_MAX_USES', 5),
  /** 每来源 IP 每分钟允许的 WS 升级握手次数（超过返回 429） */
  maxUpgradesPerMin: intEnv('SCLOUD_OFFICE_MAX_UPGRADES_PER_MIN', 120),
  /**
   * 是否信任 `X-Forwarded-For`（置 1 启用，仅在 office 处于可信反向代理之后时使用）。
   * 默认关闭：直连部署下 XFF 可被客户端任意伪造，信任它等于让限流可被绕过。
   */
  trustProxy: (process.env.SCLOUD_OFFICE_TRUST_PROXY ?? '0') === '1',
  /**
   * 撤销标记轮询间隔（毫秒）。office 每 N ms 用在线 uid 查询主后端
   * /internal/office/revocations，命中即关闭连接并拒绝重连。
   * 未配置 SCLOUD_OFFICE_BACKEND 时不轮询（纯内存中继没有撤销能力）。
   */
  revokePollMs: intEnv('SCLOUD_OFFICE_REVOKE_POLL_MS', 5000),
} as const
