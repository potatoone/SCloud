/**
 * 音乐播放器 — 状态栏胶囊内图标 + 独立浮动面板 (v6.0)。
 *
 * 本文件为组件入口，负责：
 * - 创建 DOM 骨架（root 按钮根、audio 元素、浮动面板）
 * - 展开/收起面板动画（Dynamic Island 形变）
 * - 组装各子模块（取色、渲染、可视化、定位计算）
 * - 订阅 musicStore 并驱动更新
 *
 * 子模块职责：
 * - `theme.ts`：封面取色主题提取与应用
 * - `render.ts`：面板结构渲染与轻量动态更新
 * - `panel-position.ts`：面板弪出方向与坐标计算
 * - `visualizer.ts`：Web Audio 频谱波形
 * - `helpers.ts`：文件名/时间/模式/暗色检测工具
 * - `color-utils.ts`：颜色混合运算
 *
 * - 收缩态：32px 圆形音符按钮（胶囊内），surface-container-highest 背景。
 *   有曲目时：primary 背景 + on-primary 颜色。
 *   播放时：primary-container 浅色背景。
 * - 点击：弹出独立 fixed 面板（挂载到 body，脱离胶囊 overflow/transform 限制）。
 * - 展开内容：方形封面 + 底部覆盖层（曲名 + 控制 + 进度）+ 播放列表（含音量条 + 波形）。
 * - 封面取色：标题作为 badge 开关，从封面提取主色注入面板全部元素，
 *   适配日间/夜间主题模式，取色时 head/ctrls/title 均变色。
 * - 再次点击 / 点击外部 / ESC：关闭面板。
 * - 互斥展开：通过 app-shell 的 registerActiveBall 实现。
 * - 挂载在 App Shell 根布局（路由出口之外）→ 跨路由不卸载，播放连续。
 * - `<audio>` 元素由本组件持有并注册到 music-store，整页生命周期内仅此一个。
 */
import '@/components/md'
import { createIcon } from '@/components/md'
import { music, musicStore, type MusicTrack } from '@/stores/music-store'
import { registerActiveBall, unregisterActiveBall } from '@/components/topbar/ball-manager'
import { t } from '@/stores/i18n-store'

import { resetTheme } from './theme'
import { VisualizerController } from './visualizer'
import { calcPanelPos, calcDotPos, snapPanelToTopbar } from './panel-position'
import { renderPanel, updateDynamic, updateFab, PANEL_W, PANEL_H_MAX, type RenderContext } from './render'
import { snapPanelEdges } from '@/lib/pixel-snap'
import { getPanelLayer } from '@/lib/panel-layer'
import { ui, uiStore } from '@/stores/ui-store'

/** 面板展开/收起过渡时长（ms），需与 CSS transition 一致 */
const PANEL_TRANSITION_MS = 320
/** 收缩态按钮尺寸 */
const BTN_SIZE = 32

/** 坐标吸附到设备像素网格 — 非整数 DPR（Windows 125%/150%）下整数 CSS px 仍可能落在半个物理像素上 */
function snapToGrid(v: number): number {
  const dpr = window.devicePixelRatio || 1
  return Math.round(v * dpr) / dpr
}

/** 创建音乐播放器（浮动 + 持久，整页生命周期内调用一次） */
export function createMusicPlayer(): HTMLElement {
  // root：收缩态 32px 圆形按钮（留在胶囊内）
  const root = document.createElement('div')
  root.className = 'scloud-music-player'
  root.setAttribute('role', 'button')
  root.setAttribute('aria-label', t('music.title'))
  root.tabIndex = 0

  // ---- 隐藏的 <audio> 元素：全局常驻（挂 body），不随本组件/Shell 卸载 ----
  const audio = music.ensureAudio()

  // ---- 收缩态图标层（圆形按钮里的音符） ----
  const fabLayer = document.createElement('div')
  fabLayer.className = 'scloud-music-fab-layer'
  const fabIcon = createIcon('music_note')
  fabIcon.classList.add('fab-icon')
  fabLayer.appendChild(fabIcon)
  root.appendChild(fabLayer)

  // ---- 独立浮动面板（挂载到 body，脱离胶囊 transform/overflow 限制） ----
  const panel = document.createElement('div')
  panel.className = 'scloud-music-panel'
  // 面板内容层（展开时淡入）
  const panelLayer = document.createElement('div')
  panelLayer.className = 'scloud-music-panel-layer'
  panel.appendChild(panelLayer)

  // ---- 可视化控制器 ----
  const visualizer = new VisualizerController()

  // ---- 状态 ----
  let panelOpen = false
  let lastPlaylist: MusicTrack[] | null = null
  let lastIndex = -2
  // 缓存按钮位置，收起时用作动画起点
  let lastBtnRect: DOMRect | null = null
  /** 面板当前与状态栏贴合的边（贴合侧直角化 + 展开后像素锚定） */

  /** 展开收尾（像素吸附 + 贴合边锚定）定时器 */
  let snapTimer: ReturnType<typeof setTimeout> | null = null

  // ---- 渲染上下文 ----
  const ctx: RenderContext = {
    panel,
    panelLayer,
    root,
    fabIcon,
    audio,
    visualizer,
    closePanel: () => closePanel(),
    colorExtractEnabled: localStorage.getItem('music-color-extract') === '1',
    currentCoverUrl: null,
    playIconEl: null,
    progSlider: null,
    curTimeEl: null,
    totalTimeEl: null,
    volIconBtn: null,
    volSlider: null,
    modeBtn: null,
    modeIconEl: null,
  }

  // ---- 展开 / 收缩（独立 fixed 面板，Dynamic Island 形变） ----

  /** closePanel 的移除面板定时器 — openPanel 时取消，防止快速重开被旧定时器移除 */
  let panelRemoveTimer: ReturnType<typeof setTimeout> | null = null

  /**
   * 展开目标几何。
   * 左/右停靠：面板竖向吸附到最近的内容区边框线（上或下，距屏幕边缘 edge-margin 处），
   * 始终同时贴合状态栏侧与边框线（共两条边），且不盖住屏幕边框。
   */
  function panelGeometry(r: DOMRect): { left: number; top: number; origin: string; panelH: number } {
    const panelH = Math.min(PANEL_H_MAX, window.innerHeight - 64)
    const { left, top, origin } = calcPanelPos(r, PANEL_W, panelH)
    return { left, top, origin, panelH }
  }

  /**
   * 展开/换边后统一收尾：像素吸附四边，再把贴合边越过状态栏边缘 1 物理像素。
   * 收尾必须放在吸附之后 — 吸附按设备像素网格 round，会把零间距贴合处
   * 重新算出 0.x 物理像素的缝，最后覆盖一次才能彻底贴合。
   */
  function settlePanel(): void {
    if (snapTimer) clearTimeout(snapTimer)
    snapTimer = setTimeout(() => {
      snapTimer = null
      if (!panelOpen || !panel.isConnected) return
      const btn = root.getBoundingClientRect()
      if (btn.width > 20) lastBtnRect = btn
      snapPanelEdges(panel)
      // 网格吸附会重新 round 出 0.xpx 的缝，最后把贴合边对齐到状态栏边缘
      snapPanelToTopbar(panel)
    }, PANEL_TRANSITION_MS + 30)
  }

  function openPanel(): void {
    panelOpen = true
    if (panelRemoveTimer) { clearTimeout(panelRemoveTimer); panelRemoveTimer = null }
    root.classList.add('expanded')
    root.removeAttribute('role')
    if (!panel.isConnected) getPanelLayer().appendChild(panel)
    const r = root.getBoundingClientRect()
    lastBtnRect = r
    // 定位基准取胶囊（root.parentElement）：音乐球嵌在胶囊内、上下各有内缩，
    // 直接用球自身 rect 会让面板压进状态栏（球底 44 + gap 8 = 52 < 状态栏底 56）；
    // 胶囊底边与外层内边距对齐（48 + 8 = 56），与上传/主题面板的贴边结果一致
    const g = panelGeometry((root.parentElement ?? root).getBoundingClientRect())
    const dot = calcDotPos(r)
    // 起始：32×32 圆点覆盖按钮位置
    panel.classList.remove('expanded')
    panel.style.right = ''
    // 暂停 transition 让起始位置瞬间生效，不产生滑动
    panel.style.transition = 'none'
    panel.style.left = `${snapToGrid(dot.left)}px`
    panel.style.top = `${snapToGrid(dot.top)}px`
    panel.style.width = `${BTN_SIZE}px`
    panel.style.height = `${BTN_SIZE}px`
    panel.style.transformOrigin = g.origin
    // 强制布局刷新，让起始位置写入渲染
    void panel.offsetHeight
    // 下一帧：恢复 transition，移动到目标位置 + 展开尺寸
    // 目标 left/top/width/height 全部吸附（height 用整数化值替代 CSS 的 calc(100vh) 小数）
    requestAnimationFrame(() => {
      panel.style.transition = ''
      panel.classList.add('expanded')
      panel.style.left = `${snapToGrid(g.left)}px`
      panel.style.top = `${snapToGrid(g.top)}px`
      panel.style.width = `${snapToGrid(PANEL_W)}px`
      panel.style.height = `${snapToGrid(g.panelH)}px`
    })
    renderPanel(ctx)
    registerActiveBall(panel)
    settlePanel()
  }

  /** 状态栏换边（拖动停靠）后，展开中的面板跟随重新贴合，避免留在旧方向留下空隙 */
  function repositionPanel(): void {
    if (!panelOpen || !panel.isConnected) return
    // 与 openPanel 同一基准：胶囊 rect（球嵌在胶囊内）
    const anchorOf = (): HTMLElement => root.parentElement ?? root
    const applyGeometry = (): void => {
      const g = panelGeometry(anchorOf().getBoundingClientRect())
      panel.style.transformOrigin = g.origin
      panel.style.left = `${snapToGrid(g.left)}px`
      panel.style.top = `${snapToGrid(g.top)}px`
      panel.style.width = `${snapToGrid(PANEL_W)}px`
      panel.style.height = `${snapToGrid(g.panelH)}px`
    }
    // 订阅是同步触发的：此刻状态栏仍在旧位置，且换边动画可能滞后若干帧才启动。
    // 仅靠"连续两帧位置不变"会被动画启动前的静止窗口误判成"已落位"（表现为面板
    // 留在旧方向的 clamp 边界）。故：逐帧跟随 + 最短跟随时长（覆盖启动延迟与动画
    // 时长）+ 退出后迟一步按终态校准兜底。
    const t0 = performance.now()
    /** 最短跟随时长：换边动画启动可能滞后几帧，必须覆盖该窗口 */
    const MIN_FOLLOW_MS = 450
    let prevKey = ''
    let stable = 0
    let frames = 0
    const step = (): void => {
      if (!panelOpen || !panel.isConnected) return
      const a = anchorOf().getBoundingClientRect()
      const key = `${Math.round(a.top)},${Math.round(a.left)},${Math.round(a.width)},${Math.round(a.height)}`
      applyGeometry()
      stable = key === prevKey ? stable + 1 : 0
      prevKey = key
      frames += 1
      const settled = stable >= 2 && performance.now() - t0 >= MIN_FOLLOW_MS
      if (settled || frames > 90) {
        // 再等一帧用最终布局校准一次，然后收尾
        requestAnimationFrame(() => {
          if (!panelOpen || !panel.isConnected) return
          applyGeometry()
          settlePanel()
        })
        // 兜底：锚点的最后一次布局可能晚于跟随窗口，迟一步按终态再校准对齐轴与贴合边
        setTimeout(() => {
          if (!panelOpen || !panel.isConnected) return
          applyGeometry()
          snapPanelToTopbar(panel)
        }, PANEL_TRANSITION_MS + 150)
        return
      }
      requestAnimationFrame(step)
    }
    requestAnimationFrame(step)
  }

  function closePanel(): void {
    panelOpen = false
    if (snapTimer) { clearTimeout(snapTimer); snapTimer = null }
    root.classList.remove('expanded')
    root.setAttribute('role', 'button')
    // 收缩回 32×32 圆点，并移回到按钮位置
    const r = lastBtnRect ?? root.getBoundingClientRect()
    const dot = calcDotPos(r)
    panel.classList.remove('expanded')
    panel.style.width = `${BTN_SIZE}px`
    panel.style.height = `${BTN_SIZE}px`
    panel.style.left = `${dot.left}px`
    panel.style.top = `${dot.top}px`
    // 动画结束后移除面板（圆点已回到按钮位置，无需保留在 DOM）
    panelRemoveTimer = setTimeout(() => {
      panelRemoveTimer = null
      panel.remove()
      panel.style.transition = ''
      panel.style.left = ''
      panel.style.top = ''
      panel.style.width = ''
      panel.style.height = ''
      panel.style.transformOrigin = ''
      // 重置取色主题
      resetTheme(panel)
      visualizer.stop()
    }, PANEL_TRANSITION_MS)
    unregisterActiveBall(panel)
  }

  // 点击按钮 → 切换展开/收起
  root.addEventListener('click', () => {
    if (panelOpen) closePanel()
    else openPanel()
  })

  // 键盘可访问：Enter / Space 激活
  root.addEventListener('keydown', (e: KeyboardEvent) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      e.stopPropagation()
      if (panelOpen) closePanel()
      else openPanel()
    }
  })

  // 点击外部关闭
  document.addEventListener('click', (e) => {
    if (!panelOpen) return
    // composedPath 穿透 shadow DOM，避免点击面板内 web 组件内部元素时误关
    const path = e.composedPath()
    if (!path.includes(root) && !path.includes(panel)) closePanel()
  })

  // 监听全局收起事件（互斥 / ESC）
  panel.addEventListener('ball-collapse', () => {
    if (panelOpen) closePanel()
  })
  root.addEventListener('ball-collapse', () => {
    if (panelOpen) closePanel()
  })

  // ---- MediaSession：系统媒体键 / 锁屏 / 通知中心控制 ----
  const mediaSession = navigator.mediaSession
  let lastMediaTrackId: string | null = null

  function updateMediaSession(): void {
    if (!mediaSession) return
    const track = music.currentTrack
    if (track && track.id !== lastMediaTrackId) {
      lastMediaTrackId = track.id
      try {
        mediaSession.metadata = new MediaMetadata({ title: track.name, artist: 'SCloud', album: '' })
      } catch { /* MediaMetadata 构造失败（老浏览器）→ 忽略 */ }
    } else if (!track && lastMediaTrackId !== null) {
      lastMediaTrackId = null
      mediaSession.metadata = null
    }
    mediaSession.playbackState = music.playing ? 'playing' : 'paused'
    const d = music.duration
    if (d > 0 && isFinite(d)) {
      try {
        mediaSession.setPositionState({
          duration: d,
          position: Math.max(0, Math.min(d, music.progress * d)),
          playbackRate: audio.playbackRate || 1,
        })
      } catch { /* 位置状态非法 → 忽略 */ }
    }
  }

  if (mediaSession) {
    mediaSession.setActionHandler('play', () => { if (!music.playing) music.toggle() })
    mediaSession.setActionHandler('pause', () => { if (music.playing) music.toggle() })
    mediaSession.setActionHandler('previoustrack', () => music.prev())
    mediaSession.setActionHandler('nexttrack', () => music.next())
    mediaSession.setActionHandler('seekto', (details) => {
      const target = details.seekTime
      if (target == null) return
      const dur = music.duration > 0 ? music.duration : (isFinite(audio.duration) ? audio.duration : 0)
      if (dur > 0) music.seek(target / dur)
    })
  }

  // ---- 订阅 store ----
  // 状态栏停靠方向变化 → 面板展开时跟随重新贴合（否则换边后面板仍停在旧方向的位置）
  let lastTopbarPos = ui.topbarPos
  uiStore.subscribe((s) => {
    if (s.topbarPos === lastTopbarPos) return
    lastTopbarPos = s.topbarPos
    repositionPanel()
  })

  musicStore.subscribe(() => {
    updateMediaSession()
    updateFab(ctx)
    if (!panelOpen) return
    const pl = music.playlist
    const idx = music.currentIndex
    if (pl !== lastPlaylist || idx !== lastIndex) {
      lastPlaylist = pl
      lastIndex = idx
      renderPanel(ctx)
    } else {
      updateDynamic(ctx)
    }
  })

  updateMediaSession()
  updateFab(ctx)
  return root
}
