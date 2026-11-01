/**
 * 面板渲染 — 结构重建 + 轻量动态更新 + 收缩态外观。
 *
 * - `renderPanel`：完整重建面板 DOM（封面/控制/进度/播放列表），仅切歌或列表变化时调用
 * - `updateDynamic`：轻量更新图标/进度/音量（每次 store 变化且结构未变时调用）
 * - `updateFab`：更新收缩态 32px 按钮外观
 * - `createPlaylistItem`：创建播放列表项（序号/曲名/波形/移除按钮）
 * - `isSliderActive`：检测 md-slider 是否正在被用户交互
 *
 * 渲染上下文 `RenderContext` 封装了所有跨函数共享的状态和 DOM 引用，
 * 避免 render 函数闭包过深导致主文件膨胀。
 */
import '@/components/md'
import { createIcon, createIconButton, setIcon, iconHTML } from '@/components/md'
import { music, musicStore, type MusicTrack } from '@/stores/music-store'
import { t } from '@/stores/i18n-store'
import { filesApi } from '@/lib/api/files'

import { stripFileExt, fmtTime, modeIcon, modeLabel, nextMode, isDarkMode } from './helpers'
import { applyTheme, resetTheme, extractThemeFromUrl, autoHeadColor } from './theme'
import type { VisualizerController } from './visualizer'
import type { PanelCloseFn } from './types'

/** 面板展开后的固定尺寸 */
const PANEL_W = 320
const PANEL_H_MAX = 540

/** 渲染上下文：封装所有跨函数共享的状态和 DOM 引用 */
export interface RenderContext {
  /** 浮动面板根元素 */
  panel: HTMLElement
  /** 面板内容层（展开时淡入） */
  panelLayer: HTMLElement
  /** 收缩态按钮根元素 */
  root: HTMLElement
  /** 收缩态音符图标 */
  fabIcon: HTMLElement
  /** 隐藏的 audio 元素 */
  audio: HTMLAudioElement
  /** 可视化控制器 */
  visualizer: VisualizerController
  /** 关闭面板函数 */
  closePanel: PanelCloseFn

  // ---- 可变状态 ----
  /** 取色开关 */
  colorExtractEnabled: boolean
  /** 当前封面 object URL */
  currentCoverUrl: string | null

  // ---- 动态字段引用（renderPanel 时赋值） ----
  playIconEl: HTMLElement | null
  progSlider: (HTMLElement & { value: number }) | null
  curTimeEl: HTMLElement | null
  totalTimeEl: HTMLElement | null
  volIconBtn: HTMLElement | null
  volSlider: (HTMLElement & { value: number }) | null
  modeBtn: HTMLElement | null
  modeIconEl: HTMLElement | null
}

/** 渲染面板（结构重建，仅在播放列表/当前曲目变化时调用） */
export function renderPanel(ctx: RenderContext): void {
  const { panelLayer, panel, closePanel, visualizer, audio } = ctx
  panelLayer.innerHTML = ''

  const state = musicStore.get()
  const track = music.currentTrack

  // ---- 封面区（方形封面 + 头部 + 底部覆盖层） ----
  const coverArea = document.createElement('div')
  coverArea.className = 'scloud-music-cover-area'

  // 头部（标题 badge + 关闭按钮）浮于封面之上
  const head = document.createElement('div')
  head.className = 'scloud-music-head'

  // 标题作为取色 badge 按钮
  const headTitle = document.createElement('span')
  headTitle.className = 'scloud-music-head-title'
  headTitle.textContent = t('music.title')
  headTitle.setAttribute('role', 'button')
  headTitle.setAttribute('aria-label', t('music.colorExtract'))
  if (ctx.colorExtractEnabled) headTitle.classList.add('activated')
  headTitle.addEventListener('click', (e) => {
    e.stopPropagation()
    toggleColorExtraction(ctx)
  })
  head.appendChild(headTitle)

  const closeBtn = createIconButton('close', t('music.collapse'))
  closeBtn.addEventListener('click', (e) => { e.stopPropagation(); closePanel() })
  head.appendChild(closeBtn)
  coverArea.appendChild(head)

  if (!track) {
    // 空状态：头部回归正常流式布局
    head.classList.add('head-static')
    coverArea.className = ''
    coverArea.style.flexShrink = '0'
    const empty = document.createElement('div')
    empty.className = 'scloud-music-empty'
    empty.innerHTML = iconHTML('music_off') + '<p>' + t('music.empty') + '</p>' + '<small>' + t('music.emptyHint') + '</small>'
    const emptyIcon = empty.querySelector('.scloud-icon')
    if (emptyIcon) { emptyIcon.setAttribute('style', 'font-size:var(--scloud-icon-3xl);color:var(--music-on-surface-variant)') }
    panelLayer.appendChild(head)
    panelLayer.appendChild(empty)
    return
  }

  // 方形封面图片
  const coverImg = document.createElement('div')
  coverImg.className = 'scloud-music-cover-img no-cover'
  const coverIcon = createIcon('music_note')
  // 尺寸由 .scloud-music-cover-img.no-cover .scloud-icon 的 CSS 决定（72px），此处不再内联
  coverImg.appendChild(coverIcon)
  coverArea.appendChild(coverImg)

  // ---- 底部覆盖层（曲名 + 波形 + 控制 + 进度） ----
  const overlay = document.createElement('div')
  overlay.className = 'scloud-music-cover-overlay'

  // 曲名区
  const hero = document.createElement('div')
  hero.className = 'scloud-music-hero'

  const title = document.createElement('div')
  title.className = 'scloud-music-title'
  const displayName = stripFileExt(track.name)
  title.title = displayName
  const titleSpan = document.createElement('span')
  titleSpan.textContent = displayName
  title.appendChild(titleSpan)
  hero.appendChild(title)
  // 超长滚动：面板展开过渡结束后检测文字是否溢出
  // 面板展开有 0.3s 过渡，延迟 320ms 再检测 clientWidth
  setTimeout(() => {
    if (!title.isConnected) return
    // span 的 offsetWidth 是文字实际宽度，title.clientWidth 是可见区域
    const spanWidth = titleSpan.offsetWidth
    const visibleWidth = title.clientWidth
    if (spanWidth > visibleWidth + 2) {
      title.classList.add('scroll')
      // 滚动距离 = 文字超出可见区域的部分 + 一点缓冲
      const distance = spanWidth - visibleWidth + 20
      title.style.setProperty('--scroll-distance', `${distance}px`)
      // 滚动时长按文字长度比例
      const duration = Math.max(4, spanWidth / 30)
      title.style.setProperty('--scroll-duration', `${duration}s`)
    }
  }, 320)

  overlay.appendChild(hero)

  // 控制按钮区
  const ctrls = document.createElement('div')
  ctrls.className = 'scloud-music-ctrls'

  // 播放模式
  ctx.modeBtn = createIconButton(modeIcon(state.mode), modeLabel(state.mode))
  ctx.modeIconEl = ctx.modeBtn.querySelector('.scloud-icon')
  ctx.modeBtn.addEventListener('click', () => music.setMode(nextMode(music.mode)))
  ctrls.appendChild(ctx.modeBtn)

  // 上一首
  const prevBtn = createIconButton('skip_previous', t('music.prev'))
  prevBtn.addEventListener('click', () => music.prev())
  ctrls.appendChild(prevBtn)

  // 播放/暂停（中心突出按钮）
  const playBtn = createIconButton(state.playing ? 'pause' : 'play_arrow', t('music.playPause'))
  playBtn.classList.add('scloud-music-play-btn')
  ctx.playIconEl = playBtn.querySelector('.scloud-icon')
  playBtn.addEventListener('click', () => music.toggle())
  ctrls.appendChild(playBtn)

  // 下一首
  const nextBtn = createIconButton('skip_next', t('music.next'))
  nextBtn.addEventListener('click', () => music.next())
  ctrls.appendChild(nextBtn)

  // 音量静音切换
  ctx.volIconBtn = createIconButton(state.volume > 0 ? 'volume_up' : 'volume_off', t('music.muteToggle'))
  ctx.volIconBtn.addEventListener('click', () => {
    music.setVolume(music.volume > 0 ? 0 : 0.8)
  })
  ctrls.appendChild(ctx.volIconBtn)

  overlay.appendChild(ctrls)

  // 进度区（进度条 + 左右时间标签）
  const progArea = document.createElement('div')
  progArea.className = 'scloud-music-prog-area'

  ctx.curTimeEl = document.createElement('span')
  ctx.curTimeEl.textContent = fmtTime(state.progress * state.duration)
  progArea.appendChild(ctx.curTimeEl)

  ctx.progSlider = document.createElement('md-slider')
  queueMicrotask(() => { if (ctx.progSlider) ctx.progSlider.value = state.progress * 100 })
  ctx.progSlider.setAttribute('aria-label', t('music.progress'))
  ctx.progSlider.addEventListener('input', () => {
    if (ctx.progSlider && ctx.curTimeEl) {
      const ratio = ctx.progSlider.value / 100
      const d = musicStore.get().duration
      ctx.curTimeEl.textContent = fmtTime(ratio * d)
    }
  })
  ctx.progSlider.addEventListener('change', () => {
    if (ctx.progSlider) music.seek(ctx.progSlider.value / 100)
  })
  progArea.appendChild(ctx.progSlider)

  ctx.totalTimeEl = document.createElement('span')
  ctx.totalTimeEl.textContent = fmtTime(state.duration)
  progArea.appendChild(ctx.totalTimeEl)

  overlay.appendChild(progArea)

  coverArea.appendChild(overlay)
  panelLayer.appendChild(coverArea)

  // 释放旧封面 URL
  if (ctx.currentCoverUrl) {
    URL.revokeObjectURL(ctx.currentCoverUrl)
    ctx.currentCoverUrl = null
  }

  // 异步加载封面
  filesApi.thumbnail(track.path, 384).then((blob) => {
    if (!coverImg.isConnected) return
    if (blob.size <= 100) {
      // 无封面，禁用取色
      resetTheme(panel)
      return
    }
    const url = URL.createObjectURL(blob)
    ctx.currentCoverUrl = url
    coverImg.replaceChildren()
    coverImg.classList.remove('no-cover')
    coverArea.classList.remove('no-cover-bg')
    coverImg.style.background = `url('${url}') center/cover no-repeat`
    // 无论是否开启取色，都自动检测 head 反色
    autoHeadColor(panel, url)
    if (ctx.colorExtractEnabled) applyColorExtraction(ctx)
  }).catch(() => {
    // 无封面，禁用取色
    resetTheme(panel)
  })

  // 初始无封面状态标记
  coverArea.classList.add('no-cover-bg')

  // ---- 播放列表 ----
  const pl = document.createElement('div')
  pl.className = 'scloud-music-pl'

  // pl-head：标题左 + 音量条中 + 清除按钮右
  const plHead = document.createElement('div')
  plHead.className = 'scloud-music-pl-head'

  const plTitle = document.createElement('span')
  plTitle.className = 'scloud-music-pl-head-title'
  plTitle.textContent = t('music.playlist', { count: state.playlist.length })
  plTitle.setAttribute('role', 'button')
  plTitle.setAttribute('aria-label', t('music.title'))
  plTitle.style.cursor = 'pointer'
  plTitle.addEventListener('click', () => {
    // 点击标题滚动到当前播放歌曲
    const cur = pl.querySelector('.current') as HTMLElement | null
    if (cur) cur.scrollIntoView({ block: 'center', behavior: 'smooth' })
  })
  plHead.appendChild(plTitle)

  // 音量条嵌入 head 中间
  const plVol = document.createElement('div')
  plVol.className = 'scloud-music-pl-head-vol'
  plVol.appendChild(createIcon('volume_down'))
  ctx.volSlider = document.createElement('md-slider')
  queueMicrotask(() => { if (ctx.volSlider) ctx.volSlider.value = state.volume * 100 })
  ctx.volSlider.setAttribute('aria-label', t('music.volume'))
  ctx.volSlider.addEventListener('input', () => {
    if (ctx.volSlider) {
      const v = ctx.volSlider.value / 100
      music.setVolume(v)
    }
  })
  plVol.appendChild(ctx.volSlider)
  plHead.appendChild(plVol)

  const clearBtn = createIconButton('delete_bin_7', t('music.clearList'))
  clearBtn.addEventListener('click', () => music.clear())
  plHead.appendChild(clearBtn)
  pl.appendChild(plHead)

  const plList = document.createElement('div')
  plList.className = 'scloud-music-pl-list'
  state.playlist.forEach((tr, i) => {
    plList.appendChild(createPlaylistItem(tr, i, i === state.currentIndex, visualizer, audio))
  })
  pl.appendChild(plList)
  panelLayer.appendChild(pl)

  // 滚动到当前曲目
  const curItem = plList.querySelector('.current') as HTMLElement | null
  if (curItem) curItem.scrollIntoView({ block: 'nearest' })

  // 如果取色已启用，重新执行取色（切歌时封面变了）
  if (ctx.colorExtractEnabled && ctx.currentCoverUrl) {
    applyColorExtraction(ctx)
  }
}

/** 创建播放列表项 */
function createPlaylistItem(
  track: MusicTrack,
  index: number,
  current: boolean,
  visualizer: VisualizerController,
  audio: HTMLAudioElement,
): HTMLElement {
  const item = document.createElement('div')
  item.className = 'scloud-music-pl-item' + (current ? ' current' : '')
  item.dataset.index = String(index)

  // 状态区：当前播放 → 序号高亮，否则序号
  const stateIcon = document.createElement('div')
  stateIcon.className = 'pl-state'
  stateIcon.textContent = String(index + 1)
  item.appendChild(stateIcon)

  // 曲名
  const name = document.createElement('div')
  name.className = 'pl-name'
  name.textContent = stripFileExt(track.name)
  item.appendChild(name)

  // 当前播放 → 5 条波形柱条，紧挨叉号左边
  if (current) {
    const viz = document.createElement('div')
    viz.className = 'pl-viz'
    for (let i = 0; i < 5; i++) {
      const bar = document.createElement('div')
      bar.className = 'pl-viz-bar'
      viz.appendChild(bar)
    }
    item.appendChild(viz)
    // 启动该列表项的波形动画
    visualizer.startPlaylistVisualizer(viz, audio)
  }

  // 移除按钮
  const removeWrap = document.createElement('div')
  removeWrap.className = 'pl-remove'
  const removeBtn = createIconButton('close', t('music.remove'))
  removeBtn.style.fontSize = 'var(--scloud-icon-sm)'
  removeBtn.addEventListener('click', (e) => {
    e.stopPropagation()
    music.removeAt(index)
  })
  removeWrap.appendChild(removeBtn)
  item.appendChild(removeWrap)

  item.addEventListener('click', () => music.play(track))
  return item
}

/** 轻量更新（每次 store 变化且结构未变时调用，廉价） */
export function updateDynamic(ctx: RenderContext): void {
  const state = musicStore.get()
  // 播放/暂停图标
  if (ctx.playIconEl) setIcon(ctx.playIconEl, state.playing ? 'pause' : 'play_arrow')
  // 进度 — 拖动中不强制覆写 value，避免与用户交互冲突
  if (ctx.progSlider) {
    if (!isSliderActive(ctx.progSlider)) {
      ctx.progSlider.value = state.progress * 100
    }
  }
  if (ctx.curTimeEl) ctx.curTimeEl.textContent = fmtTime(state.progress * state.duration)
  if (ctx.totalTimeEl) ctx.totalTimeEl.textContent = fmtTime(state.duration)
  // 音量
  if (ctx.volSlider) {
    if (!isSliderActive(ctx.volSlider)) {
      ctx.volSlider.value = state.volume * 100
    }
  }
  if (ctx.volIconBtn) {
    const ic = ctx.volIconBtn.querySelector('.scloud-icon') as HTMLElement | null
    if (ic) setIcon(ic, state.volume > 0 ? 'volume_up' : 'volume_off')
  }
  // 播放模式
  if (ctx.modeIconEl) setIcon(ctx.modeIconEl, modeIcon(state.mode))
  if (ctx.modeBtn) ctx.modeBtn.setAttribute('aria-label', modeLabel(state.mode))
}

/** 检测 md-slider 是否正在被用户交互（拖动/聚焦） */
function isSliderActive(slider: HTMLElement): boolean {
  // md-slider 拖动时会设置 :focus-within；hover 用于排除鼠标悬停但未拖动的情况
  // 只有 focus-within 才代表真正的拖动/键盘交互状态
  return slider.matches(':focus-within')
}

/** 更新收缩态外观 */
export function updateFab(ctx: RenderContext): void {
  const track = music.currentTrack
  const playing = music.playing
  const { root, fabIcon } = ctx
  root.classList.toggle('has-track', !!track)
  root.classList.toggle('playing', !!track && playing)
  setIcon(fabIcon, 'music_note')
  // setIcon 会覆盖 className，需重新追加 fab-icon 类
  fabIcon.classList.add('fab-icon')
}

// ---- 取色控制 ----

/** 执行取色：从当前封面 URL 提取主题并应用到面板 */
async function applyColorExtraction(ctx: RenderContext): Promise<void> {
  if (!ctx.colorExtractEnabled || !ctx.currentCoverUrl) return
  const dark = isDarkMode()
  const theme = await extractThemeFromUrl(ctx.currentCoverUrl, dark)
  if (!theme || !ctx.panel.isConnected) return
  applyTheme(ctx.panel, theme)
}

/** 切换取色开关 */
export function toggleColorExtraction(ctx: RenderContext): void {
  ctx.colorExtractEnabled = !ctx.colorExtractEnabled
  // 持久化到 localStorage，刷新后恢复
  localStorage.setItem('music-color-extract', ctx.colorExtractEnabled ? '1' : '0')
  // 更新标题 badge 的激活态
  const titleEl = ctx.panelLayer.querySelector('.scloud-music-head-title')
  if (titleEl) titleEl.classList.toggle('activated', ctx.colorExtractEnabled)
  if (ctx.colorExtractEnabled) {
    applyColorExtraction(ctx)
  } else {
    resetTheme(ctx.panel)
    // 关闭取色后仍需 head 自动反色
    if (ctx.currentCoverUrl) autoHeadColor(ctx.panel, ctx.currentCoverUrl)
  }
}

// 面板尺寸常量导出（供 openPanel/closePanel 使用）
export { PANEL_W, PANEL_H_MAX }
