/**
 * Music Store — 音乐播放器状态。
 *
 * - `<audio>` 元素由本 store 持有模块级引用，组件只读状态。
 * - music-player 挂载在根布局 → 跨路由不卸载、播放连续。
 * - `volume` / `mode` / `playlist` / `currentIndex` / `playing` / `progress` / `duration` 持久化 localStorage；
 *   刷新浏览器后自动恢复播放队列、播放状态和播放进度。
 */
import { createPersistedStore, type Store } from '@/core/store'
import { filesApi } from '@/lib/api/files'
import { toast } from '@/components/ui'
import { t } from '@/stores/i18n-store'

/** 音乐曲目 */
export interface MusicTrack {
  id: string
  name: string
  path: string
  mime: string
  duration?: number
}

/** 播放模式 */
export type PlayMode = 'order' | 'repeat-one' | 'repeat-all' | 'shuffle'

interface MusicState {
  playlist: MusicTrack[]
  currentIndex: number
  playing: boolean
  progress: number
  duration: number
  volume: number
  mode: PlayMode
}

// 模块级 audio 元素引用
let audioEl: HTMLAudioElement | null = null
// 加载代际计数，防止快速切歌时旧请求覆盖新曲目
let loadGen = 0
// 取媒体票据的中止控制器：快速切歌时中止上一笔票据请求
let currentAbort: AbortController | null = null
// 待恢复的播放进度比例（0~1），刷新后曲目元数据加载完成时 seek 到此位置
let pendingSeekRatio: number | null = null
// 刷新后等待用户首次交互以自动恢复播放（浏览器自动播放策略要求）
let autoResumeReady = false

/** 判断错误是否来自主动取消的请求（切歌/清理时由 AbortController 触发） */
function isAbortError(err: unknown): boolean {
  return (err as { name?: string } | null)?.name === 'AbortError'
}

/** 中止上一笔票据请求并开启新一代请求，返回本次请求的 AbortSignal */
function beginLoad(): AbortSignal {
  currentAbort?.abort()
  currentAbort = new AbortController()
  return currentAbort.signal
}

/** 中止当前票据请求（清空队列 / 注销 audio 时调用） */
function stopLoad(): void {
  currentAbort?.abort()
  currentAbort = null
}

/** 注册一次性用户交互监听器，在首次交互时自动恢复播放（绕过浏览器自动播放策略） */
function setupAutoResume(): void {
  if (autoResumeReady) return
  autoResumeReady = true

  const resume = () => {
    autoResumeReady = false
    document.removeEventListener('pointerdown', resume)
    document.removeEventListener('keydown', resume)

    const { playing, playlist, currentIndex } = musicStore.get()
    // 只有原本应该是播放状态且曲目已加载时才恢复
    if (!playing && playlist.length > 0 && currentIndex >= 0 && audioEl && audioEl.src) {
      audioEl.play().catch((e) => {
        console.error('[music] auto resume failed:', e)
        musicStore.set({ playing: false })
      })
    }
  }

  document.addEventListener('pointerdown', resume, { once: true })
  document.addEventListener('keydown', resume, { once: true })
}

export const musicStore: Store<MusicState> = createPersistedStore<MusicState>(
  'scloud-music-store',
  {
    playlist: [],
    currentIndex: -1,
    playing: false,
    progress: 0,
    duration: 0,
    volume: 0.8,
    mode: 'order',
  },
  {
    // 持久化播放状态：刷新浏览器后恢复队列、播放状态与进度。
    // 进度写入由 store 的 1s 节流承接（timeupdate 高频 set 不会每次写盘），
    // 页面隐藏 / 关闭时立即 flush；恢复由 registerAudio → pendingSeekRatio 完成。
    // duration 不持久化：每次加载音频元数据时重新获得。
    partialize: (state) => ({
      volume: state.volume,
      mode: state.mode,
      playlist: state.playlist,
      currentIndex: state.currentIndex,
      playing: state.playing,
      progress: state.progress,
    }),
  },
)

// ============================================================
// audio 事件处理
// ============================================================

function onTimeUpdate() {
  if (!audioEl) return
  const { duration } = musicStore.get()
  if (duration > 0) {
    musicStore.set({ progress: audioEl.currentTime / duration })
  } else {
    musicStore.set({ progress: 0 })
  }
}

function onLoadedMetadata() {
  if (!audioEl) return
  const d = audioEl.duration
  if (!isNaN(d) && isFinite(d) && d > 0) {
    musicStore.set({ duration: d })
    // 刷新后恢复播放进度：元数据加载完成后再 seek（此时 duration 已知）
    if (pendingSeekRatio !== null) {
      const ratio = pendingSeekRatio
      audioEl.currentTime = ratio * d
      pendingSeekRatio = null
      // 立即固化进度：自动播放被策略拦截时不会触发 timeupdate，
      // 二次刷新仍能从恢复后的位置继续
      musicStore.set({ progress: ratio })
    }
  }
}

function onPlay() { musicStore.set({ playing: true }) }
function onPause() { musicStore.set({ playing: false }) }

/**
 * 媒体票据续签重试计数:每次成功的续签播放后清零,
 * 同一"错误事件链"上最多静默重试一次,防止网络真断时无限循环。
 */
let ticketRenewBusy = false

/**
 * MediaError.code → 文案的 i18n key。
 * 存 key 而非文案：语言切换后无需重建映射，且文案统一收在语言包里。
 */
const MEDIA_ERR_TEXT: Record<number, string> = {
  1: 'music.errAborted',
  2: 'music.errNetwork',
  3: 'music.errDecode',
  4: 'music.errSrcNotSupported',
}

function onError() {
  if (!audioEl) return
  const mediaError = audioEl.error
  const code = mediaError?.code ?? 'unknown'

  // 长播放超过媒体票据 TTL（默认 2h）时,<audio> 的后续 Range 请求开始
  // 返回 401,浏览器表现为 MEDIA_ERR_NETWORK(2) —— 此前只能报"播放失败",
  // 长歌单/单曲循环必现。这里静默换新票从断点续播;每次成功续签后允许
  // 未来的再次续签,失败则走通用报错分支。
  if (code === 2 && !ticketRenewBusy) {
    void renewTicketAndResume()
    return
  }

  const desc = typeof code === 'number'
    ? (MEDIA_ERR_TEXT[code] ?? t('music.errCode', { code }))
    : code
  console.error('[music] audio error:', code, desc, audioEl.src)
  toast({ message: t('music.playFailed', { msg: desc }) })
  pendingSeekRatio = null
  musicStore.set({ playing: false, progress: 0 })
}

/** 取新票据并从断点续播当前曲目（见 onError 的说明） */
async function renewTicketAndResume(): Promise<void> {
  if (!audioEl) return
  ticketRenewBusy = true
  try {
    const { currentIndex, playlist } = musicStore.get()
    const track = currentIndex >= 0 ? playlist[currentIndex] : null
    if (!track || !audioEl.src) return

    const { duration } = musicStore.get()
    const ratio = duration > 0 ? audioEl.currentTime / duration : 0

    // 续签期间用户切歌（loadGen 已推进）→ 放弃本次续签,避免旧曲目
    // 覆盖新曲目已设置的 src（与 loadAndPlay 的代际保护同一口径）。
    const gen = loadGen
    const { ticket } = await filesApi.mediaTicket(track.path)
    if (gen !== loadGen) return
    audioEl.src = filesApi.previewStreamUrl(track.path, ticket)
    pendingSeekRatio = ratio
    audioEl.load()
    await audioEl.play()
  } catch (err) {
    console.error('[music] ticket renew failed:', err)
    toast({ message: t('music.playFailedNetwork') })
    musicStore.set({ playing: false })
  } finally {
    ticketRenewBusy = false
  }
}

function onEnded() {
  if (!audioEl) return
  const { mode, playlist } = musicStore.get()
  if (playlist.length === 0) return
  if (mode === 'repeat-one') {
    audioEl.currentTime = 0
    audioEl.play().catch((e) => console.error('[music] repeat-one replay failed:', e))
    return
  }
  music.next()
}

// ============================================================
// 内部工具
// ============================================================

async function loadAndPlay(index: number, keepProgress = false): Promise<void> {
  if (!audioEl) return
  const state = musicStore.get()
  const track = state.playlist[index]
  if (!track) return

  const gen = ++loadGen
  const signal = beginLoad()
  // keepProgress：刷新恢复 / 续播同一曲目时保留进度（seek 由 pendingSeekRatio 完成），
  // 避免加载窗口期内把已恢复的进度清 0（此期间若刷新会丢进度）
  musicStore.set(keepProgress
    ? { currentIndex: index, playing: true, duration: 0 }
    : { currentIndex: index, playing: true, progress: 0, duration: 0 })

  try {
    // 后端 /preview 已是流式输出（支持 Range/206），但 <audio> 无法携带
    // Authorization 头，故先取一张绑定本文件路径的媒体票据放进 URL，
    // 把播放交给浏览器原生媒体栈：边下边播、按需 Range、拖动进度无需
    // 整首下载、内存恒定（不再把几十 MB 音频读进 JS 堆）。
    const { ticket } = await filesApi.mediaTicket(track.path, signal)
    if (gen !== loadGen || !audioEl) return // 已被更新的切歌抢占

    audioEl.src = filesApi.previewStreamUrl(track.path, ticket)
    audioEl.load()
    await audioEl.play()
  } catch (err) {
    // 主动取消（快速切歌）→ 静默忽略，新请求已接管
    if (isAbortError(err)) {
      if (gen === loadGen) musicStore.set({ playing: false })
      return
    }
    // 浏览器自动播放策略阻止（页面刷新后无用户交互）→ 静默处理，等待首次交互后自动恢复
    if (err instanceof DOMException && err.name === 'NotAllowedError') {
      if (gen === loadGen) musicStore.set({ playing: false })
      // 曲目已加载到 audioEl.src，注册一次性交互监听，用户点击/按键时自动恢复播放
      setupAutoResume()
      return
    }
    console.error('[music] loadAndPlay failed:', err)
    const msg = err instanceof Error ? err.message : t('common.unknownError')
    toast({ message: t('music.playFailed', { msg }) })
    if (gen === loadGen) musicStore.set({ playing: false })
  }
}

function calcNextIndex(current: number, length: number, mode: PlayMode): number {
  if (length === 0) return -1
  if (length === 1) return mode === 'repeat-all' ? 0 : -1
  if (mode === 'shuffle') {
    let r = current
    while (r === current) r = Math.floor(Math.random() * length)
    return r
  }
  const next = current + 1
  if (next < length) return next
  return mode === 'repeat-all' ? 0 : -1
}

function calcPrevIndex(current: number, length: number, mode: PlayMode): number {
  if (length === 0) return -1
  if (length === 1) return mode === 'repeat-all' ? 0 : -1
  if (mode === 'shuffle') {
    let r = current
    while (r === current) r = Math.floor(Math.random() * length)
    return r
  }
  const prev = current - 1
  if (prev >= 0) return prev
  return mode === 'repeat-all' ? length - 1 : -1
}

// ============================================================
// 便捷方法
// ============================================================

export const music = {
  get playlist() { return musicStore.get().playlist },
  get currentIndex() { return musicStore.get().currentIndex },
  get playing() { return musicStore.get().playing },
  get progress() { return musicStore.get().progress },
  get duration() { return musicStore.get().duration },
  get volume() { return musicStore.get().volume },
  get mode() { return musicStore.get().mode },

  get currentTrack(): MusicTrack | null {
    const { playlist, currentIndex } = musicStore.get()
    if (currentIndex < 0 || currentIndex >= playlist.length) return null
    return playlist[currentIndex] ?? null
  },

  play(track: MusicTrack) {
    const state = musicStore.get()
    const existingIdx = state.playlist.findIndex((t) => t.id === track.id)
    if (existingIdx >= 0) {
      pendingSeekRatio = null
      loadAndPlay(existingIdx)
    } else {
      const playlist = [...state.playlist, track]
      musicStore.set({ playlist })
      pendingSeekRatio = null
      loadAndPlay(playlist.length - 1)
    }
  },

  playAll(tracks: MusicTrack[]) {
    if (tracks.length === 0) return
    musicStore.set({ playlist: tracks, currentIndex: -1, progress: 0, duration: 0 })
    pendingSeekRatio = null
    loadAndPlay(0)
  },

  toggle() {
    if (!audioEl) return
    const { playing, playlist, currentIndex } = musicStore.get()
    if (playlist.length === 0 || currentIndex < 0) return
    if (playing) {
      audioEl.pause()
      return
    }
    // 尚未加载音频源（刷新后暂停恢复、或上次加载被中断）→ 走完整加载流程。
    // 否则 play() 会因元素没有音源而静默失败，表现为「点播放没反应」。
    if (!audioEl.src) {
      loadAndPlay(currentIndex, true)
      return
    }
    audioEl.play().catch((e) => {
      // 切歌时旧的 play() 会被新的 load() 打断 → 静默忽略
      if (isAbortError(e)) return
      console.error('[music] toggle play failed:', e)
      musicStore.set({ playing: false })
    })
  },

  next() {
    const { playlist, currentIndex, mode } = musicStore.get()
    if (playlist.length === 0) return
    const idx = calcNextIndex(currentIndex, playlist.length, mode)
    if (idx >= 0) {
      pendingSeekRatio = null
      musicStore.set({ progress: 0, duration: 0 })
      loadAndPlay(idx)
    } else {
      if (audioEl) { audioEl.pause(); audioEl.currentTime = 0 }
      musicStore.set({ playing: false, progress: 0 })
    }
  },

  prev() {
    const { playlist, currentIndex, mode } = musicStore.get()
    if (playlist.length === 0) return
    if (audioEl && audioEl.currentTime > 3) { audioEl.currentTime = 0; return }
    const idx = calcPrevIndex(currentIndex, playlist.length, mode)
    if (idx >= 0) {
      pendingSeekRatio = null
      musicStore.set({ progress: 0, duration: 0 })
      loadAndPlay(idx)
    }
  },

  seek(p: number) {
    if (!audioEl) return
    const { duration } = musicStore.get()
    const d = duration || audioEl.duration
    if (d > 0 && isFinite(d)) {
      const clamped = Math.max(0, Math.min(1, p))
      audioEl.currentTime = clamped * d
      musicStore.set({ progress: clamped })
    }
  },

  setVolume(v: number) {
    const clamped = Math.max(0, Math.min(1, v))
    if (audioEl) { audioEl.volume = clamped; audioEl.muted = clamped === 0 }
    musicStore.set({ volume: clamped })
  },

  setMode(m: PlayMode) { musicStore.set({ mode: m }) },

  removeAt(index: number) {
    const { playlist, currentIndex } = musicStore.get()
    if (index < 0 || index >= playlist.length) return
    const newPlaylist = playlist.filter((_, i) => i !== index)
    if (newPlaylist.length === 0) {
      stopLoad()
      if (audioEl) { audioEl.pause(); audioEl.removeAttribute('src'); audioEl.load() }
      pendingSeekRatio = null
      autoResumeReady = false
      musicStore.set({ playlist: [], currentIndex: -1, playing: false, progress: 0, duration: 0 })
      return
    }
    if (index === currentIndex) {
      const newIndex = Math.min(index, newPlaylist.length - 1)
      musicStore.set({ playlist: newPlaylist })
      pendingSeekRatio = null
      loadAndPlay(newIndex)
    } else if (index < currentIndex) {
      musicStore.set({ playlist: newPlaylist, currentIndex: currentIndex - 1 })
    } else {
      musicStore.set({ playlist: newPlaylist })
    }
  },

  reorder(from: number, to: number) {
    const { playlist, currentIndex } = musicStore.get()
    if (from === to || from < 0 || to < 0 || from >= playlist.length || to >= playlist.length) return
    const newPlaylist = [...playlist]
    const [moved] = newPlaylist.splice(from, 1)
    newPlaylist.splice(to, 0, moved)
    let newIndex = currentIndex
    if (currentIndex === from) newIndex = to
    else if (from < currentIndex && to >= currentIndex) newIndex = currentIndex - 1
    else if (from > currentIndex && to <= currentIndex) newIndex = currentIndex + 1
    musicStore.set({ playlist: newPlaylist, currentIndex: newIndex })
  },

  clear() {
    stopLoad()
    if (audioEl) { audioEl.pause(); audioEl.removeAttribute('src'); audioEl.load() }
    pendingSeekRatio = null
    autoResumeReady = false
    musicStore.set({ playlist: [], currentIndex: -1, playing: false, progress: 0, duration: 0 })
  },

  /**
   * 确保全局 audio 元素存在并已注册（幂等）。
   *
   * 元素挂载在 document.body，不随 App Shell / 路由页面卸载 ——
   * 跨路由、锁屏、Shell 重建都不会中断播放；锁屏页在无 Shell 的场景
   * （锁定后刷新、直接访问锁屏）也可借此拿到可播放的元素。
   */
  ensureAudio(): HTMLAudioElement {
    if (audioEl) return audioEl
    const el = document.createElement('audio')
    el.preload = 'auto'
    el.style.display = 'none'
    ;(document.body ?? document.documentElement).appendChild(el)
    this.registerAudio(el)
    return audioEl ?? el
  },

  registerAudio(el: HTMLAudioElement) {
    if (audioEl && audioEl !== el) {
      unregisterListeners(audioEl)
    }
    audioEl = el
    const { volume, playlist, currentIndex, playing, progress } = musicStore.get()
    el.volume = volume
    if (playlist.length > 0 && currentIndex >= 0) {
      // 页面刷新恢复：设置 pendingSeekRatio，待 loadedmetadata 后 seek 到刷新前的位置
      pendingSeekRatio = progress > 0 ? progress : null
      if (playing) {
        // 恢复播放：走 blob 加载流程（需鉴权 fetch）
        // 浏览器自动播放策略可能阻止播放，loadAndPlay 内部会静默处理
        loadAndPlay(currentIndex, true)
      }
      // 暂停状态：**不预下载**音频。整首可达数十 MB，页面加载即拉取会
      // 在刷新/关闭时被中断（控制台留下 net::ERR_FAILED），且中断后
      // audioEl.src 为空、点播放无音源。改为用户点击播放时再加载。
    }
    el.addEventListener('timeupdate', onTimeUpdate)
    el.addEventListener('loadedmetadata', onLoadedMetadata)
    el.addEventListener('play', onPlay)
    el.addEventListener('pause', onPause)
    el.addEventListener('ended', onEnded)
    el.addEventListener('error', onError)
  },

  unregisterAudio() {
    stopLoad()
    if (audioEl) unregisterListeners(audioEl)
    audioEl = null
  },
}

function unregisterListeners(el: HTMLAudioElement) {
  el.removeEventListener('timeupdate', onTimeUpdate)
  el.removeEventListener('loadedmetadata', onLoadedMetadata)
  el.removeEventListener('play', onPlay)
  el.removeEventListener('pause', onPause)
  el.removeEventListener('ended', onEnded)
  el.removeEventListener('error', onError)
}

export function getCurrentTrack(): MusicTrack | null {
  return music.currentTrack
}
