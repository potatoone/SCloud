/**
 * swd 协作会话接入 — 票据签发 + y-websocket 直连 office 服务。
 *
 * 流程（核心实现全在客户端；office 服务是纯 Y.Doc 中继，不解析文档格式）：
 * 1. POST /files/collab-session 取票据（主后端校验登录 + 权限）
 * 2. 下载 .swd 容器并解析（manifest / 资产 / 乐观锁基准 / 播种用正文），
 *    **此时不填 Y.Doc**
 * 3. WebsocketProvider 连 office /collab/<path>?ticket=…，等待首轮 sync
 *    （超时或拒连 → 返回失败原因，调用方回退单机编辑）
 * 4. sync 完成后：仅当服务端房间为空才把容器正文播种进去；
 *    服务端已有状态则直接采用（否则两份会被 CRDT 当成并列内容 → 正文翻倍）
 *
 * 下载失败绝不以空文档连接（会让服务端拿到错误的初始态），直接回退单机。
 * 持久化也在客户端：handle 暴露 manifest / baseUpdatedAt，编辑器把 Y.Doc
 * 打包回 swd 直接回写主后端（服务端崩溃只丢去抖保存窗口内的增量）。
 *
 * Y.Doc 结构（编辑器两侧一致）：
 * - XmlFragment 'content'：正文（y-prosemirror，swd schema 单一真相源）
 * - Y.Map 'assets'：图片资产（资产名 → Uint8Array），随编辑同步、随保存打包
 * - Y.Map 'meta'：房间元信息（seeded / seededFrom，见下方播种与陈旧检测）
 */
import * as Y from 'yjs'
import { WebsocketProvider } from 'y-websocket'
import { prosemirrorJSONToYXmlFragment, yDocToProsemirrorJSON } from 'y-prosemirror'

import { filesApi } from '@/lib/api/files'
import { auth } from '@/stores/auth-store'
import { t } from '@/stores/i18n-store'
import { toast } from '@/components/ui'
import { basename } from '@/lib/path'
import { readOfficeContainer } from '@/lib/office/container'
import { swdSchema, type PMJSON } from '@/lib/office/schema'
import { OFFICE_CONVERTER_VERSION, type OfficeManifest } from '@/lib/office/types'
import { requestSeedGrant, waitFor } from './seed-lease'

/** 首轮 sync 等待时长（office 服务不可达时尽快回退单机） */
const SYNC_TIMEOUT_MS = 4000
/** 票据提前刷新量：到期前多久换新票（秒） */
const TICKET_REFRESH_LEAD_S = 60
/** 票据刷新失败后的重试间隔 */
const TICKET_REFRESH_RETRY_MS = 30_000

/** 协作建立失败原因。
 *  revoked = 服务端已撤销该用户的协作权限（close code 4403），需提示另存。
 */
export type CollabFailureReason = 'full' | 'unavailable' | 'revoked'

export type CollabResult =
  | { ok: true; handle: CollabHandle }
  | { ok: false; reason: CollabFailureReason }

export interface CollabHandle {
  ydoc: Y.Doc
  provider: WebsocketProvider
  /** 正文 fragment（y-prosemirror 键 'content'） */
  fragment: Y.XmlFragment
  /** 图片资产表（资产名 → 内容） */
  assets: Y.Map<Uint8Array>
  /**
   * 房间元信息。除 seeded / seededFrom 外还存 'page'：
   * y-prosemirror 不映射文档根节点 attrs，页面设置（纸张/方向/页边距）若走
   * doc.attrs 会在一次协作保存后被清成 null —— 所以协作下改存 meta。
   */
  meta: Y.Map<string>
  /** 容器 manifest（客户端打包 swd 保存用，来自下载的容器） */
  manifest: OfficeManifest
  /** 乐观锁基准（保存冲突后由编辑器刷新） */
  baseUpdatedAt: string | undefined
  /** 会话角色：editor 可编辑；viewer 只读（服务端按票据强制） */
  role: 'editor' | 'viewer'
  /**
   * 加入时检测到房间内容落后于容器：文件在本次协作之外被改动过
   * （本机保存会同步刷新 meta.seededFrom，故不等即代表外部写入）。
   */
  staleExternalChange: boolean
  /**
   * 订阅连接状态（true = 已连接、同步可用）。
   * 会话建立后掉线必须让上层知情：掉线期间的改动暂不落盘，静默失败
   * 会让用户以为已保存。
   */
  onStatusChange(cb: (connected: boolean) => void): void
  /** 保存成功后刷新"房间内容对应容器版本"标记（陈旧检测用） */
  markSeedSaved(updatedAt: string): void
  destroy(): void
}

/**
 * 容器正文根节点的页面设置（`doc.attrs.page`；缺失 → null）。
 *
 * 协作模式下它不能留在正文里：y-prosemirror 建根节点用 `create(null, …)`、
 * `yDocToProsemirrorJSON` 也只返回 {type,content}，attrs 无同步通道。
 * 因此在播种时把它搬到 `meta.page`，由编辑器读写。
 */
function pageOfContent(content: unknown): unknown {
  const attrs = (content as { attrs?: Record<string, unknown> } | null)?.attrs
  return attrs?.page ?? null
}

/** 由用户名生成稳定的协作光标颜色（HSL，饱和度/亮度适中） */
export function collabUserColor(name: string): string {
  let hash = 0
  for (let i = 0; i < name.length; i++) hash = (hash * 31 + name.charCodeAt(i)) | 0
  const hue = Math.abs(hash) % 360
  return `hsl(${hue} 65% 45%)`
}

/**
 * 首轮 sync 结果。closeCode 非 0 时是服务端拒连的 WS code（4003 = 席位满）。
 */
export interface FirstSyncResult {
  ok: boolean
  closeCode: number
}

/**
 * 等待 y-websocket 首轮 sync。
 *
 * 三种结局：同步成功 / 连接错误 / 服务端拒连（席位满 4003、票据无效等）。
 * 超时兜底 SyncTimeoutMs —— office 服务不可达时尽快让上层回退单机，
 * 而不是让编辑器一直空着。
 */
export async function waitForFirstSync(provider: WebsocketProvider): Promise<FirstSyncResult> {
  let closeCode = 0
  return new Promise<FirstSyncResult>((resolve) => {
    let settled = false
    const done = (ok: boolean): void => {
      if (settled) return
      settled = true
      resolve({ ok, closeCode })
    }
    const timer = setTimeout(() => done(false), SYNC_TIMEOUT_MS)
    // y-websocket 版本间事件名 'sync' / 'synced' 不一致，两个都监听。
    // 'sync' 事件携带 boolean：sync(false) 表示**断开**，不能当成功
    const onSync = (): void => {
      clearTimeout(timer)
      done(true)
    }
    provider.on('sync', (isSynced: boolean) => {
      if (isSynced) onSync()
    })
    ;(provider as unknown as { on: (t: string, h: () => void) => void }).on('synced', onSync)
    provider.on('connection-error', () => {
      clearTimeout(timer)
      done(false)
    })
    // 服务端拒连（席位满 4003 / 票据无效）→ 快速失败并记录原因
    provider.on('connection-close', (event: CloseEvent | null) => {
      const code = event?.code ?? 1000
      closeCode = code
      if (code !== 1000) {
        clearTimeout(timer)
        done(false)
      }
    })
  })
}

/**
 * 票据续期。
 *
 * 票据 TTL 由主后端下发（默认 2h），而 y-websocket 的 params 在构造时固定、
 * 每次重连都用它拼 URL —— 不续期的话，长会话一旦断线重连就会因为
 * 'ticket expired' 被拒，并拿同一张过期票据无限重试，协作永久失效。
 * 这里在到期前主动换新票并写回 provider.params（y-websocket 支持安全更新）。
 */
export function attachTicketRefresh(
  provider: WebsocketProvider,
  path: string,
  expiresIn: number,
): () => void {  let stopped = false
  let timer: ReturnType<typeof setTimeout> | null = null

  const schedule = (ms: number): void => {
    if (stopped) return
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = null
      void refresh()
    }, ms)
  }

  const refresh = async (): Promise<void> => {
    if (stopped) return
    try {
      const s = await filesApi.collabSession(path)
      ;(provider as unknown as { params: Record<string, string> }).params = { ticket: s.ticket }
      const lead = Math.max(s.expiresIn - TICKET_REFRESH_LEAD_S, 30) * 1000
      schedule(lead)
    } catch {
      // 刷新失败时不能继续持有旧票:y-websocket 的 params 在重连时不会重建,
      // 带着过期票据重连会被 office 直接 socket.destroy()。清空 params 让
      // 下一次重连显式失败,由上层给出「协作不可用」提示,而不是无限静默重连。
      ;(provider as unknown as { params: Record<string, string> }).params = {}
      schedule(TICKET_REFRESH_RETRY_MS)
    }
  }

  const leadMs =
    Number.isFinite(expiresIn) && expiresIn > 2 * TICKET_REFRESH_LEAD_S
      ? (expiresIn - TICKET_REFRESH_LEAD_S) * 1000
      : 30 * 60 * 1000
  schedule(leadMs)

  // 断线时立刻补一次：重连可能先于定时刷新发生（尤其正好卡在过期点）
  provider.on('connection-close', () => {
    void refresh()
  })

  return () => {
    stopped = true
    if (timer) clearTimeout(timer)
  }
}

/**
 * 统计 PM JSON 里的文字总长度（用于判断"文件到底有没有内容"）。
 *
 * 只看 text 节点：图片 / 分页符 / 表格结构不算"内容"，一个只有空段落和空表格的
 * 文档仍应判定为空。
 */
function countText(json: unknown): number {
  let n = 0
  const walk = (node: unknown): void => {
    if (!node || typeof node !== 'object') return
    const n2 = node as { type?: string; text?: string; content?: unknown[] }
    if (n2.type === 'text' && typeof n2.text === 'string') n += n2.text.length
    for (const child of n2.content ?? []) walk(child)
  }
  walk(json)
  return n
}

/**
 * 统计协作房间正文里的**真实文字长度**（空段落 / 空表格等无文字结构记为 0）。
 *
 * 判定"房间是否实质为空"不能靠 `fragment.toString()`：一个空段落会被序列化成
 * `"<paragraph></paragraph>"`（长度 23，非空），于是"有空段落但无文字"会被误判成
 * "有内容" —— 这正是 swd 协作重开变空白的根因：毒房间（seeded=1 但只有一个空段落）
 * 借此绕过了所有播种 / 兜底，视图被灌成一个空段落、随后自动保存再把空写回文件。
 *
 * 这里复用 `countText` + `yDocToProsemirrorJSON` 把房间正文转成 PM JSON 再统计，
 * 与种子内容用同一套文字口径，避免 y-prosemirror 各转换函数 `textContent` 计算方式
 * 不一致带来的误判。
 */
function roomTextLength(ydoc: Y.Doc): number {
  return countText(yDocToProsemirrorJSON(ydoc, 'content'))
}

/**
 * 尝试建立协作会话。
 *
 * 返回结果对象而非模块级状态：多窗口并存时模块级变量会互相污染
 * （A 窗口的失败原因被 B 窗口读到）。
 */
export async function startCollab(path: string): Promise<CollabResult> {
  let session: Awaited<ReturnType<typeof filesApi.collabSession>>
  try {
    session = await filesApi.collabSession(path)
  } catch {
    return { ok: false, reason: 'unavailable' } // 503 未部署 / 403 无权限 → 单机
  }

  // ---- 下载容器（manifest / 资产 / 乐观锁基准 / 播种用的正文） ----
  // 注意：**播种必须在首轮 sync 之后**，绝不能在连接前填本地 Y.Doc ——
  // 服务端房间会缓存上一会话的状态（最后一人离开后延迟销毁），连接前播种
  // 会让"本地从容器新建的元素"与"服务端缓存的元素"被 CRDT 当成两份并存，
  // 结果是每次重开文档正文都翻倍，容器随之膨胀直至超限 → 保存失败。
  const ydoc = new Y.Doc()
  let container: { manifest: OfficeManifest; baseUpdatedAt: string | undefined }
  let seed: { content: unknown; assets: Map<string, Blob> } | null = null
  try {
    // 自研 MIME 走 /preview 会被判为"office 不支持预览"返回 JSON——
    // 原始字节一律走 /files/download（原样流，支持分片）
    const { blob } = await filesApi.download(path)
    const parsed = await readOfficeContainer(await blob.arrayBuffer())
    const manifest: OfficeManifest = {
      ...parsed.manifest,
      title: parsed.manifest.title || basename(path),
      converterVersion: OFFICE_CONVERTER_VERSION,
    }
    seed = { content: parsed.content, assets: parsed.assets }
    try {
      container = { manifest, baseUpdatedAt: (await filesApi.properties(path)).updatedAt }
    } catch (e) {
      // 无基准时后端会用 4006 拒绝每一次覆盖写（R8 P2-3），表现为"能编辑、
      // 反复报自动保存失败、永远存不进去"。原因出在会话建立阶段，若这里静默
      // 吞掉，界面上没有任何痕迹可供用户/排查定位 —— 必须显式告知。
      console.warn('[collab] 读取文件元信息失败，本次会话无乐观锁基准', e)
      // 无 DOM 的环境（node 下的协作集成测试）里 toast 会抛错，不能让"提示"反过来
      // 打断会话建立 —— 那里控制台已留下同样的告警。
      if (typeof document !== 'undefined') {
        toast({ message: t('office.collabNoBase'), type: 'error' })
      }
      container = { manifest, baseUpdatedAt: undefined }
    }
  } catch {
    ydoc.destroy()
    return { ok: false, reason: 'unavailable' }
  }

  // http(s) → ws(s)；房间名 = 编码后的文件路径（票据绑定该路径）
  const serverUrl = session.wsUrl.replace(/^http/i, 'ws')
  const provider = new WebsocketProvider(serverUrl, encodeURIComponent(path), ydoc, {
    params: { ticket: session.ticket },
  })

  // awareness：本地用户信息（协作光标标签与颜色）
  const user = auth.user
  const name = user?.nickname || user?.username || 'user'
  provider.awareness.setLocalStateField('user', { name, color: collabUserColor(name) })

  const first = await waitForFirstSync(provider)
  if (!first.ok) {
    provider.destroy()
    ydoc.destroy()
    const reason: CollabFailureReason =
      first.closeCode === 4003 ? 'full'
        : first.closeCode === 4403 ? 'revoked'
          : 'unavailable'
    return { ok: false, reason }
  }

  const stopTicketRefresh = attachTicketRefresh(provider, path, session.expiresIn)

  // 已建连后被服务端撤销：office 以 4403 关闭连接并在撤销窗口内拒绝重连。
  // 这里显式提示，避免用户把"权限被收回"误认为网络抖动。
  provider.on('connection-close', (event: CloseEvent | null) => {
    if (event?.code === 4403) {
      toast({ message: t('office.collabRevoked'), type: 'error' })
    }
  })

  // ---- 首轮 sync 完成后：服务端房间是空的（新房间 / 上次房间已销毁）
  // 才把容器正文播种进去；服务端已有状态则直接采用它的（同一会话内的
  // 权威态），不再叠加本地副本。
  const fragment = ydoc.getXmlFragment('content')
  const meta = ydoc.getMap<string>('meta')
  let staleExternalChange = false

  // 房间正文是否"实质空"：没有任何文字（空段落等无文字结构也算空）。
  // 见 roomTextLength 注释 —— 不能用 fragment.toString()，空段落会被序列化成非空串。
  const roomHasText = roomTextLength(ydoc) > 0

  if ((fragment.length === 0 || !roomHasText) && seed && countText(seed.content) > 0) {
    // 房间为空（无节点）或"只有无文字结构（如单个空段落）"且文件有内容 → 从容器播种 / 恢复。
    // 覆盖两类毒态：
    //   a. 真空房间（fragment.length === 0）
    //   b. 只有空段落的毒房间（fragment.length === 1，但无文字）—— 旧代码只靠
    //      `fragment.length === 0` 判定，会让这种毒房间绕过失播种、被 adopt 成空白，
    //      随后自动保存把空写回文件，内容永久丢失（"打开就是 0 段 0 字符"）。
    // 这里直接按文件重建房间（恢复协作，而非回退单机），用户既能看到内容、又能继续协作。
    // 资产先转好：Y.Doc 事务回调必须是同步的（里面不能 await）
    const assetEntries: [string, Uint8Array][] = []
    for (const [name, asset] of seed.assets) {
      assetEntries.push([name, new Uint8Array(await asset.arrayBuffer())])
    }
    // 并发播种防护(K23)：多个客户端同时打开同一文档时可能都看到空房间，若都播种，
    // CRDT 会把两份并列合并 → 正文翻倍。
    //
    // 首选路径是**服务端仲裁**：向 office 服务申请播种权，同一房间同一时刻只签
    // 一份（见 seed-lease.ts）。拿到权才播种；被拒说明已有播种者，改为等它的
    // 内容同步过来；服务端不认识这条消息（旧版 office）时返回 unsupported，
    // 退回下面的随机退避 —— 版本错配下不能退化成"谁都不播种"。
    //
    // 二次确认**只看房间是否仍无文字**，不再检查 meta.seeded：
    // 二次确认**只看房间是否仍无文字**，不再检查 meta.seeded：
    // 房间可能处于"标记了 seeded 但正文是空的"状态（上一次会话存进了空文档，
    // 或播种时容器内容本身就是空的）。带 meta.seeded 守卫的话播种会被永久跳过：
    // 编辑器永远拿到空正文 → 自动保存又把空写回文件 → 房间一直是毒状态，
    // 文件里的内容再也回不来（表现为"打开就是 0 段 0 字符"）。
    // 并发防护并不依赖这个标记：先播种的那端会让房间有文字，
    // 后到者靠 `roomTextLength(ydoc) === 0` 自然跳过。
    // viewer 不申请播种权：服务端一律拒发（它写不进房间），拿到"被拒"会白等，
    // 而它本地播种对房间毫无影响（服务端丢弃 viewer 的 update），因此走旧路径。
    let verdict = session.role === 'viewer'
      ? 'unsupported' as const
      : await requestSeedGrant(provider)
    if (verdict === 'denied') {
      // 已有播种者：等它的内容同步过来（通常几十毫秒）。仍为空说明它没播种成功
      // （崩溃 / 事务抛错），此时租约可能还没到期，再申请一次；仍被拒就交给
      // 下面的兜底（房间空 + 文件有内容 → 回退单机），绝不无租约播种。
      await waitFor(() => roomTextLength(ydoc) > 0, 3000)
      if (roomTextLength(ydoc) === 0) verdict = await requestSeedGrant(provider)
    } else if (verdict === 'unsupported') {
      // 旧版 office 服务：退回概率缓解（随机退避 + 二次确认）
      await new Promise((r) => setTimeout(r, 200 + Math.floor(Math.random() * 500)))
    }
    // 只有"拿到租约"或"服务端不支持仲裁（含 viewer 本地播种）"才写本地副本。
    // 'denied' 一律不写 —— 那是仲裁的全部意义。
    const maySeed = verdict === 'granted' || verdict === 'unsupported'
    try {
      if (maySeed && roomTextLength(ydoc) === 0) {
        ydoc.transact(() => {
          // 清掉可能存在的空段落等无文字结构，避免 [空段落, 正文] 并存
          if (fragment.length > 0) fragment.delete(0, fragment.length)
          prosemirrorJSONToYXmlFragment(swdSchema, seed!.content as unknown as PMJSON, fragment)
          const yassets = ydoc.getMap<Uint8Array>('assets')
          for (const [assetName, bytes] of assetEntries) yassets.set(assetName, bytes)
          meta.set('seeded', '1')
          meta.set('seededFrom', container.baseUpdatedAt ?? '')
          // 页面设置随播种入 meta（见 pageOfContent 注释）
          meta.set('page', JSON.stringify(pageOfContent(seed!.content)))
        })
      }
    } catch (err) {
      // 退避期间文档已被销毁（窗口关闭）等：不播种，交给上层回退
      console.warn('[collab] seed skipped:', err)
    }
  } else if (fragment.length > 0) {
    // 房间已有内容：若 meta 里还没有页面设置（旧会话 / 别端刚升级），
    // 用容器里的补上，避免"打开即按 A4 渲染、保存即写回默认版式"
    if (!meta.get('page') && seed) {
      meta.set('page', JSON.stringify(pageOfContent(seed.content)))
    }
    // 采用服务端已有状态：若容器比房间记录的"播种/最后保存版本"更新，
    // 说明文件在本次协作之外被改动过（本机保存会同步刷新该标记）→ 提示用户。
    // 用 Date.parse 而非字符串比较：RFC3339Nano 在"整秒（无小数）与带小数"
    // 的同秒边界上字典序不可靠（".5Z" < "Z" 但实际更晚）。
    const marker = meta.get('seededFrom')
    if (marker && container.baseUpdatedAt) {
      const markerMs = Date.parse(marker)
      const baseMs = Date.parse(container.baseUpdatedAt)
      if (!Number.isNaN(markerMs) && !Number.isNaN(baseMs) && baseMs > markerMs) {
        staleExternalChange = true
      }
    }

    // 文件比房间新 → **文件赢**：丢弃过期房间，按容器重建。
    //
    // 旧行为只置 staleExternalChange 让上层弹个提示，**却继续采用房间的过期态**；
    // 随后自动保存（去抖 4s）会把这份过期内容回写文件，于是：
    //   用户在 A 窗口改到 v2 → B 窗口（过期房间 v1）自动保存 → 文件被写回 v1
    // 用户看到的就是"保存成功了，但内容倒退/变空"。
    //
    // 为什么可以放心丢弃房间：seededFrom 由 markSeedSaved 在**每次协作保存成功后**
    // 刷新（= 房间的版本标记）。只有"文件被房间之外的写入者改过"才会出现
    // base > marker —— 即单机实例 / 另一个已销毁的房间。那种情况下文件内容才是
    // 最新的，房间只是过期缓存。
    if (staleExternalChange && seed) {
      const assetEntries: [string, Uint8Array][] = []
      for (const [name, asset] of seed.assets) {
        assetEntries.push([name, new Uint8Array(await asset.arrayBuffer())])
      }
      const yassets = ydoc.getMap<Uint8Array>('assets')
      ydoc.transact(() => {
        fragment.delete(0, fragment.length)
        // 资产表也对齐文件：过期房间可能残留已删资产、或缺文件里新插入的
        for (const key of [...yassets.keys()]) yassets.delete(key)
        for (const [name, bytes] of assetEntries) yassets.set(name, bytes)
        prosemirrorJSONToYXmlFragment(
          swdSchema,
          seed.content as unknown as PMJSON,
          fragment,
        )
        meta.set('seeded', '1')
        meta.set('seededFrom', container.baseUpdatedAt ?? '')
        meta.set('page', JSON.stringify(pageOfContent(seed.content)))
      })
      // 已按文件自动修复：不再当作"陈旧"上报（上层不再弹警告）
      staleExternalChange = false
    }
  }

  /*
  * 最终兜底：房间正文**实质为空**（没有任何文字）、但文件里有文字 → 放弃协作，回退单机。
  *
  * 与"下载失败绝不以空文档连接"是同一条原则：拿一个空房间当权威态，用户看到的就是
  * 空白编辑器，随后自动保存再把空写回文件，内容就此永久丢失。
  *
  * 判定"实质为空"必须用 roomTextLength（统计 Y 中的真实文字），不能用
  * fragment.toString()：一个空段落会被序列化成 "<paragraph></paragraph>"（长度 23，非空），
  * 会让"只有空段落的毒房间"被误判成有内容、绕过上面的播种恢复。
  *
  * 正常情况下上面的播种分支已经把"无文字房间 + 文件有内容"按文件重建了，本兜底只是
  * 二次保险（例如退避期间文档被销毁、播种没来得及发生等极端情况）。
  */
  if (seed && countText(seed.content) > 0 && roomTextLength(ydoc) === 0) {
    stopTicketRefresh()
    provider.destroy()
    ydoc.destroy()
    return { ok: false, reason: 'unavailable' }
  }

  return {
    ok: true,
    handle: {
      ydoc,
      provider,
      fragment: ydoc.getXmlFragment('content'),
      assets: ydoc.getMap<Uint8Array>('assets'),
      meta,
      manifest: container.manifest,
      baseUpdatedAt: container.baseUpdatedAt,
      role: session.role,
      staleExternalChange,
      onStatusChange(cb: (connected: boolean) => void): void {
        // y-websocket：'status' 事件 ({status:'connected'|'disconnected'})，
        // 另叠加 connection-close 兜底（异常断开时 status 可能不派发）
        provider.on('status', (e: { status?: string }) => cb(e?.status === 'connected'))
        provider.on('connection-close', () => cb(false))
        provider.on('connection-error', () => cb(false))
      },
      markSeedSaved(updatedAt: string): void {
        try {
          // 值未变化时不写：Y.Map.set 不做值相等去重，写一次就广播一次，
          // 而 ydoc update 又会触发编辑器的自动保存 → 无限保存循环
          if (meta.get('seededFrom') === updatedAt) return
          meta.set('seededFrom', updatedAt)
        } catch {
          /* 文档已销毁 */
        }
      },
      destroy() {
        stopTicketRefresh()
        provider.destroy()
        ydoc.destroy()
      },
    },
  }
}
