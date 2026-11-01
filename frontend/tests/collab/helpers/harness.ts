/**
 * 协作测试台基础设施：真实 HTTP 客户端 + 真实 y-websocket 客户端 + 样例容器。
 *
 * 设计原则：**不 mock 任何一端**。票据来自主后端、房间在 office 服务、
 * 客户端是生产用的 y-websocket + collab-codec，因此这些用例同时也是
 * "协议两端实现是否对齐"的回归 —— 手写假客户端只能测自己的假设。
 *
 * 账号与地址可用环境变量覆盖（见 docs/testing/collab.md）：
 * - SCLOUD_API_PREFIX / SCLOUD_OFFICE_HEALTH
 * - SCLOUD_TEST_USER_A / SCLOUD_TEST_PASS_A
 * - SCLOUD_TEST_USER_B / SCLOUD_TEST_PASS_B
 * - SCLOUD_TEST_USER_C / SCLOUD_TEST_PASS_C（只读场景用）
 */
import { createHash } from 'node:crypto'

import * as Y from 'yjs'
import { WebsocketProvider } from 'y-websocket'

import {
  createSptModelPublisher,
  createSxlModelPublisher,
  type ModelPublisher,
} from '@/components/office/collab-codec'
import { buildOfficeContainer, makeManifest, readOfficeContainer } from '@/lib/office/container'
import type { SxlDoc } from '@/lib/office/sheet-model'
import type { SptDoc } from '@/lib/office/slide-model'
import type { OfficeKind, OfficeManifest } from '@/lib/office/types'

/** 主后端 API 前缀（含 /api/v1）。基址变量是 SCLOUD_API_BASE，两者不可互换。 */
export const API_BASE = process.env.SCLOUD_API_PREFIX ?? 'http://localhost:8080/api/v1'
/** office 服务健康检查地址（用于前置条件断言与可读报错） */
export const OFFICE_HEALTH = process.env.SCLOUD_OFFICE_HEALTH ?? 'http://localhost:8200/health'

/**
 * 一次性测试账号（本地开发库；CI / 共享环境请用环境变量覆盖）。
 * 创建方式：`backend\scloud.exe create-admin --username collab_a --password CollabTest1A`
 */
export const USER_A = {
  username: process.env.SCLOUD_TEST_USER_A ?? 'collab_a',
  password: process.env.SCLOUD_TEST_PASS_A ?? 'CollabTest1A',
}
export const USER_B = {
  username: process.env.SCLOUD_TEST_USER_B ?? 'collab_b',
  password: process.env.SCLOUD_TEST_PASS_B ?? 'CollabTest2B',
}
/**
 * 第三个会话：**普通用户**（role=user）。
 *
 * 必须是非管理员：permission_service.go:125 对 admin 直接绕过全部 ACL，
 * 管理员之间互相协作拿不到 403 / viewer 场景。用 admin API 把该账号降级即可：
 * `PATCH /api/v1/admin/users/<id> {"role":"user"}`。
 */
export const USER_C = {
  username: process.env.SCLOUD_TEST_USER_C ?? 'collab_c',
  password: process.env.SCLOUD_TEST_PASS_C ?? 'CollabTest3C',
}

/** 权限位（与 filesApi.acl 一致）：读 / 写 / 删 / 分享 / 上传 / 下载 */
export const PERM = { read: 1, write: 2, readWrite: 3 } as const

/** 业务错误码（backend/internal/http/response/error.go） */
export const ERR = {
  unauthorized: 1001,
  tokenExpired: 1002,
  noPermission: 2001,
  notFound: 3001,
  alreadyExists: 3002,
  fileConflict: 3005,
  paramMissing: 4001,
  paramInvalid: 4002,
  fileTooLarge: 4003,
  officeNotConfigured: 5021,
  officeAuthFailed: 5022,
} as const

/** 统一响应解包：{ code, message, data }；code !== 0 抛带业务码的错 */
export class ApiError extends Error {
  constructor(
    readonly httpStatus: number,
    readonly code: number,
    message: string,
  ) {
    super(`[api ${httpStatus}/${code}] ${message}`)
    this.name = 'ApiError'
  }
}

interface Envelope<T> {
  code: number
  message: string
  data: T
}

/** 已登录会话 */
export interface Session {
  username: string
  userId: string
  token: string
}

async function request<T>(
  session: Session | null,
  method: string,
  path: string,
  opts: { body?: unknown; search?: Record<string, string>; raw?: boolean } = {},
): Promise<T> {
  const url = new URL(API_BASE + path)
  for (const [k, v] of Object.entries(opts.search ?? {})) url.searchParams.set(k, v)
  const headers: Record<string, string> = {}
  if (session) headers.Authorization = `Bearer ${session.token}`
  let body: BodyInit | undefined
  if (opts.body !== undefined) {
    headers['Content-Type'] = 'application/json'
    body = JSON.stringify(opts.body)
  }
  const resp = await fetch(url, { method, headers, body })
  if (opts.raw) {
    if (!resp.ok) throw new ApiError(resp.status, resp.status, await resp.text())
    return new Uint8Array(await resp.arrayBuffer()) as unknown as T
  }
  const env = (await resp.json()) as Envelope<T>
  if (!resp.ok || env.code !== 0) {
    throw new ApiError(resp.status, env.code ?? resp.status, env.message ?? resp.statusText)
  }
  return env.data
}

/** 登录取 access token */
export async function login(username: string, password: string): Promise<Session> {
  const data = await request<{
    accessToken: string
    user: { id: string | number; username: string }
  }>(null, 'POST', '/auth/login', { body: { username, password } })
  return { username: data.user.username, userId: String(data.user.id), token: data.accessToken }
}

/** 建目录（已存在时复用） */
export async function mkdir(session: Session, dir: string, name: string): Promise<string> {
  try {
    await request(session, 'POST', '/files/mkdir', { body: { path: dir, name } })
  } catch (err) {
    // 已存在时后端报参数/冲突类错误；本用例只关心目录最终可用
    if (!(err instanceof ApiError)) throw err
  }
  return `${dir}/${name}`
}

/** 检索可授权用户（后端要求关键字 ≥ 2 字符） */
export async function searchUser(
  session: Session,
  q: string,
): Promise<{ id: string; name: string }> {
  const data = await request<{ users: { id: string | number; name: string }[] }>(
    session,
    'GET',
    '/principals',
    { search: { type: 'user', q } },
  )
  const hit = (data.users ?? []).find((u) => u.name === q)
  if (!hit) throw new Error(`principal not found: ${q}`)
  return { id: String(hit.id), name: hit.name }
}

/** 授予用户权限（upsert） */
export async function grantUser(
  session: Session,
  path: string,
  userId: string,
  perm: number,
): Promise<void> {
  await request(session, 'PUT', '/files/acl/user', { body: { path, userId, perm } })
}

/** 撤销用户权限 */
export async function revokeUser(session: Session, path: string, userId: string): Promise<void> {
  await request(session, 'DELETE', '/files/acl/user', { search: { path, userId } })
}

/** 文件属性（updatedAt 是乐观锁基准） */
export async function properties(
  session: Session,
  path: string,
): Promise<{ updatedAt: string; size: number; sha256?: string; ext: string }> {
  return request(session, 'GET', '/files/properties', { search: { path } })
}

/** 下载原始字节（容器） */
export async function download(session: Session, path: string): Promise<Uint8Array> {
  return request<Uint8Array>(session, 'GET', '/files/download', {
    search: { path },
    raw: true,
  })
}

/** 协作票据 */
export interface CollabTicket {
  ticket: string
  wsUrl: string
  role: 'editor' | 'viewer'
  maxEditors: number
  expiresIn: number
}

/** 申请协作会话（票据） */
export async function collabSession(session: Session, path: string): Promise<CollabTicket> {
  return request<CollabTicket>(session, 'POST', '/files/collab-session', { body: { path } })
}

/** 覆盖保存二进制（乐观锁；冲突抛 code 3005） */
export async function putBinary(
  session: Session,
  path: string,
  bytes: Uint8Array,
  baseUpdatedAt?: string,
): Promise<{ updatedAt: string; size: number }> {
  const url = new URL(API_BASE + '/files/binary')
  url.searchParams.set('path', path)
  if (baseUpdatedAt) url.searchParams.set('baseUpdatedAt', baseUpdatedAt)
  const resp = await fetch(url, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${session.token}`,
      'Content-Type': 'application/octet-stream',
    },
    body: bytes as unknown as BodyInit,
  })
  const env = (await resp.json()) as Envelope<{ updatedAt: string; size: number }>
  if (!resp.ok || env.code !== 0) {
    throw new ApiError(resp.status, env.code ?? resp.status, env.message ?? resp.statusText)
  }
  return env.data
}

/** 读取全部系统设置（扁平 KV） */
export async function getSettings(session: Session): Promise<Record<string, string>> {
  const data = await request<{ settings: { key: string; value: unknown }[] }>(
    session,
    'GET',
    '/admin/system/settings',
  )
  const flat: Record<string, string> = {}
  for (const item of data.settings ?? []) flat[item.key] = String(item.value ?? '')
  return flat
}

/** 批量更新系统设置（席位上限等动态项） */
export async function updateSettings(
  session: Session,
  patch: Record<string, string>,
): Promise<void> {
  await request(session, 'PATCH', '/admin/system/settings', { body: { settings: patch } })
}

/** 修改用户角色 / 状态（把测试账号降级为普通用户以启用 ACL 约束） */
export async function updateUser(
  session: Session,
  userId: string,
  patch: { role?: string; status?: number; quotaBytes?: number },
): Promise<void> {
  await request(session, 'PATCH', `/admin/users/${userId}`, { body: patch })
}

// ============================================================================
// 样例容器
// ============================================================================

/** 1×1 透明 PNG（spt 图片块用） */
export const PNG_1PX = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
])

/** 把内容打包为容器 zip 字节 */
async function pack(
  kind: OfficeKind,
  title: string,
  content: unknown,
  assets: Map<string, Blob> = new Map(),
): Promise<Uint8Array> {
  const blob = await buildOfficeContainer(makeManifest(kind, title, null), content as never, assets)
  return new Uint8Array(await blob.arrayBuffer())
}

/** 样例 swd：一个标题段 + 一个正文段（ProseMirror JSON） */
export async function buildSwd(title: string, text = '协作基线'): Promise<Uint8Array> {
  return pack('swd', title, {
    type: 'doc',
    content: [
      { type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: title }] },
      { type: 'paragraph', content: [{ type: 'text', text }] },
    ],
  })
}

/** 样例 sxl：一张表，B3 是公式（验证公式原文往返） */
export async function buildSxl(title: string): Promise<Uint8Array> {
  const doc: SxlDoc = {
    format: 'sxl',
    version: 1,
    sheets: [
      {
        name: 'Sheet1',
        rows: 20,
        cols: 10,
        cells: {
          '0:0': { v: '项目' },
          '0:1': { v: '数量' },
          '1:0': { v: '甲' },
          '1:1': { v: 3 },
          '2:0': { v: '乙' },
          '2:1': { f: 'SUM(B2:B3)' },
        },
        colWidths: { '0': 120 },
        freeze: { rows: 1, cols: 0 },
      },
    ],
    active: 0,
  }
  return pack('sxl', title, doc)
}

/** 样例 spt：两页；第 2 页含一个图片块（验证资产随 Y.Doc 同步） */
export async function buildSpt(title: string, withImage = true): Promise<Uint8Array> {
  const assetName = 'a1b2c3d4e5f60718293a4b5c6d7e8f90.png'
  const doc: SptDoc = {
    format: 'spt',
    version: 1,
    width: 960,
    height: 540,
    slides: [
      {
        bg: '#ffffff',
        blocks: [
          {
            type: 'text',
            x: 80,
            y: 80,
            w: 400,
            h: 80,
            lines: [{ spans: [{ text: title, bold: true, size: 28 }] }],
          },
        ],
      },
      {
        blocks: [
          { type: 'text', x: 80, y: 60, w: 400, h: 60, lines: [{ spans: [{ text: '第二页' }] }] },
          ...(withImage
            ? [{ type: 'image' as const, x: 520, y: 200, w: 64, h: 64, src: `assets/${assetName}` }]
            : []),
        ],
      },
    ],
  }
  const assets = new Map<string, Blob>()
  if (withImage) assets.set(assetName, new Blob([PNG_1PX], { type: 'image/png' }))
  return pack('spt', title, doc, assets)
}

/** sha256 hex（上传秒传校验用） */
export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/** 上传容器到指定目录（init → 单分片 → complete）；同名先删，支持重跑 */
export async function uploadFile(
  session: Session,
  dir: string,
  name: string,
  bytes: Uint8Array,
): Promise<string> {
  const sha256 = sha256Hex(bytes)
  const path = `${dir}/${name}`
  try {
    await request(session, 'POST', '/files/delete', { body: { paths: [path] } })
  } catch {
    /* 不存在即可 */
  }
  const init = await request<{ instant?: boolean; uploadId?: string; chunkSize?: number }>(
    session,
    'POST',
    '/upload/init',
    { body: { path: dir, name, size: bytes.byteLength, sha256, mtime: Math.floor(Date.now() / 1000) } },
  )
  if (init.instant) return path
  const uploadId = init.uploadId!
  const chunkSize = init.chunkSize ?? 4 * 1024 * 1024
  const form = new FormData()
  // 字段名必须是 'chunk'：后端 upload_handler 用 c.FormFile("chunk") 取分片
  form.append('chunk', new Blob([bytes as unknown as BlobPart], { type: 'application/octet-stream' }), name)
  form.append('uploadId', uploadId)
  form.append('index', '0')
  form.append('total', String(Math.max(1, Math.ceil(bytes.byteLength / chunkSize))))
  const chunkResp = await fetch(new URL(API_BASE + '/upload/chunk'), {
    method: 'POST',
    headers: { Authorization: `Bearer ${session.token}` },
    body: form,
  })
  const chunkEnv = (await chunkResp.json()) as Envelope<unknown>
  if (!chunkResp.ok || chunkEnv.code !== 0) {
    throw new ApiError(chunkResp.status, chunkEnv.code ?? chunkResp.status, chunkEnv.message ?? 'chunk failed')
  }
  await request(session, 'POST', '/upload/complete', { body: { uploadId, path: dir, name, sha256 } })
  return path
}

/** 解析下载回来的容器（断言保存结果用） */
export async function readContainer(bytes: Uint8Array): Promise<{
  manifest: OfficeManifest
  content: unknown
  assets: Map<string, Blob>
}> {
  const buf = bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  ) as ArrayBuffer
  return readOfficeContainer(buf)
}

// ============================================================================
// 协作客户端（真实 y-websocket，与生产前端同一库）
// ============================================================================

/** 一个协作客户端（Y.Doc + provider） */
export interface CollabClient {
  doc: Y.Doc
  provider: WebsocketProvider
  /** 服务端拒连 / 断开时的 WS close code（正常关闭 1000，未连接 0，连接错误 -1） */
  closed: Promise<number>
  /** awareness 中的其他在线者（已排除自己） */
  peerNames(): string[]
  close(): void
}

/** 用真实票据连上 office 服务（不自动等待首轮 sync，时序由调用方控制） */
export function connectCollab(ticket: CollabTicket, path: string, user: string): CollabClient {
  const doc = new Y.Doc()
  const serverUrl = ticket.wsUrl.replace(/^http/i, 'ws')
  const provider = new WebsocketProvider(serverUrl, encodeURIComponent(path), doc, {
    params: { ticket: ticket.ticket },
    // 必须禁用跨标签页 BroadcastChannel：它在 Node 里退化为**进程内**通道，
    // 同一进程内的两个客户端会绕过服务端直接互相同步 —— 那样测的就不是
    // "服务端中继 + 只读拒写"了（viewer 的写入会直接出现在 editor 的 doc 里）。
    // 跨标签页同步是浏览器端的优化，由 Playwright 多上下文用例覆盖。
    disableBc: true,
  })
  provider.awareness.setLocalStateField('user', { name: user, color: '#888' })
  let resolveClosed: (code: number) => void = () => {}
  const closed = new Promise<number>((resolve) => {
    resolveClosed = resolve
  })
  provider.on('connection-close', (e: CloseEvent | null) => resolveClosed(e?.code ?? 1000))
  provider.on('connection-error', () => resolveClosed(-1))
  return {
    doc,
    provider,
    closed,
    peerNames: () =>
      Array.from(provider.awareness.getStates().entries())
        .filter(([id]) => id !== provider.awareness.clientID)
        .map(([, s]) => (s as { user?: { name?: string } }).user?.name ?? '')
        .filter((n) => !!n),
    close(): void {
      provider.destroy()
      doc.destroy()
    },
  }
}

/** 等待首轮 sync 完成（超时返回 false） */
export function waitForSync(provider: WebsocketProvider, timeoutMs = 8000): Promise<boolean> {
  return new Promise((resolve) => {
    let done = false
    const finish = (ok: boolean): void => {
      if (done) return
      done = true
      resolve(ok)
    }
    const timer = setTimeout(() => finish(false), timeoutMs)
    const onSync = (isSynced: boolean): void => {
      if (!isSynced) return
      clearTimeout(timer)
      finish(true)
    }
    provider.on('sync', onSync)
    ;(provider as unknown as { on: (t: string, h: () => void) => void }).on('synced', () => {
      clearTimeout(timer)
      finish(true)
    })
  })
}

/**
 * 轮询等待条件成立（最终一致断言的统一入口）。
 * 失败时把 label 带上，避免只看到一个 timeout。
 */
export async function waitFor(
  predicate: () => boolean,
  label: string,
  timeoutMs = 8000,
  intervalMs = 50,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (predicate()) return
    if (Date.now() > deadline) throw new Error(`waitFor timeout: ${label}`)
    await sleep(intervalMs)
  }
}

/** 等待固定毫秒 */
export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

/** 等所有客户端都看到彼此（awareness 交换完成的标志） */
export async function waitForPeers(clients: CollabClient[], label = 'peers'): Promise<void> {
  await waitFor(
    () => clients.every((c) => c.peerNames().length >= clients.length - 1),
    label,
  )
}

/**
 * 断开并重建一个客户端（模拟"编辑中途掉线后重连"）。
 * 重连复用**同一张票据**——票据有效期 2h，测试期间不会过期；
 * 真实前端的续期逻辑（attachTicketRefresh）不在本用例范围。
 */
export function reconnect(client: CollabClient, ticket: CollabTicket, path: string, user: string): CollabClient {
  client.close()
  return connectCollab(ticket, path, user)
}

/**
 * 首客户端播种房间内容（生产里由 collab-model 完成，规则相同）：
 * 房间为空时把容器内容灌进 Y.Doc，后加入的客户端据此采纳房间态而不重复播种。
 *
 * 这里直接复用生产的编解码器，因此"测试台怎么播种"与"编辑器怎么播种"不会漂移。
 */
export async function ensureSeeded(
  client: CollabClient,
  session: Session,
  path: string,
  kind: 'sxl' | 'spt',
): Promise<void> {
  const bytes = await download(session, path)
  const parsed = await readContainer(bytes)
  const publisher = kind === 'sxl' ? createSxlModelPublisher() : createSptModelPublisher()
  // 资产先转成字节：Y.Doc 事务内不能 await（与生产 collab-model 一致）
  const assetEntries: [string, Uint8Array][] = []
  for (const [name, blob] of parsed.assets) {
    assetEntries.push([name, new Uint8Array(await blob.arrayBuffer())])
  }
  const baseUpdatedAt = (await properties(session, path)).updatedAt
  const assets = client.doc.getMap<Uint8Array>('assets')
  const meta = client.doc.getMap<string>('meta')
  client.doc.transact(() => {
    // 二次确认：并发首连时只有一个能抢到（生产用随机退避 + 二次确认）
    if (publisher.isEmpty(client.doc) && !meta.get('seeded')) {
      publisher.seed(client.doc, parsed.content as never)
      // 资产与 meta 一并写入：与生产播种路径完全同构，否则"图片块在 A 能显示、
      // 在 B 拿不到二进制"这类问题在测试里会被误判成编解码缺陷
      for (const [name, bytes2] of assetEntries) assets.set(name, bytes2)
      meta.set('seeded', '1')
      meta.set('seededFrom', baseUpdatedAt)
    }
  })
}

/**
 * 读取房间当前模型，并返回**已建立基线**的发布器。
 *
 * 必须 prime：发布器靠"影子快照"算差分，没有基线时会退化成整表重建
 * （seed 会先 delete 整个数组再 push），两端各自重建就会互相覆盖。
 * 生产里对应的动作是 collab.prime()（收到远端模型时重建基线）。
 */
export function roomModel<T>(
  client: CollabClient,
  kind: 'sxl' | 'spt',
): { model: T; publish: () => void; reread: () => T } {
  const publisher = (kind === 'sxl' ? createSxlModelPublisher() : createSptModelPublisher()) as ModelPublisher<T>
  const model = publisher.read(client.doc)
  publisher.prime(model)
  return {
    model,
    /** 发布当前 model（调用方需已 transact） */
    publish: () => publisher.publish(client.doc, model),
    /** 重新读取远端最新模型（并刷新基线） */
    reread: () => {
      const next = publisher.read(client.doc)
      publisher.prime(next)
      return next
    },
  }
}


