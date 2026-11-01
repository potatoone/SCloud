/**
 * sxl / spt 协作会话接入 — 票据签发 + y-websocket 直连 office 服务 + 模型同步。
 *
 * 与 swd（collab.ts）的差异只在"正文怎么进 Y.Doc"：swd 由 y-prosemirror 按
 * 节点同步，sxl / spt 是自研 canvas 模型，走 collab-codec 的模型映射
 * （sxl 单元格粒度 / spt 按页粒度）。会话外壳（票据、容器下载、首轮 sync、
 * 播种仲裁、陈旧检测、票据续期、连接状态）两者完全一致，故这里的实现与
 * collab.ts 逐条对齐，改动时两处需同步。
 *
 * 流程：
 * 1. POST /files/collab-session 取票据（主后端校验登录 + 权限）
 * 2. 下载容器并解析（manifest / 资产 / 乐观锁基准 / 播种用模型），**不填 Y.Doc**
 * 3. WebsocketProvider 连 office /collab/<path>?ticket=…，等待首轮 sync
 *    （超时或拒连 → 返回失败原因，调用方回退单机编辑）
 * 4. sync 完成后：仅当服务端房间为空才把容器模型播种进去；已有状态则采用它
 *    （否则两份会被 CRDT 当成并列内容 → 内容翻倍）
 *
 * 下载失败绝不以空文档连接（会让服务端拿到错误的初始态），直接回退单机。
 * 持久化也在客户端：handle 暴露 manifest / baseUpdatedAt，编辑器把当前模型
 * 打包回容器直接回写主后端（office 服务无保存责任）。
 *
 * Y.Doc 结构：
 * - 'sxlSheets' / 'sptSlides' + 'sptCanvas'：模型（见 collab-codec）
 * - 'assets'：图片资产（资产名 → Uint8Array）
 * - 'meta'：房间元信息（seeded / seededFrom，播种与陈旧检测用）
 */
import * as Y from 'yjs'
import { WebsocketProvider } from 'y-websocket'

import { filesApi } from '@/lib/api/files'
import { auth } from '@/stores/auth-store'
import { basename } from '@/lib/path'
import { readOfficeContainer } from '@/lib/office/container'
import { OFFICE_CONVERTER_VERSION, type OfficeManifest } from '@/lib/office/types'
import {
  attachTicketRefresh,
  collabUserColor,
  waitForFirstSync,
  type CollabFailureReason,
} from './collab'
import type { ModelPublisher } from './collab-codec'
import { requestSeedGrant, waitFor } from './seed-lease'

/**
 * 本地事务 origin。
 *
 * 远端 update 也要触发"重渲染"，但**本端自己写出去的改动不能**（否则每次
 * 键入都会把模型读回来覆盖正在编辑的本地状态）。用事务 origin 区分二者，
 * 比逐字段过滤（swd 旧实现要特判 meta.seededFrom）更稳。
 */
const LOCAL_ORIGIN = 'scloud-collab-local'
/** 远端 update 合并窗口：一次广播风暴只触发一次重渲染 */
const REMOTE_MERGE_MS = 60
/** 播种前随机退避区间（并发打开同一文件时错峰，见 collab.ts 同注） */
const SEED_JITTER_MIN_MS = 200
const SEED_JITTER_MAX_MS = 700

export interface ModelCollabHandle<T> {
  ydoc: Y.Doc
  provider: WebsocketProvider
  /** 模型发布器（一般经 publish / readModel 包装，不直接用） */
  publisher: ModelPublisher<T>
  /** 图片资产表（资产名 → 内容） */
  assets: Y.Map<Uint8Array>
  /** 房间元信息（seeded / seededFrom） */
  meta: Y.Map<string>
  /** 容器 manifest（客户端打包保存用，来自下载的容器） */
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
  /** 读出房间内当前权威模型 */
  readModel(): T
  /**
   * 增量发布本地模型（差分写 Y.Doc）+ 同步被引用的资产。
   * `resolveAsset` 缺省表示该格式不含图片（sxl）；给了才会同步 assets。
   */
  publish(model: T, resolveAsset?: (name: string) => Blob | null): void
  /** 建立 / 重建发布基线（应用远端模型后调用，避免把远端内容当本地改动再写回） */
  prime(model: T): void
  /**
   * 订阅远端模型变更（同一批 update 已合并；回调收到的是房间内最新模型）。
   * 本端自己发布的内容不会回调。
   */
  onRemoteChange(cb: (model: T) => void): void
  /** 订阅连接状态（true = 已连接、同步可用） */
  onStatusChange(cb: (connected: boolean) => void): void
  /** 保存成功后刷新"房间内容对应容器版本"标记（陈旧检测用） */
  markSeedSaved(updatedAt: string): void
  destroy(): void
}

export type ModelCollabResult<T> =
  | { ok: true; handle: ModelCollabHandle<T> }
  | { ok: false; reason: CollabFailureReason }

/**
 * 尝试建立 sxl / spt 协作会话。失败一律回退单机（返回 ok:false）。
 *
 * 返回结果对象而非模块级状态：多窗口并存时模块级变量会互相污染
 * （A 窗口的失败原因被 B 窗口读到）。
 */
export async function startModelCollab<T>(
  path: string,
  publisher: ModelPublisher<T>,
): Promise<ModelCollabResult<T>> {
  let session: Awaited<ReturnType<typeof filesApi.collabSession>>
  try {
    session = await filesApi.collabSession(path)
  } catch {
    return { ok: false, reason: 'unavailable' } // 503 未部署 / 403 无权限 → 单机
  }

  // ---- 下载容器（manifest / 资产 / 乐观锁基准 / 播种用的模型） ----
  // 注意：**播种必须在首轮 sync 之后**，绝不能在连接前写本地 Y.Doc ——
  // 服务端房间会缓存上一会话的状态（最后一人离开后延迟销毁），连接前播种
  // 会让"本地从容器新建的元素"与"服务端缓存的元素"被 CRDT 当成两份并存。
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
    } catch {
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

  // awareness：本地用户信息（在线人数 chip 与协作者头像）
  const user = auth.user
  const name = user?.nickname || user?.username || 'user'
  provider.awareness.setLocalStateField('user', { name, color: collabUserColor(name) })

  const first = await waitForFirstSync(provider)
  if (!first.ok) {
    provider.destroy()
    ydoc.destroy()
    return { ok: false, reason: first.closeCode === 4003 ? 'full' : 'unavailable' }
  }

  const stopTicketRefresh = attachTicketRefresh(provider, path, session.expiresIn)

  const assets = ydoc.getMap<Uint8Array>('assets')
  const meta = ydoc.getMap<string>('meta')
  const readOnly = session.role === 'viewer'

  // ---- 首轮 sync 完成后：房间为空才播种；已有状态则采用它 ----
  let staleExternalChange = false

  if (publisher.isEmpty(ydoc) && seed) {
    // 资产先转好：Y.Doc 事务回调必须是同步的（里面不能 await）
    const assetEntries: [string, Uint8Array][] = []
    for (const [name, asset] of seed.assets) {
      assetEntries.push([name, new Uint8Array(await asset.arrayBuffer())])
    }
    // 并发播种防护(K23)：多个客户端同时打开同一文件时可能都看到空房间，若都播种，
    // CRDT 会把两份并列合并 → 内容翻倍。
    //
    // 首选路径是**服务端仲裁**（与 collab.ts 同口径，见 seed-lease.ts）：申请播种权，
    // 拿到才播种；被拒就等播种者的内容同步过来；服务端不认识这条消息时退回随机退避。
    //
    // 二次确认只看 publisher.isEmpty()，不再检查 meta.seeded —— 与 collab.ts 同口径。
    // 房间可能"标记了 seeded 但模型是空的"，带该守卫会让播种被永久跳过，
    // 文件里的内容永远回不来。并发防护靠 isEmpty() 二次确认即可（先播种的那端
    // 会让房间变非空，后到者自然跳过）。
    // viewer 走旧路径：服务端一律拒发播种权（它写不进房间），而它本地播种
    // 对房间毫无影响（服务端丢弃 viewer 的 update）。
    let verdict = session.role === 'viewer'
      ? 'unsupported' as const
      : await requestSeedGrant(provider)
    if (verdict === 'denied') {
      await waitFor(() => !publisher.isEmpty(ydoc), 3000)
      if (publisher.isEmpty(ydoc)) verdict = await requestSeedGrant(provider)
    } else if (verdict === 'unsupported') {
      const jitter =
        SEED_JITTER_MIN_MS +
        Math.floor(Math.random() * (SEED_JITTER_MAX_MS - SEED_JITTER_MIN_MS))
      await new Promise((r) => setTimeout(r, jitter))
    }
    const maySeed = verdict === 'granted' || verdict === 'unsupported'
    try {
      if (maySeed && publisher.isEmpty(ydoc)) {
        ydoc.transact(() => {
          publisher.seed(ydoc, seed!.content as T)
          for (const [name, bytes] of assetEntries) assets.set(name, bytes)
          meta.set('seeded', '1')
          meta.set('seededFrom', container.baseUpdatedAt ?? '')
        }, LOCAL_ORIGIN)
      }
    } catch (err) {
      // 退避期间文档已被销毁（窗口关闭）等：不播种，交给上层回退
      console.warn('[collab] seed skipped:', err)
    }
  } else if (!publisher.isEmpty(ydoc) && seed) {
    // 房间已有内容：若容器比房间记录的"播种/最后保存版本"更新，说明文件在本次
    // 协作之外被改动过（本机保存会同步刷新该标记）→ 提示用户。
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

    // 文件比房间新 → **文件赢**：丢弃过期房间，按容器重建（与 collab.ts 同口径，
    // 两处必须保持一致）。
    //
    // 只弹提示却继续采用房间过期态的话，随后的自动保存会把过期内容写回文件，
    // 表现为"保存成功但内容倒退"。seededFrom 由 markSeedSaved 在每次协作保存
    // 成功后刷新，所以 base > marker 只可能来自"房间之外的写入者"（单机实例 /
    // 另一个已销毁的房间）—— 那种情况下文件内容才是最新的。
    if (staleExternalChange && seed) {
      const assetEntries: [string, Uint8Array][] = []
      for (const [name, asset] of seed.assets) {
        assetEntries.push([name, new Uint8Array(await asset.arrayBuffer())])
      }
      ydoc.transact(() => {
        // publisher.seed 内部会先清空再写（整表重建），故无需额外清理模型
        publisher.seed(ydoc, seed.content as T)
        for (const key of [...assets.keys()]) assets.delete(key)
        for (const [name, bytes] of assetEntries) assets.set(name, bytes)
        meta.set('seeded', '1')
        meta.set('seededFrom', container.baseUpdatedAt ?? '')
      }, LOCAL_ORIGIN)
      // 已按文件自动修复，不再当作"陈旧"上报
      staleExternalChange = false
    }
  }

  // 房间非空（无论来自播种还是已有会话）→ 读出权威模型并建立发布基线
  let current: T
  try {
    current = publisher.read(ydoc)
  } catch {
    stopTicketRefresh()
    provider.destroy()
    ydoc.destroy()
    return { ok: false, reason: 'unavailable' }
  }
  publisher.prime(current)

  // ---- 远端变更 → 合并窗口后回调（本地事务不算远端） ----
  let destroyed = false
  const remoteCbs: ((model: T) => void)[] = []
  let remoteTimer: ReturnType<typeof setTimeout> | null = null
  ydoc.on('afterTransaction', (tr: Y.Transaction) => {
    if (destroyed || tr.origin === LOCAL_ORIGIN) return
    if (tr.changed.size === 0) return
    if (remoteTimer) clearTimeout(remoteTimer)
    remoteTimer = setTimeout(() => {
      remoteTimer = null
      if (destroyed) return
      let model: T
      try {
        model = publisher.read(ydoc)
      } catch {
        return
      }
      for (const cb of remoteCbs) cb(model)
    }, REMOTE_MERGE_MS)
  })

  // 资产字节转换是异步的：串行化，避免连续发布时"后写的先落地"
  let assetQueue: Promise<void> = Promise.resolve()

  return {
    ok: true,
    handle: {
      ydoc,
      provider,
      publisher,
      assets,
      meta,
      manifest: container.manifest,
      baseUpdatedAt: container.baseUpdatedAt,
      role: session.role,
      staleExternalChange,
      readModel: () => publisher.read(ydoc),
      publish(model: T, resolveAsset?: (name: string) => Blob | null): void {
        // viewer 无写权限：服务端会丢弃其写入，客户端也不再广播
        if (readOnly || destroyed) return
        ydoc.transact(() => publisher.publish(ydoc, model), LOCAL_ORIGIN)
        if (!resolveAsset) return
        const names = new Set(publisher.assetNames(model))
        assetQueue = assetQueue
          .then(async () => {
            // 名称即内容（内容寻址命名）：已存在即同内容，无需重传
            const entries: [string, Uint8Array][] = []
            for (const name of names) {
              if (assets.has(name)) continue
              const blob = resolveAsset(name)
              if (blob) entries.push([name, new Uint8Array(await blob.arrayBuffer())])
            }
            // 不再被引用的资产即删除（Y.Map 只增不减，反复插图 / 删图会无界增长）
            const removed = [...assets.keys()].filter((key) => !names.has(key))
            if (!entries.length && !removed.length) return
            ydoc.transact(() => {
              for (const key of removed) assets.delete(key)
              for (const [name, bytes] of entries) assets.set(name, bytes)
            }, LOCAL_ORIGIN)
          })
          .catch((err) => console.warn('[collab] asset sync failed:', err))
      },
      prime(model: T): void {
        publisher.prime(model)
      },
      onRemoteChange(cb: (model: T) => void): void {
        remoteCbs.push(cb)
      },
      onStatusChange(cb: (connected: boolean) => void): void {
        // y-websocket：'status' 事件 ({status:'connected'|'disconnected'})，
        // 另叠加 connection-close 兜底（异常断开时 status 可能不派发）
        provider.on('status', (e: { status?: string }) => cb(e?.status === 'connected'))
        provider.on('connection-close', () => cb(false))
        provider.on('connection-error', () => cb(false))
      },
      markSeedSaved(updatedAt: string): void {
        try {
          // 值未变化时不写：Y.Map.set 不做值相等去重，写一次就广播一次
          if (meta.get('seededFrom') === updatedAt) return
          ydoc.transact(() => meta.set('seededFrom', updatedAt), LOCAL_ORIGIN)
        } catch {
          /* 文档已销毁 */
        }
      },
      destroy(): void {
        destroyed = true
        if (remoteTimer) {
          clearTimeout(remoteTimer)
          remoteTimer = null
        }
        stopTicketRefresh()
        provider.destroy()
        ydoc.destroy()
      },
    },
  }
}
