/**
 * 文件图标 — 按类型着色的图标 + 图片/视频缩略图。
 *
 * - 每种文件类别有独立配色（CSS 类 file-icon--xxx），明暗主题通用
 * - 图片/视频直接渲染后端缩略图（filesApi.thumbnail 取 Blob，走 Authorization 头），加载失败回退图标
 */
import '@/components/md'
import { createIcon } from '@/components/md'
import type { FileNode } from '@/types/file'
import { filesApi } from '@/lib/api/files'
import { isImage, isVideo, isAudio, isPdf, isText, isArchive, getMimeByName } from '@/lib/mime'

/** 自研 office 三件套（swd 文档 / sxl 表格 / spt 演示）→ 专属图标。
 * 与 MS office（docx/xlsx/pptx）同属 word / excel / ppt 图标系列，
 * 以填充版（自研）与线条版（外部格式）区分来源；
 * 配色见 _file-list.css 的 .file-icon--doc/sheet/slide。 */
export const OFFICE_EXT_ICON: Record<string, string> = {
  swd: 'ri-file-word-fill',
  sxl: 'ri-file-excel-fill',
  spt: 'ri-file-ppt-fill',
}

/** 办公文档扩展名 → 图标类别（决定配色）：自研三件套与 MS office 统一配色 */
const OFFICE_EXT_CATEGORY: Record<string, string> = {
  swd: 'doc', doc: 'doc', docx: 'doc',
  sxl: 'sheet', xls: 'sheet', xlsx: 'sheet',
  spt: 'slide', ppt: 'slide', pptx: 'slide',
}

/**
 * 规范化扩展名：小写、不含点。
 *
 * 后端落库的 ext 可能带点（`pkgpath.Ext` 的结果，如 ".swd"）或为空
 * （如目录、无扩展名文件、部分导入路径），直接与映射表的无点键比较会全部落空。
 * 缺失时按文件名兜底推导。
 */
export function resolveExt(node: Pick<FileNode, 'ext' | 'name' | 'path'>): string {
  const raw = (node.ext || '').trim().replace(/^\.+/, '').toLowerCase()
  if (raw) return raw
  const name = node.name || node.path || ''
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : ''
}

/** 规范化 MIME：缺失时按文件名兜底推导（部分列表接口不返回 mime） */
export function resolveMime(node: Pick<FileNode, 'mime' | 'name' | 'path'>): string {
  return node.mime || getMimeByName(node.name || node.path || '')
}

/** 根据文件节点返回 Material Icon 名称 */
export function getFileIconName(node: FileNode): string {
  if (node.type === 'dir') return 'folder'

  const mime = resolveMime(node)
  if (isImage(mime)) return 'image'
  if (isVideo(mime)) return 'movie'
  if (isAudio(mime)) return 'music_note'
  if (isPdf(mime)) return 'picture_as_pdf'
  if (isArchive(mime)) return 'folder_zip'
  if (isText(mime)) return 'description'

  // 按扩展名（三件套自研格式优先，其 MIME 不在通用文本类中）
  const ext = resolveExt(node)
  if (OFFICE_EXT_ICON[ext]) return OFFICE_EXT_ICON[ext]
  const extMap: Record<string, string> = {
    js: 'javascript',
    ts: 'javascript',
    jsx: 'javascript',
    tsx: 'javascript',
    json: 'data_object',
    html: 'html',
    css: 'css',
    scss: 'css',
    md: 'article',
    // MS office：与自研三件套同系列的线条版图标（填充版留给自研 swd/sxl/spt）
    doc: 'ri-file-word-line',
    docx: 'ri-file-word-line',
    xls: 'ri-file-excel-line',
    xlsx: 'ri-file-excel-line',
    ppt: 'ri-file-ppt-line',
    pptx: 'ri-file-ppt-line',
    exe: 'apps',
    dmg: 'apps',
    apk: 'android',
  }
  return extMap[ext] || 'draft'
}

/** 文件类别 — 决定配色（对应 CSS 类 file-icon--<category>） */
export function getFileIconCategory(node: FileNode): string {
  if (node.type === 'dir') return 'folder'
  const mime = resolveMime(node)
  if (isImage(mime)) return 'image'
  if (isVideo(mime)) return 'video'
  if (isAudio(mime)) return 'audio'
  if (isPdf(mime)) return 'pdf'
  if (isArchive(mime)) return 'archive'
  const ext = resolveExt(node)
  if (OFFICE_EXT_CATEGORY[ext]) return OFFICE_EXT_CATEGORY[ext]
  if (['js', 'ts', 'jsx', 'tsx', 'json', 'html', 'css', 'scss', 'vue'].includes(ext)) return 'code'
  if (isText(mime) || ['md', 'txt', 'log'].includes(ext)) return 'text'
  return 'generic'
}

/**
 * 创建文件图标元素。
 * 图片/视频文件返回缩略图，其余返回按类别着色的 Remix 图标。
 */
export function createFileIcon(node: FileNode, size = 24): HTMLElement {
  const mime = resolveMime(node)
  if (node.type === 'file' && (isImage(mime) || isVideo(mime))) {
    return createFileThumb(node, size)
  }
  return createFileTypeIcon(node, size)
}

/** 按类别着色的普通图标 */
export function createFileTypeIcon(node: FileNode, size = 24): HTMLElement {
  const icon = createIcon(getFileIconName(node))
  if (node.type === 'dir') icon.classList.replace('ri-folder-line', 'ri-folder-fill')
  icon.classList.add('file-icon', `file-icon--${getFileIconCategory(node)}`)
  icon.style.fontSize = `${size}px`
  return icon
}

/** 图片/视频缩略图，加载失败时回退为类别图标 */
export function createFileThumb(node: FileNode, size = 24): HTMLElement {
  const wrap = document.createElement('span')
  wrap.className = 'file-thumb'
  wrap.style.width = `${size}px`
  wrap.style.height = `${size}px`

  const fallback = (): void => {
    // 移除缩略图样式后仍需保持居中容器：否则 wrap 退回 inline 布局，
    // 图标按行内基线摆放会偏上（桌面圆底里表现为"图标歪了"）
    wrap.classList.replace('file-thumb', 'file-thumb-fallback')
    // 回退后容器已无缩略图背景（file-thumb-fallback），因此类别图标用完整 size，
    // 与其他文件图标等大（此前按 0.8 缩放是给有背景的缩略图留白用，会让图标小一圈）
    wrap.replaceChildren(createFileTypeIcon(node, size))
  }

  const requestSize = Math.max(128, size * 2)

  // 缩略图接口需要 Bearer 鉴权，用带鉴权的 fetch 取 Blob 再走 objectURL。
  // 同 node 的请求经 LRU 缓存 / in-flight 去重复用，并发由队列限制为 4。
  acquireThumbnailUrl(node, requestSize)
    .then((url) => {
      if (!wrap.isConnected) return
      const img = document.createElement('img')
      img.decoding = 'async'
      img.alt = ''
      img.addEventListener('error', () => {
        releaseThumbnailUrl(url)
        fallback()
      })
      img.src = url
      wrap.appendChild(img)
      // 用 WeakMap 关联 objectURL，不往 DOM 上挂属性：
      // `(img as any)._objectUrl` 会污染 DOM 对象、类型不可见。
      thumbnailUrlMap.set(img, url)
      getUrlRevokeObserver().observe(document.body, { childList: true, subtree: true })
    })
    .catch(fallback)
  return wrap
}

// ============================================================
// 缩略图资源管理：LRU 缓存 + 并发限制 + 请求去重
// ============================================================

/** LRU 缓存上限（条目 = objectURL，容量恒定远小于 Blob 池上限） */
const THUMB_CACHE_MAX = 200
/** 缩略图并发请求数上限 */
const THUMB_MAX_CONCURRENT = 4

/** path+size → { url, refs }; LRU 顺序由 Map 插入序维护 */
const thumbCache = new Map<string, { url: string; refs: number }>()
/** path+size → in-flight 请求（去重共享） */
const thumbInflight = new Map<string, Promise<string>>()
/** 等待并发槽位的队列 */
const thumbQueue: (() => void)[] = []
let thumbActive = 0

function thumbKey(node: FileNode, size: number): string {
  return `${node.path}@${size}`
}

/** LRU 命中刷新 + 超限淘汰（淘汰时释放 objectURL） */
function touchThumb(key: string): void {
  const entry = thumbCache.get(key)
  if (!entry) return
  thumbCache.delete(key)
  if (entry.refs > 0) thumbCache.set(key, entry)
  else evictThumb(key)
}

function evictThumb(key: string): void {
  const entry = thumbCache.get(key)
  if (!entry) return
  thumbCache.delete(key)
  if (entry.refs <= 0) {
    URL.revokeObjectURL(entry.url)
  }
}

function evictOldestThumbs(): void {
  // Map 迭代序 = 插入序，队首最旧
  for (const key of thumbCache.keys()) {
    if (thumbCache.size <= THUMB_CACHE_MAX) break
    evictThumb(key)
  }
}

async function acquireThumbnailSlot(): Promise<void> {
  if (thumbActive < THUMB_MAX_CONCURRENT) {
    thumbActive++
    return
  }
  await new Promise<void>((resolve) => thumbQueue.push(resolve))
  thumbActive++
}

function releaseThumbnailSlot(): void {
  thumbActive--
  const next = thumbQueue.shift()
  if (next) next()
}

/** 获取缩略图 objectURL（缓存命中直接复用；同 key in-flight 共享同一 promise） */
function acquireThumbnailUrl(node: FileNode, size: number): Promise<string> {
  const key = thumbKey(node, size)
  const cached = thumbCache.get(key)
  if (cached) {
    cached.refs++
    touchThumb(key)
    return Promise.resolve(cached.url)
  }

  let inflight = thumbInflight.get(key)
  if (!inflight) {
    inflight = (async () => {
      await acquireThumbnailSlot()
      try {
        const blob = await filesApi.thumbnail(node.path, size)
        const url = URL.createObjectURL(blob)
        thumbCache.set(key, { url, refs: 0 })
        evictOldestThumbs()
        return url
      } finally {
        releaseThumbnailSlot()
        thumbInflight.delete(key)
      }
    })()
    thumbInflight.set(key, inflight)
  }

  return inflight.then((url) => {
    // 等待期间缓存可能被 LRU 淘汰（refs=0），重新登记引用
    const entry = thumbCache.get(key)
    if (entry && entry.url === url) {
      entry.refs++
      touchThumb(key)
      return url
    }
    // 缓存条目已被替换/淘汰 → 重新请求一次（罕见路径）
    return acquireThumbnailUrl(node, size)
  })
}

/** 引用计数释放：refs 归零后仍留在缓存供复用，被 LRU 淘汰时才真正 revoke */
function releaseThumbnailUrl(url: string): void {
  for (const [key, entry] of thumbCache) {
    if (entry.url === url) {
      entry.refs = Math.max(0, entry.refs - 1)
      if (entry.refs === 0) touchThumb(key) // 重排 LRU
      return
    }
  }
}

/** 共享的卸载监听：缩略图节点离开文档后归还引用（批量处理，跳过仍在文档中的行） */
let urlRevokeObserver: MutationObserver | null = null
/** img 元素 → 其 objectURL；元素被回收后映射自动失效（见 lib/dom-node-map.ts 的同一思路） */
const thumbnailUrlMap = new WeakMap<HTMLImageElement, string>()
function getUrlRevokeObserver(): MutationObserver {
  if (!urlRevokeObserver) {
    urlRevokeObserver = new MutationObserver((records) => {
      const seen = new Set<HTMLImageElement>()
      for (const rec of records) {
        for (const removed of rec.removedNodes) {
          const img = removed instanceof HTMLImageElement ? removed
            : removed instanceof HTMLElement ? removed.querySelector('img') : null
          if (img && thumbnailUrlMap.has(img)) seen.add(img)
        }
      }
      // 批量处理：仅对已离开文档的图片归还引用
      for (const img of seen) {
        if (!img.isConnected) {
          const url = thumbnailUrlMap.get(img)
          if (url) releaseThumbnailUrl(url)
          thumbnailUrlMap.delete(img)
        }
      }
    })
  }
  return urlRevokeObserver
}
