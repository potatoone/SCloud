/**
 * office 协作服务入口。
 *
 * - GET /health：存活探针
 * - WS /collab/<path>?ticket=…：协作房间（path 经 encodeURIComponent 编码）
 *
 * 安全模型：
 * - 票据由主后端签发（登录态 + 写权限），本服务本地 HMAC 验证 + 房间绑定
 * - 编辑席满 → 拒连（4003），前端回退单机模式
 * - 与主后端的 HTTP 交互仅用于快照持久化（GET/PUT /internal/office/snapshot）
 *   与权限撤销轮询（GET /internal/office/revocations）；文档内容仍由客户端保存回主后端
 */
import http from 'node:http'
import { WebSocketServer, type WebSocket } from 'ws'

import { config } from './config'
import { verifyTicket } from './ticket'
import { getOrCreateRoom, RoomLimitError, shutdownAllRooms } from './room'
import { CLOSE_REVOKED, isUserRevoked, startRevocationPoller } from './revoke'

const server = http.createServer((req, res) => {
  if (req.method === 'GET' && req.url?.startsWith('/health')) {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: true, service: 'scloud-office' }))
    return
  }
  res.writeHead(404)
  res.end()
})

/**
 * 单条 WS 消息上限。
 *
 * 取值必须 ≥ 容器上限（主后端 MaxBinarySize = 64MB）：协作下图片等资产以
 * Uint8Array 进 Y.Doc，插入一张图就是一条 ≈图片体积的 update；上限低于图片
 * 体积会让连接被 ws 以 1009 断开，表现为"插图后协作掉线"。
 * 相比 ws 默认的 100MB，这里收紧到 64MB（再大也存不进容器），仍能拦住
 * 单个客户端用超大消息打满内存的滥用。
 */
const MAX_PAYLOAD_BYTES = 64 * 1024 * 1024

const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD_BYTES })

/**
 * 升级握手限流（按来源 IP 的固定窗口计数）。
 *
 * 没有限流时，任何人都能以任意速率发起握手：每条连接都要先做一次 HMAC 校验
 * 并创建一个 ws 对象，握手洪泛可以直接打满 CPU/内存（票据校验通过与否无关）。
 * 窗口内超限返回 429 并断开，正常客户端每次打开文档只发生 1 次握手（外加若干
 * 次断线重连），远低于默认阈值。
 */
const RATE_WINDOW_MS = 60_000
const upgradeHits = new Map<string, { count: number; resetAt: number }>()

/** 取限流用的来源标识；trustProxy 关闭时忽略可伪造的 XFF（见 config.trustProxy） */
function clientIp(req: http.IncomingMessage): string {
  if (config.trustProxy) {
    const xff = req.headers['x-forwarded-for']
    const raw = Array.isArray(xff) ? xff[xff.length - 1] : xff
    // 取最右一跳：可信代理把真实客户端 IP 追加在末尾，左侧条目可被客户端伪造
    const last = raw?.split(',').pop()?.trim()
    if (last) return last
  }
  return req.socket.remoteAddress ?? 'unknown'
}

function allowUpgrade(ip: string, now: number): boolean {
  const entry = upgradeHits.get(ip)
  if (!entry || entry.resetAt <= now) {
    upgradeHits.set(ip, { count: 1, resetAt: now + RATE_WINDOW_MS })
    return true
  }
  entry.count += 1
  return entry.count <= config.maxUpgradesPerMin
}

// 定期清理限流表：来源 IP 数量没有上界（直连部署按真实 IP 计数），
// 不清会让 Map 随扫描流量无界增长。
const rateCleanup = setInterval(() => {
  const now = Date.now()
  for (const [ip, entry] of upgradeHits) {
    if (entry.resetAt <= now) upgradeHits.delete(ip)
  }
}, RATE_WINDOW_MS)
rateCleanup.unref()

server.on('upgrade', (req, socket, head) => {
  // 限流放在最前面：连 URL 解析与 HMAC 校验都不做，丢弃成本最低
  if (!allowUpgrade(clientIp(req), Date.now())) {
    socket.write('HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\nRetry-After: 60\r\n\r\n')
    socket.destroy()
    return
  }
  const url = new URL(req.url ?? '/', 'http://localhost')
  const match = /^\/collab\/(.+)$/.exec(url.pathname)
  if (!match) {
    socket.destroy()
    return
  }
  // decodeURIComponent 必须包在 try 内：URL 解析器不校验百分号转义，
  // `%ZZ` 这类畸形路径会抛 URIError——此前该异常从 upgrade 回调同步抛出，
  // 无人捕获，任意客户端一发即让整个协作服务进程崩溃（DoS）
  let room: string
  try {
    room = decodeURIComponent(match[1]!)
  } catch {
    socket.destroy()
    return
  }
  const ticket = url.searchParams.get('ticket') ?? ''
  try {
    // 验证签名 / 过期 / 房间绑定（不通过直接断开，不进入房间）。
    // 房间创建是同步的（快照回填在 Room 内部异步），bind 立即执行——
    // 保证 ws 的 message 监听在客户端首个 syncStep1 到达前就已注册。
    const payload = verifyTicket(ticket, room)
    wss.handleUpgrade(req, socket, head, (ws: WebSocket) => {
      try {
        // 撤销窗口内拒绝重连：票据本身可能仍未过期，必须由本地撤销集合拦截，
        // 否则客户端每次自动重连都会重新拿到一个可写会话。
        const uid = payload.uidStr ?? String(payload.uid)
        if (isUserRevoked(uid, payload.iat)) {
          ws.close(CLOSE_REVOKED, 'permission revoked')
          return
        }
        getOrCreateRoom(room, payload.maxEditors).bind(ws, payload, req)
      } catch (err) {
        // 房间数达上限：以 1013 关闭，客户端按"协作不可用"回退单机模式
        // （不能在此抛出 —— handleUpgrade 的回调里抛异常会直接击穿进程）
        if (err instanceof RoomLimitError) {
          console.warn(`[office] room limit reached, rejecting ${room}`)
          ws.close(1013, 'room limit reached')
          return
        }
        throw err
      }
    })
  } catch (err) {
    console.warn(`[office] ticket rejected for ${room}:`, err instanceof Error ? err.message : err)
    socket.destroy()
  }
})

server.listen(config.port, () => {
  console.log(`[office] listening on :${config.port}`)
  // 撤销标记轮询：未配置 SCLOUD_OFFICE_BACKEND 时内部自行降级并告警。
  startRevocationPoller()
})

// 无持久化责任（文档由客户端直接回写主后端），退出无需 flush
process.on('SIGINT', () => process.exit(0))
process.on('SIGTERM', () => process.exit(0))

/**
 * 进程级异常兜底。
 *
 * 此前没有任何 handler：未捕获异常直接由 Node 终止进程 —— 没有结构化日志（
 * 崩溃原因与房间无关的上下文丢失）、在途快照落盘被丢弃，客户端只能等心跳超时。
 * 现在：
 * - unhandledRejection 只记录（rejection 通常来自单个连接的往返失败，不影响其他房间）；
 * - uncaughtException 记录后优雅收尾：关闭全部房间（沿用 destroy 的 4004
 *   "room recycled"，客户端会立即重连重建房间而不是干等心跳超时），尽力等待
 *   快照落盘，然后以非零码退出交给进程管理器重启。
 *   继续运行是不可接受的 —— 异常后的进程状态无法信任。
 */
/** 崩溃收尾等待快照落盘的上限：超出即放弃等待 */
const SHUTDOWN_FLUSH_MS = 3_000

process.on('unhandledRejection', (reason) => {
  console.error('[office] unhandledRejection:', reason)
})

let shuttingDown = false

process.on('uncaughtException', (err) => {
  console.error('[office] uncaughtException, shutting down:', err)
  // 收尾期间再次抛出(异步回调)不应重复触发一次完整收尾
  if (shuttingDown) return
  shuttingDown = true

  // 必须给等待设上限:saveSnapshot 是一次到主后端的 HTTP 请求,而 fetch 没有默认
  // 超时 —— 后端不可达/半开连接下它会挂住,进程就永远不退出、也不被进程管理器
  // 重启,比"直接崩"更糟(房间全部失联且不自愈)。因此把 flush 与定时器竞速:
  // 3s 内能落盘最好,不能就放弃这份快照,优先让新进程起来。
  const flush = shutdownAllRooms().catch((flushErr) => {
    console.error('[office] shutdown flush failed:', flushErr)
  })
  const timeout = new Promise<void>((resolve) => {
    setTimeout(() => {
      console.warn(`[office] shutdown flush timeout after ${SHUTDOWN_FLUSH_MS}ms, exiting anyway`)
      resolve()
    }, SHUTDOWN_FLUSH_MS)
  })
  void Promise.race([flush, timeout]).finally(() => {
    process.exit(1)
  })
})
