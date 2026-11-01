/**
 * 按资源类型打开文件 — 统一的"打开/预览"分发。
 *
 * 此前 recent / search / search-popup 把所有非目录文件都导去 /editor
 * （图片、音视频在编辑器里只能看到"仅支持下载"占位），与文件列表行为不一致。
 * 这里抽成单一入口，供四处复用：
 * - 目录               → /files 导航（由调用方或本函数处理）
 * - 音频               → 音乐播放器
 * - 图片 / 视频        → 内存浮层预览（取媒体票据，交给原生 <img>/<video>）
 * - 文本 / 代码 / 其他 → /editor
 */
import type { FileNode } from '@/types/file'
import { router } from '@/core/router'
import { ROUTES } from '@/lib/constants'
import { encodePath } from '@/lib/path'
import { getMimeByName, isAudio, isImage, isVideo } from '@/lib/mime'
import { filesApi } from '@/lib/api/files'
import { music, type MusicTrack } from '@/stores/music-store'
import { toast } from '@/components/ui'
import { t } from '@/stores/i18n-store'

/** 判断节点是否为图片 / 视频 */
export function isMedia(node: FileNode): boolean {
  const mime = node.mime || getMimeByName(node.name)
  return isImage(mime) || isVideo(mime)
}

/**
 * 按资源类型打开文件。
 * 目录会导航到文件管理页；其余类型按 MIME 分发。
 */
export function openFileByType(node: FileNode): void {
  if (node.type === 'dir') {
    router.navigate(`${ROUTES.files}${encodePath(node.path)}`)
    return
  }

  const mime = node.mime || getMimeByName(node.name)

  if (isAudio(mime)) {
    const track: MusicTrack = { id: node.id, name: node.name, path: node.path, mime }
    music.play(track)
    toast({ message: t('file.nowPlaying', { name: node.name }) })
    return
  }

  if (isImage(mime) || isVideo(mime)) {
    void showMediaPreview(node, mime)
    return
  }

  // 路径逐段编码：中文 / 空格 / `?` / `#` 不再被 URL 结构截断
  router.navigate(`${ROUTES.editor}${encodePath(node.path)}`)
}

/**
 * 图片 / 视频浮层预览。
 * 先取绑定该 path 的媒体票据，再交给原生 <img>/<video> 流式加载。
 */
async function showMediaPreview(node: FileNode, mime: string): Promise<void> {
  let url: string
  try {
    const { ticket } = await filesApi.mediaTicket(node.path)
    url = filesApi.previewStreamUrl(node.path, ticket)
  } catch {
    toast({ message: t('common.failed'), type: 'error' })
    return
  }

  const overlay = document.createElement('div')
  overlay.className = 'media-preview-overlay'

  const isVideoFile = isVideo(mime)
  const media: HTMLImageElement | HTMLVideoElement = isVideoFile
    ? document.createElement('video')
    : document.createElement('img')
  media.setAttribute('src', url)
  media.setAttribute('alt', node.name)
  if (isVideoFile) {
    const video = media as HTMLVideoElement
    video.controls = true
    video.autoplay = true
    // 长视频播放超过媒体票据 TTL（默认 2h）时,后续 Range 请求返回 401,
    // 浏览器表现为 MEDIA_ERR_NETWORK(2)。静默换新票从断点续播一次;
    // 再失败保持报错态,由用户关闭重开。
    video.addEventListener('error', () => {
      if (video.error?.code !== 2 || video.dataset.ticketRenewed === '1') return
      video.dataset.ticketRenewed = '1'
      const at = video.currentTime
      void filesApi
        .mediaTicket(node.path)
        .then(({ ticket }) => {
          video.src = filesApi.previewStreamUrl(node.path, ticket)
          video.addEventListener(
            'loadedmetadata',
            () => {
              video.currentTime = at
            },
            { once: true },
          )
          video.load()
          video.play().catch(() => {})
        })
        .catch(() => {})
    })
  }
  media.classList.add('media-preview-media')
  overlay.appendChild(media)

  const closeBtn = document.createElement('button')
  closeBtn.type = 'button'
  closeBtn.textContent = '×'
  closeBtn.setAttribute('aria-label', t('common.close'))
  closeBtn.classList.add('media-preview-close')
  overlay.appendChild(closeBtn)

  const onKey = (e: KeyboardEvent): void => {
    if (e.key === 'Escape') close()
  }
  function close(): void {
    document.removeEventListener('keydown', onKey)
    if (isVideoFile) (media as HTMLVideoElement).pause()
    media.removeAttribute('src')
    overlay.remove()
  }

  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) close()
  })
  closeBtn.addEventListener('click', close)
  document.addEventListener('keydown', onKey)

  document.body.appendChild(overlay)
  // 打开即聚焦关闭按钮，保证键盘可达
  requestAnimationFrame(() => closeBtn.focus())
}
