/**
 * 主题面板 — 从顶部状态栏弹出的主题快捷设置。
 *
 * 结构策略：面板内容只构建一次（含 Bing 壁纸的异步加载），
 * 状态变化时通过 syncSelection() 局部更新选中态，避免全量重渲染。
 */
import '@/components/md'
import { createIcon, createChip, createDivider } from '@/components/md'
import { ui, applyFullTheme, PRESET_COLORS, type Wallpaper } from '@/stores/ui-store'
import { toast } from '@/components/ui'
import { get } from '@/lib/api/client'
import { getPanelLayer } from '@/lib/panel-layer'
import { t } from '@/stores/i18n-store'
import { SOLID_WALLPAPERS, isSolidColor } from '@/lib/wallpaper'
import { notifyPanelOpen, registerPanelMutex, hidePanelAnimated, cancelPanelHide } from './topbar/panel-manager'

const BUILTIN_WALLPAPERS: { id: Wallpaper; nameKey: string; color: string }[] = [
  { id: '1', nameKey: 'theme.wallpaper1', color: SOLID_WALLPAPERS['1'] },
  { id: '2', nameKey: 'theme.wallpaper2', color: SOLID_WALLPAPERS['2'] },
]

/** Bing 壁纸缓存（模块级，主题面板打开时已加载则复用） */
let bingWallpaperCache: { url: string; copyright: string; date: string }[] | null = null

/** 沉浸模式/模糊样式应用到 topbar 与 shell（与原逻辑一致） */
function applyStyleClasses() {
  const tb = document.querySelector('.scloud-topbar')
  if (tb) {
    tb.classList.toggle('scloud-topbar--bg', ui.topbarBg)
    tb.classList.toggle('scloud-topbar--blur', ui.topbarBlur)
  }
  const shell = tb?.parentElement
  if (shell) {
    shell.classList.toggle('scloud-framed', ui.topbarBg)
    shell.classList.toggle('scloud-blur', ui.topbarBlur)
  }
  // 同步到 html 元素，供全局模糊选择器 :root.scloud-blur 使用
  document.documentElement.classList.toggle('scloud-blur', ui.topbarBlur)
}

export function createThemePanel(): { btn: HTMLElement; panel: HTMLElement } {
  const btn = document.createElement('md-icon-button')
  btn.setAttribute('aria-label', t('theme.title'))
  btn.title = t('theme.title')
  btn.appendChild(createIcon('palette'))

  const panel = document.createElement('div')
  panel.className = 'scloud-theme-panel hidden'

  buildPanel(panel)

  // 和 app-menu 完全一致：函数内 append 到 body
  getPanelLayer().appendChild(panel)

  // 用 timeout 防止点击按钮的事件冒泡到 document 后立即关闭面板
  let justToggled = false

  /** 定位面板：跟随状态栏停靠方向，设置 max-height 确保不超出屏幕 */
  function positionPanel() {
    const capsule = btn.parentElement
    const rect = (capsule || btn).getBoundingClientRect()
    const panelWidth = 280
    const pos = document.documentElement.dataset.topbarPos || 'top'
    const margin = 8
    // 坐标吸附到设备像素网格：非整数 DPR（Windows 125%/150% 缩放）下，
    // 整数 CSS px 仍可能落在半个物理像素上，与状态栏贴合处出现 0.xpx 细缝
    const dpr = window.devicePixelRatio || 1
    const snap = (v: number): number => Math.round(v * dpr) / dpr
    // 贴合边朝贴合方向外扩 1 物理像素，盖住状态栏/边框线边缘的抗锯齿
    // （与 app-menu 的「+ margin - 1」同一手法，按 DPR 精确到 1 物理像素）
    const cover = 1 / dpr
    const R = snap(rect.right)
    // 贴合基准取状态栏实际矩形：原来用「胶囊底边 + margin」间接推算状态栏边缘，
    // 依赖「胶囊底边 = 状态栏底边 - 8」的等式，状态栏厚度/胶囊内边距微差时即留缝
    const barRect = document.querySelector('.scloud-topbar')?.getBoundingClientRect()
    const barLeft = barRect ? snap(barRect.left) : snap(rect.left) - margin
    const barRight = barRect ? snap(barRect.right) : R + margin
    const barTop = barRect ? snap(barRect.top) : snap(rect.top) - margin
    const barBottom = barRect ? snap(barRect.bottom) : snap(rect.bottom) + margin
    if (pos === 'left' || pos === 'right') {
      // 竖排：面板底边贴着内容区边框的底端（状态栏背景底端减去边框宽度）。
      // 贴合边直接用 bottom 锚定（top+fit-content 高度是分数，会累积误差）
      const edge = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--scloud-edge-margin')) || 8
      const frameBottom = snap(barBottom - edge)
      const sideLeft = pos === 'left'
      // 竖排时面板与状态栏是零间距贴合：原 R + margin 里的 margin 是
      // 「胶囊到状态栏内边距」的抵消量，不是视觉间距。这里直接用状态栏实际边缘，
      // 并越过 cover 盖住其边缘抗锯齿
      panel.style.left = sideLeft
        ? `${barRight - cover}px`
        : `${Math.max(8, barLeft + cover - panelWidth)}px`
      panel.style.top = ''
      // 底边越过内容区边框线 cover，盖住边框线抗锯齿
      panel.style.bottom = `${snap(window.innerHeight - frameBottom) - cover}px`
      // 缩放起点对准贴合的底边 + 贴状态栏侧（与用户面板一致）
      panel.style.transformOrigin = sideLeft ? 'left bottom' : 'right bottom'
    } else if (pos === 'bottom') {
      // 底部停靠：面板向上弹出（右对齐胶囊段），底边越过状态栏顶缘 cover
      panel.style.top = ''
      panel.style.bottom = `${snap(window.innerHeight - barTop) - cover}px`
      panel.style.left = `${Math.max(8, R - panelWidth)}px`
      panel.style.transformOrigin = 'bottom right'
    } else {
      panel.style.left = `${Math.max(8, R - panelWidth)}px`
      // 顶边越过状态栏底缘 cover（原为 B + margin，间接推算）
      panel.style.top = `${barBottom - cover}px`
      panel.style.bottom = ''
      panel.style.transformOrigin = 'top right'
    }
  }

  /** 面板可见（含正在播放收起动画） */
  function isPanelVisible(): boolean {
    return !panel.classList.contains('hidden') || panel.classList.contains('closing')
  }

  btn.addEventListener('click', (e) => {
    e.stopPropagation()
    btn.blur()
    justToggled = true
    if (isPanelVisible()) {
      hidePanelAnimated(panel)
    } else {
      // 重开时取消进行中的收起动画，避免旧定时器把面板藏起来
      cancelPanelHide(panel)
      panel.classList.remove('hidden')
      positionPanel()
      // 通知其他面板关闭
      notifyPanelOpen(panel)
    }
    setTimeout(() => { justToggled = false }, 0)
  })

  document.addEventListener('click', (e) => {
    if (justToggled) return
    // 用 composedPath 兼容 shadow DOM
    const path = e.composedPath()
    if (path.includes(panel) || path.includes(btn)) return
    hidePanelAnimated(panel)
  })

  // 窗口大小变化时重新定位
  window.addEventListener('resize', () => {
    if (!panel.classList.contains('hidden')) positionPanel()
  })

  // 互斥：其他面板打开时关闭自身
  registerPanelMutex(
    () => hidePanelAnimated(panel),
    (source) => source === panel,
  )

  return { btn, panel }
}

// ============================================================
// 面板构建（一次性）
// ============================================================
function buildPanel(panel: HTMLElement): void {
  panel.appendChild(buildModeSection())
  panel.appendChild(createDivider())
  panel.appendChild(buildColorSection())
  panel.appendChild(createDivider())
  panel.appendChild(buildEffectsSection())
  panel.appendChild(createDivider())
  panel.appendChild(buildWallpaperSection())
}

// ============================================================
// 日夜模式（md-outlined-segmented-button-set — 官方 Material Web）
// 连体分段按钮，noCheckmark，选中后用 primary 色填充
// ============================================================
function buildModeSection(): HTMLElement {
  const section = document.createElement('div')
  section.className = 'scloud-theme-section'

  const label = document.createElement('div')
  label.className = 'scloud-theme-label'
  label.textContent = t('theme.mode')
  section.appendChild(label)

  const set = document.createElement('md-outlined-segmented-button-set')
  set.className = 'scloud-theme-mode-set'

  const modes: { mode: 'light' | 'dark' | 'follow'; label: string; icon: string }[] = [
    { mode: 'light', label: t('theme.lightShort'), icon: 'light_mode' },
    { mode: 'dark', label: t('theme.darkShort'), icon: 'dark_mode' },
    { mode: 'follow', label: t('theme.follow'), icon: 'sync' },
  ]

  for (const m of modes) {
    const sb = document.createElement('md-outlined-segmented-button')
    sb.dataset.mode = m.mode
    // 无对勾，选中后保持原图标不变
    ;(sb as unknown as { noCheckmark: boolean }).noCheckmark = true
    sb.setAttribute('label', m.label)
    const isActive = m.mode === 'follow' ? !ui.overrideMode : (ui.overrideMode && ui.theme === m.mode)
    ;(sb as unknown as { selected: boolean }).selected = isActive
    const ic = createIcon(m.icon)
    ic.slot = 'icon'
    sb.appendChild(ic)
    sb.addEventListener('click', () => {
      if (m.mode === 'follow') {
        ui.setOverrideMode(false)
      } else {
        ui.setOverrideMode(true)
        ui.setTheme(m.mode)
      }
      applyFullTheme()
      syncModeSection(set)
    })
    set.appendChild(sb)
  }

  section.appendChild(set)
  return section
}

/** 根据当前主题状态同步分段按钮的选中态（单选） */
function syncModeSection(set: HTMLElement): void {
  for (const sb of set.querySelectorAll<HTMLElement>('md-outlined-segmented-button')) {
    const mode = sb.dataset.mode as 'light' | 'dark' | 'follow'
    const isActive = mode === 'follow' ? !ui.overrideMode : (ui.overrideMode && ui.theme === mode);
    (sb as unknown as { selected: boolean }).selected = isActive
  }
}

// ============================================================
// 主题色
// ============================================================
function buildColorSection(): HTMLElement {
  const section = document.createElement('div')
  section.className = 'scloud-theme-section'

  const label = document.createElement('div')
  label.className = 'scloud-theme-label'
  label.textContent = t('theme.color')
  section.appendChild(label)

  const grid = document.createElement('div')
  grid.className = 'scloud-theme-color-grid'

  for (const preset of PRESET_COLORS) {
    const swatch = document.createElement('div')
    swatch.className = 'scloud-theme-color-swatch'
    swatch.title = t(preset.nameKey)
    // 选中态按 key 比对而非按 title 比对：title 是随语言变化的文案，
    // 用它做标识会导致切换语言后选中态判定失效。
    swatch.dataset.presetKey = preset.nameKey
    swatch.setAttribute('role', 'button')
    swatch.tabIndex = 0
    swatch.style.background = `linear-gradient(135deg, ${preset.primary} 50%, ${preset.secondary} 50%)`

    // MD3 色板选中态：check 图标叠加 + ripple 触感
    const ripple = document.createElement('md-ripple')
    swatch.appendChild(ripple)
    const check = createIcon('check')
    check.classList.add('scloud-theme-color-check')
    swatch.appendChild(check)

    const pick = () => {
      ui.setUserPrimary(preset.primary)
      ui.setUserSecondary(preset.secondary)
      applyFullTheme()
      syncColorSection(grid)
      toast({ message: t('theme.colorSwitched', { name: t(preset.nameKey) }) })
    }
    swatch.addEventListener('click', pick)
    swatch.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault()
        pick()
      }
    })
    grid.appendChild(swatch)
  }

  section.appendChild(grid)
  syncColorSection(grid)
  return section
}

function syncColorSection(grid: HTMLElement): void {
  const active = activePresetKey()
  for (const swatch of grid.querySelectorAll<HTMLElement>('.scloud-theme-color-swatch')) {
    swatch.classList.toggle('active', swatch.dataset.presetKey === active)
  }
}

/** 当前生效色板的 nameKey（无匹配时为 ''） */
function activePresetKey(): string {
  for (const preset of PRESET_COLORS) {
    if (ui.userPrimary === preset.primary && ui.userSecondary === preset.secondary) return preset.nameKey
  }
  return ''
}

/** 壁纸区是否展开（模块级记忆，会话内保持） */
let wallpaperExpanded = false

// ============================================================
// 壁纸（可折叠：标题行 + 可展开正文，避免面板过长）
// 内含壁纸网格 + 操作按钮 + 模糊强度/遮罩明暗滑块
// ============================================================
function buildWallpaperSection(): HTMLElement {
  const section = document.createElement('div')
  // collapsible：无 gap（折叠后的 0 高正文仍会占一个 gap 位，导致标题下多一条缝）
  section.className = 'scloud-theme-section scloud-theme-section--collapsible'

  // 折叠标题行：与其它分区标签同款样式，右侧小图标按钮负责展开/收起
  const header = document.createElement('div')
  header.className = 'scloud-theme-collapse-header'

  const headerSpan = document.createElement('span')
  headerSpan.className = 'scloud-theme-label'
  headerSpan.textContent = t('theme.wallpaper')
  header.appendChild(headerSpan)

  const chevronBtn = document.createElement('md-icon-button')
  chevronBtn.className = 'scloud-theme-collapse-toggle'
  chevronBtn.setAttribute('aria-label', t('theme.wallpaper'))
  const chevron = createIcon('expand_more')
  chevron.classList.add('scloud-theme-collapse-chevron')
  chevronBtn.appendChild(chevron)
  header.appendChild(chevronBtn)

  // 可折叠正文
  const body = document.createElement('div')
  body.className = 'scloud-theme-collapse-body'
  const bodyInner = document.createElement('div')
  bodyInner.className = 'scloud-theme-collapse-inner'
  body.appendChild(bodyInner)

  /** 展开动画结束后放开裁剪（hover 背景/描边可穿透）的定时器 */
  let clipTimer: ReturnType<typeof setTimeout> | null = null
  const syncCollapse = () => {
    body.classList.toggle('expanded', wallpaperExpanded)
    if (clipTimer) { clearTimeout(clipTimer); clipTimer = null }
    if (!wallpaperExpanded) {
      // 收起时立即恢复裁剪，避免收起动画期间内容溢出
      body.classList.remove('clip-done')
    } else if (!body.isConnected) {
      // 面板首次构建即处于展开态（会话内记忆）：无过渡动画，直接放开裁剪
      body.classList.add('clip-done')
    } else {
      // 高度延伸过渡（0.28s）结束后再放开裁剪，动画期间保持平滑揭示
      clipTimer = setTimeout(() => {
        clipTimer = null
        if (wallpaperExpanded) body.classList.add('clip-done')
      }, 300)
    }
    header.setAttribute('aria-expanded', String(wallpaperExpanded))
  }
  header.addEventListener('click', (e) => {
    // 图标按钮有自己的处理器，避免双触发
    if ((e.target as HTMLElement).closest('.scloud-theme-collapse-toggle')) return
    wallpaperExpanded = !wallpaperExpanded
    syncCollapse()
  })
  chevronBtn.addEventListener('click', () => {
    wallpaperExpanded = !wallpaperExpanded
    syncCollapse()
  })
  syncCollapse()

  section.appendChild(header)
  section.appendChild(body)

  const grid = document.createElement('div')
  grid.className = 'scloud-theme-wallpaper-grid'
  bodyInner.appendChild(grid)

  // 内置壁纸
  for (const wp of BUILTIN_WALLPAPERS) {
    grid.appendChild(createWallpaperThumb(wp.id, t(wp.nameKey), wp.color))
  }

  // Bing 壁纸（异步加载，只构建一次，缓存后复用）
  if (bingWallpaperCache) {
    appendBingThumbs(grid)
  } else {
    const placeholder = document.createElement('div')
    placeholder.className = 'scloud-theme-wallpaper-loading'
    const progress = document.createElement('md-circular-progress')
    progress.setAttribute('indeterminate', '')
    progress.style.setProperty('--md-circular-progress-size', '24px')
    placeholder.appendChild(progress)
    grid.appendChild(placeholder)

    loadBingWallpapers().then(() => {
      if (!placeholder.isConnected) return
      placeholder.remove()
      appendBingThumbs(grid)
      syncWallpaperSection(grid)
    }).catch(() => {
      if (!placeholder.isConnected) return
      placeholder.remove()
      const err = document.createElement('div')
      err.className = 'scloud-theme-wallpaper-error'
      const errText = document.createElement('span')
      errText.textContent = t('theme.bingError')
      err.appendChild(errText)
      const retry = createChip(t('theme.bingRetry'))
      retry.style.setProperty('--md-assist-chip-label-text-size', '12px')
      retry.addEventListener('click', () => {
        bingWallpaperCache = null
        err.remove()
        // 重建加载占位并重试
        const retryGrid = grid
        const p = document.createElement('div')
        p.className = 'scloud-theme-wallpaper-loading'
        const pg = document.createElement('md-circular-progress')
        pg.setAttribute('indeterminate', '')
        retryGrid.appendChild(p)
        loadBingWallpapers().then(() => {
          if (!p.isConnected) return
          p.remove()
          appendBingThumbs(retryGrid)
          syncWallpaperSection(retryGrid)
        }).catch(() => { p.remove(); retryGrid.appendChild(err) })
      })
      err.appendChild(retry)
      grid.appendChild(err)
    })
  }

  // 操作按钮行：循环切换 + 从壁纸取色（MD3 assist chip）
  const actions = document.createElement('div')
  actions.className = 'scloud-theme-wallpaper-actions'

  const shuffleChip = createChip(t('theme.shuffle'))
  const shuffleIcon = createIcon('shuffle')
  shuffleIcon.slot = 'icon'
  shuffleChip.appendChild(shuffleIcon)
  shuffleChip.addEventListener('click', () => {
    // 通过事件通知桌面页执行循环切换，避免跨层导入
    window.dispatchEvent(new CustomEvent('scloud-wallpaper-shuffle'))
  })
  actions.appendChild(shuffleChip)

  const extractChip = createChip(t('theme.extractColor'))
  const extractIcon = createIcon('palette')
  extractIcon.slot = 'icon'
  extractChip.appendChild(extractIcon)
  extractChip.addEventListener('click', () => {
    // 通过事件通知桌面页执行取色
    window.dispatchEvent(new CustomEvent('scloud-wallpaper-extract'))
  })
  actions.appendChild(extractChip)

  bodyInner.appendChild(actions)

  syncWallpaperSection(grid)
  return section
}

/** 将缓存的 Bing 壁纸缩略图追加到网格 */
function appendBingThumbs(grid: HTMLElement): void {
  if (!bingWallpaperCache) return
  for (let i = 0; i < bingWallpaperCache.length; i++) {
    const img = bingWallpaperCache[i]
    const name = img.date
      ? `${img.date.slice(4, 6)}/${img.date.slice(6, 8)}`
      : `Bing ${i + 1}`
    const thumb = createWallpaperThumb(
      `bing:${i}` as Wallpaper,
      name,
      img.url,
      img.copyright,
    )
    // 缩略图使用低分辨率参数
    const thumbUrl = img.url.replace(/_\d+x\d+\.jpg/i, '_400x240.jpg')
    const thumbDiv = thumb.querySelector('.scloud-theme-wallpaper-thumb') as HTMLElement
    if (thumbDiv) {
      thumbDiv.style.background = `url('${thumbUrl}') center/cover no-repeat`
    }
    grid.appendChild(thumb)
  }
}

/** 根据当前壁纸状态同步缩略图选中态 */
function syncWallpaperSection(grid: HTMLElement): void {
  for (const item of grid.querySelectorAll<HTMLElement>('.scloud-theme-wallpaper-item')) {
    item.classList.toggle('active', item.dataset.wallpaper === ui.wallpaper)
  }
}

function createWallpaperThumb(id: Wallpaper, name: string, bg: string, info?: string): HTMLElement {
  const item = document.createElement('div')
  item.className = 'scloud-theme-wallpaper-item'
  item.dataset.wallpaper = id
  item.setAttribute('role', 'button')
  item.tabIndex = 0
  // 无障碍 / 键盘聚焦时给出原生提示，作为悬停浮层之外的兜底
  if (info) item.title = info

  const thumb = document.createElement('div')
  thumb.className = 'scloud-theme-wallpaper-thumb'
  if (bg) {
    // 纯色壁纸（# 开头）直接铺色，图片壁纸铺 URL
    thumb.style.background = isSolidColor(bg) ? bg : `url('${bg}') center/cover no-repeat`
  } else {
    // 无值时用渐变占位
    thumb.style.background = 'linear-gradient(135deg, #4a90d9, #7b68ee, #f093fb)'
  }
  thumb.appendChild(document.createElement('md-ripple'))
  // MD3 选中态：check 图标叠加
  const check = createIcon('check_circle')
  check.classList.add('scloud-theme-wallpaper-check')
  thumb.appendChild(check)
  item.appendChild(thumb)

  const span = document.createElement('span')
  span.textContent = name
  item.appendChild(span)

  const pick = () => {
    if (ui.wallpaper === id) return
    ui.setWallpaper(id)
    // 通知桌面页更新壁纸
    window.dispatchEvent(new CustomEvent('scloud-wallpaper-change'))
    const grid = item.parentElement
    if (grid) syncWallpaperSection(grid)
    toast({ message: t('theme.wallpaperSwitched', { name }) })
  }
  item.addEventListener('click', pick)
  item.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      pick()
    }
  })

  return item
}

/** 加载 Bing 壁纸列表（从后端缓存 API） */
async function loadBingWallpapers(): Promise<void> {
  if (bingWallpaperCache) return
  try {
    const resp = await get<{ images: { url: string; copyright: string; date: string }[] }>('/bing/wallpapers')
    if (resp?.images?.length) {
      bingWallpaperCache = resp.images
    } else {
      throw new Error('empty')
    }
  } catch {
    // 保持缓存为 null，调用方展示错误 + 重试
    throw new Error('load failed')
  }
}

// ============================================================
// 效果（沉浸模式 / 模糊效果 / 壁纸模糊）— 直接展开不折叠
// ============================================================
function buildEffectsSection(): HTMLElement {
  const section = document.createElement('div')
  section.className = 'scloud-theme-section'

  const label = document.createElement('div')
  label.className = 'scloud-theme-label'
  label.textContent = t('theme.effects')
  section.appendChild(label)

  const list = document.createElement('div')
  list.className = 'scloud-theme-effect-list'

  // 反向：沉浸开启 = 框架关闭
  list.appendChild(buildEffectListItem(t('theme.immersive'), 'fullscreen',
    () => !ui.topbarBg,
    () => {
      ui.toggleTopbarBg()
      applyStyleClasses()
    }))
  list.appendChild(buildEffectListItem(t('theme.blurEffect'), 'water_drop',
    () => ui.topbarBlur,
    () => {
      ui.toggleTopbarBlur()
      applyStyleClasses()
    }))
  list.appendChild(buildEffectListItem(t('theme.wallpaperBlur'), 'image',
    () => ui.wallpaperBlur,
    () => {
      ui.setWallpaperBlur(!ui.wallpaperBlur)
      // 通知桌面页应用/移除模糊
      window.dispatchEvent(new CustomEvent('scloud-wallpaper-blur-change'))
    }))

  section.appendChild(list)

  // 壁纸模糊强度滑块（常驻：未开启模糊时也可先行预设强度，开启后生效）
  const blurStrengthRow = buildSliderRow(
    t('theme.wallpaperBlurStrength'),
    () => ui.wallpaperBlurStrength,
    (v) => {
      ui.setWallpaperBlurStrength(v)
      window.dispatchEvent(new CustomEvent('scloud-wallpaper-blur-change'))
    },
    0, 100, 1,
    16, // 默认值
  )
  section.appendChild(blurStrengthRow)

  // 壁纸遮罩明暗滑块（-100~100，负=变暗，正=变亮，0=无遮罩）
  const maskRow = buildSliderRow(
    t('theme.wallpaperMask'),
    () => ui.wallpaperMask,
    (v) => {
      ui.setWallpaperMask(v)
      window.dispatchEvent(new CustomEvent('scloud-wallpaper-blur-change'))
    },
    -100, 100, 1,
    0, // 默认值
  )
  section.appendChild(maskRow)

  return section
}

/** 构建一行滑块设置：标签 + md-slider + 重置按钮 */
function buildSliderRow(
  labelText: string,
  getValue: () => number,
  onChange: (v: number) => void,
  min: number,
  max: number,
  step: number,
  defaultValue: number,
): HTMLElement {
  const row = document.createElement('div')
  row.className = 'scloud-theme-slider-row'

  const label = document.createElement('span')
  label.className = 'scloud-theme-effect-label'
  label.textContent = labelText
  row.appendChild(label)

  const slider = document.createElement('md-slider') as HTMLElement & {
    value: number
    min: number
    max: number
    step: number
    labeled: boolean
  }
  slider.min = min
  slider.max = max
  slider.step = step
  slider.value = getValue()
  slider.labeled = true
  slider.setAttribute('aria-label', labelText)
  slider.classList.add('flex-1')
  // input 事件实时预览，change 事件提交
  slider.addEventListener('input', () => {
    onChange(slider.value)
  })
  slider.addEventListener('change', () => {
    onChange(slider.value)
  })
  row.appendChild(slider)

  // 重置按钮：恢复默认值
  const resetBtn = document.createElement('md-icon-button')
  resetBtn.className = 'scloud-theme-slider-reset'
  resetBtn.setAttribute('aria-label', t('common.reset'))
  resetBtn.title = t('common.reset')
  resetBtn.appendChild(createIcon('restart_alt'))
  resetBtn.addEventListener('click', (e) => {
    e.stopPropagation()
    slider.value = defaultValue
    onChange(defaultValue)
    resetBtn.blur()
  })
  row.appendChild(resetBtn)

  return row
}

/** 构建一行效果开关：图标 + 标签 + md-switch（紧凑行，点击整行切换） */
function buildEffectListItem(
  labelText: string,
  icon: string,
  isSelected: () => boolean,
  onChange: () => void,
): HTMLElement {
  const row = document.createElement('div')
  row.className = 'scloud-theme-effect-row'

  const ripple = document.createElement('md-ripple')
  row.appendChild(ripple)

  const ic = createIcon(icon)
  ic.classList.add('scloud-theme-effect-icon')
  row.appendChild(ic)

  const label = document.createElement('span')
  label.className = 'scloud-theme-effect-label'
  label.textContent = labelText
  row.appendChild(label)

  const sw = document.createElement('md-switch')
  sw.selected = isSelected()
  sw.addEventListener('click', (e) => {
    // 阻止冒泡到整行，避免双重切换
    e.stopPropagation()
    onChange()
    sw.selected = isSelected()
  })
  row.appendChild(sw)

  // 点击整行也能切换（与 MD3 设置列表行为一致）
  row.addEventListener('click', () => {
    onChange()
    sw.selected = isSelected()
  })

  return row
}
