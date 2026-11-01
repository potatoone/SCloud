/**
 * Desktop Wallpaper — 壁纸管理（内置壁纸 + Bing 每日壁纸 + 取色）。
 */
import { toast } from '@/components/ui'
import { ui, applyFullTheme, type Wallpaper, bingWallpaperIndex } from '@/stores/ui-store'
import { paletteFromSolidColor, loadWallpaperImage, regionLuminance } from '@/lib/wallpaper-color'
import type { ThemePreset } from '@/lib/theme'
import { get } from '@/lib/api/client'
import { t } from '@/stores/i18n-store'

/** Bing 壁纸信息 */
interface BingImage {
  url: string
  copyright: string
  date: string
}

/** Bing 壁纸列表（从后端缓存 API 获取） */
let bingImages: BingImage[] = []
let bingLoaded = false

/** 从后端 API 加载 Bing 壁纸列表（近 7 天） */
async function loadBingImages(): Promise<void> {
  if (bingLoaded) return
  try {
    const resp = await get<{ images: BingImage[] }>('/bing/wallpapers')
    if (resp?.images?.length) {
      bingImages = resp.images
      bingLoaded = true
    }
  } catch {
    // 后端不可用时不直连第三方图源：自托管/内网部署会把"谁在何时使用"泄露给
    // 外部站点（R8 P3-3）。保持列表为空 → setWallpaper 走 paintFallback 的纯色
    // 兜底，用户仍可选用内置纯色壁纸；不置 bingLoaded，后端恢复后下次切换自动重试。
    bingImages = []
  }
}

// ============================================================
// 内置纯色壁纸
// ============================================================

/** 内置纯色壁纸（编号 → 颜色值），替代原先的 /img/1.png、/img/2.png 图片 */
export const SOLID_WALLPAPERS: Record<'1' | '2', string> = {
  '1': '#6f7278', // 中灰（暗一点）
  '2': '#b9a9cc', // 淡紫色（暗一点）
}

/** 是否为纯色壁纸值（# 开头的颜色值，反之为图片 URL） */
export function isSolidColor(value: string): boolean {
  return value.startsWith('#')
}

/** 壁纸背景样式值：过渡层与底层用完全相同的写法，两层重合才能只做透明度过渡 */
function wallpaperBackground(value: string): string {
  if (isSolidColor(value)) return value
  return `url('${value}') center/cover no-repeat fixed`
}

/**
 * 预加载壁纸图片，返回是否可用于显示（超时/失败都视为不可用）。
 * 切换前先确认图片已解码，避免过渡淡入到一片空白。
 */
function preloadWallpaper(url: string, timeout = 10000): Promise<boolean> {
  return new Promise((resolve) => {
    const img = new Image()
    let settled = false
    const done = (ok: boolean) => {
      if (settled) return
      settled = true
      window.clearTimeout(timer)
      resolve(ok)
    }
    const timer = window.setTimeout(() => done(false), timeout)
    img.onload = () => done(true)
    img.onerror = () => done(false)
    img.src = url
  })
}

/**
 * 解析壁纸类型对应的背景值（纯色壁纸为颜色，Bing 壁纸为图片 URL）。
 * Bing 壁纸逐张预加载，加载失败的自动回退到下一张并把结果回写到状态。
 */
async function resolveWallpaperValue(type: Wallpaper): Promise<string> {
  if (type === '1' || type === '2') return SOLID_WALLPAPERS[type]

  await loadBingImages()
  const total = bingImages.length
  if (total === 0) return ''
  const from = bingWallpaperIndex(type)
  for (let i = 0; i < total; i++) {
    const idx = (from + i) % total
    const url = bingImages[idx]?.url
    if (!url || !(await preloadWallpaper(url))) continue
    if (i > 0) ui.setWallpaper(`bing:${idx}` as Wallpaper) // 回退生效，状态跟随实际显示的图
    return url
  }
  return ''
}

/** 当前壁纸图片对象（供逐图标区域采样）；纯色壁纸时为 null */
let wallpaperImg: HTMLImageElement | null = null

/** 解析 #RRGGBB 颜色的相对亮度（0-1），公式与 regionLuminance 一致 */
function hexLuminance(hex: string): number {
  const n = parseInt(hex.slice(1), 16)
  if (Number.isNaN(n)) return 0.5
  return (0.2126 * ((n >> 16) & 255) + 0.7152 * ((n >> 8) & 255) + 0.0722 * (n & 255)) / 255
}

/**
 * 图标在壁纸上的对比外观（写到 CSS 变量 / 内联样式）。
 *
 * 按壁纸区域亮度翻转深 / 浅盘，字形恒亮（白）天然可读；
 * 品牌彩图标按盘方向微调（深盘调亮 / 浅盘调暗）。
 * 文件名亮字 + 三层暗晕（压在壁纸上，不随盘变色）。
 */
interface IconLook {
  /** 徽章遮罩色（内联 background，沿用既有 0.3s 过渡） */
  plate: string
  /** 盘内单色字形 */
  glyph: string
  /** 盘是否为深色：品牌彩图标据此调亮/调暗 */
  darkPlate: boolean
  /** 文件名文字色（恒亮） */
  label: string
  /** 文件名光晕（三层暗晕） */
  halo: string
  /** 悬停底色（跟随壁纸明暗：亮壁纸用深色高亮、暗壁纸用亮色高亮） */
  hover: string
}

/** 盘不透明度随壁纸明暗，区间 [BADGE_ALPHA_MIN, BADGE_ALPHA_MAX] */
export const BADGE_ALPHA_MIN = 0.3
export const BADGE_ALPHA_MAX = 0.4
/** 盘面亮度拐点：高于此值视为亮壁纸 → 用深盘，低于 → 用浅盘 */
export const BADGE_FLIP_LUM = 0.6
/** 深盘 / 浅盘 RGB（磨砂玻璃质感，靠 alpha 透出壁纸）；深盘灰度降低、更浅 */
export const DARK_RGB = '96, 100, 108'
export const LIGHT_RGB = '245, 247, 250'
/** 品牌彩图标随盘方向微调：深盘调亮、浅盘调暗（幅度已减小，保留原色鲜艳度） */
export const TINT_LIGHTEN = 0.15
export const TINT_DARKEN = 0.04

/**
 * 完整外观：按壁纸区域亮度翻转深 / 浅盘，字形恒亮（白），
 * 文件名亮字 + 三层暗晕。深盘背景比原版亮一点点。
 */
export function iconLook(lum: number): IconLook {
  const light = lum > BADGE_FLIP_LUM
  const rgb = light ? DARK_RGB : LIGHT_RGB
  const alpha = light ? BADGE_ALPHA_MAX : BADGE_ALPHA_MIN
  return {
    plate: `rgba(${rgb}, ${alpha.toFixed(3)})`,
    glyph: 'rgba(255, 255, 255, 0.95)',
    darkPlate: light,
    label: 'rgba(255, 255, 255, 0.96)',
    halo: '0 1px 2px rgba(0, 0, 0, 0.95), 0 0 4px rgba(0, 0, 0, 0.8), 0 0 12px rgba(0, 0, 0, 0.45)',
    hover: light ? 'rgba(0, 0, 0, 0.12)' : 'rgba(255, 255, 255, 0.18)',
  }
}

/**
 * 文件类型图标的品牌色变量（_file-list.css 的 `--scloud-file-color-*`）。
 * `.file-icon--xxx { color: var(--scloud-file-color-xxx) }` 读的就是这些变量，
 * 所以在图标元素上**同名覆盖**即可逐图标改色，不需要为每种类型再写规则。
 */
export const FILE_TINTS = [
  'folder', 'image', 'video', 'audio', 'pdf', 'archive',
  'code', 'text', 'doc', 'sheet', 'slide', 'generic',
] as const

/** 品牌色基准值（`:root` 里是固定色，不随明暗主题变化，读一次即可） */
let baseTints: Map<string, string> | null = null
function fileTintBase(name: string): string {
  const read = (): Map<string, string> => {
    const cs = getComputedStyle(document.documentElement)
    const map = new Map<string, string>()
    for (const n of FILE_TINTS) {
      const v = cs.getPropertyValue(`--scloud-file-color-${n}`).trim()
      if (v) map.set(n, v)
    }
    return map
  }
  // 样式表还没生效时读到空值：不缓存，下次调用重试
  if (!baseTints || baseTints.size === 0) baseTints = read()
  return baseTints.get(name) ?? ''
}

/**
 * 品牌色随盘方向微调：深盘往白里调（在深玻璃上提亮）、浅盘往黑里调
 * （避免彩色被乳白盘冲淡）。22px 小图标不追 WCAG 级对比，
 * 靠"盘色 ↔ 图标色反向"拿感知对比，谁调反了测试会先红。
 */
export function adaptTint(hex: string, darkPlate: boolean): string {
  if (!/^#[0-9a-fA-F]{6}$/.test(hex)) return hex
  const n = parseInt(hex.slice(1), 16)
  const t = darkPlate ? TINT_LIGHTEN : -TINT_DARKEN
  const ch = (c: number): number => Math.round(t >= 0 ? c + (255 - c) * t : c * (1 + t))
  const r = ch((n >> 16) & 255)
  const g = ch((n >> 8) & 255)
  const b = ch(n & 255)
  return `#${((r << 16) | (g << 8) | b).toString(16).padStart(6, '0').toUpperCase()}`
}

/** 把外观写到图标的 CSS 变量上（盘仍走内联 background，保留既有过渡） */
function applyIconLook(icon: HTMLElement, look: IconLook): void {
  const img = icon.querySelector<HTMLElement>('.desktop-icon-img')
  if (img) img.style.background = look.plate
  icon.style.setProperty('--icon-glyph', look.glyph)
  icon.style.setProperty('--icon-label', look.label)
  icon.style.setProperty('--icon-halo', look.halo)
  icon.style.setProperty('--icon-hover', look.hover)
  for (const name of FILE_TINTS) {
    const base = fileTintBase(name)
    // 取不到基准值（样式未加载 / 测试环境）就不覆盖，回落到 :root 默认
    if (base) icon.style.setProperty(`--scloud-file-color-${name}`, adaptTint(base, look.darkPlate))
  }
}

/** 回到主题默认（无壁纸图 / 纯色兜底时） */
function clearIconLook(icon: HTMLElement): void {
  icon.querySelector<HTMLElement>('.desktop-icon-img')?.style.removeProperty('background')
  for (const key of ['--icon-glyph', '--icon-label', '--icon-halo', '--icon-hover']) {
    icon.style.removeProperty(key)
  }
  for (const name of FILE_TINTS) icon.style.removeProperty(`--scloud-file-color-${name}`)
}

/**
 * 逐图标采样其背后的壁纸区域亮度，按亮度定盘 / 字形 / 文件名配色。
 * 壁纸为 center/cover + fixed，按视口尺寸做 cover 映射反算图片坐标。
 */
export function refreshIconBackgrounds(): void {
  const icons = Array.from(document.querySelectorAll<HTMLElement>('.desktop-icon'))
  if (!wallpaperImg || icons.length === 0) {
    icons.forEach(clearIconLook)
    return
  }
  const vw = window.innerWidth
  const vh = window.innerHeight
  const iw = wallpaperImg.naturalWidth
  const ih = wallpaperImg.naturalHeight
  if (!iw || !ih) return
  const scale = Math.max(vw / iw, vh / ih)
  const offsetX = (vw - iw * scale) / 2
  const offsetY = (vh - ih * scale) / 2

  /** 视口矩形 → 该处壁纸的平均亮度（cover + fixed 映射） */
  const luminanceOf = (r: DOMRect): number => {
    const sw = Math.max(2, r.width / scale)
    const sh = Math.max(2, r.height / scale)
    const sx = (r.left + r.width / 2 - offsetX) / scale
    const sy = (r.top + r.height / 2 - offsetY) / scale
    return regionLuminance(wallpaperImg!, sx - sw / 2, sy - sh / 2, sw, sh)
  }

  for (const icon of icons) {
    const imgEl = icon.querySelector<HTMLElement>('.desktop-icon-img')
    if (!imgEl) continue
    // 亮度只影响徽章的遮挡强度；字形 / 文件名恒亮
    applyIconLook(icon, iconLook(luminanceOf(imgEl.getBoundingClientRect())))
  }
}

/** 加载壁纸图片并刷新逐图标配色；纯色壁纸按颜色亮度统一铺底 */
function updateIconTheme(value: string): void {
  if (isSolidColor(value)) {
    wallpaperImg = null
    const look = iconLook(hexLuminance(value))
    for (const el of document.querySelectorAll<HTMLElement>('.desktop-icon')) applyIconLook(el, look)
    return
  }
  loadWallpaperImage(value)
    .then((img) => {
      wallpaperImg = img
      refreshIconBackgrounds()
    })
    .catch(() => { wallpaperImg = null })
}

// ============================================================
// 壁纸切换过渡
//
// 背景图本身无法做 CSS 过渡，因此在壁纸元素上叠一层过渡层：
// 新壁纸先画在过渡层上淡入，动画结束后落到底层元素并复位过渡层。
// body 背景（shell 透明时从边框透出）用同样的策略单独处理。
// ============================================================

/** 过渡时长（毫秒），需与 _desktop.css 中过渡层的 transition 保持一致 */
const TRANSITION_MS = 1200

/** 元素上已落地（真正生效）的壁纸背景值（纯色或图片 URL） */
const appliedUrl = new WeakMap<HTMLElement, string>()
/** 元素最近一次请求的壁纸背景值（含过渡进行中的目标），用于合并重复请求 */
const requestedUrl = new WeakMap<HTMLElement, string>()
/** 元素的应用序号：解析壁纸期间又发生切换时，丢弃过期结果 */
const applySeq = new WeakMap<HTMLElement, number>()

/** 进行中的过渡状态 */
interface WallpaperTransition {
  layer: HTMLElement
  timer: number
  value: string
}
const transitions = new WeakMap<HTMLElement, WallpaperTransition>()

/** 把壁纸画到元素上（覆盖式设置，避免内联样式无限累积） */
function paintWallpaper(el: HTMLElement, value: string): void {
  el.style.background = wallpaperBackground(value)
  // 纯色壁纸直接落色；图片壁纸用主题色兜底（图片加载完成前先铺一层）
  el.style.backgroundColor = isSolidColor(value) ? value : 'var(--md-sys-color-inverse-surface)'
  appliedUrl.set(el, value)
}

/** 壁纸不可用时的纯色兜底 */
function paintFallback(el: HTMLElement): void {
  el.style.removeProperty('background')
  el.style.backgroundColor = 'var(--md-sys-color-inverse-surface)'
  appliedUrl.delete(el)
}

/** 是否允许播放过渡动画：跟随系统「减少动效」设置 */
function canAnimate(): boolean {
  return !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
}

/** 获取（或创建）过渡层：普通元素用绝对定位子层，body 用固定定位兄弟层 */
function getTransitionLayer(el: HTMLElement): HTMLElement {
  const cls = el === document.body ? 'scloud-body-wallpaper-transition' : 'desktop-wallpaper-transition'
  const layer = el.querySelector<HTMLElement>('.' + cls)
  if (layer) return layer
  const created = document.createElement('div')
  created.className = cls
  el.insertBefore(created, el.firstChild)
  return created
}

/** 结束过渡：新壁纸落到底层，过渡层复位隐藏（供下一次切换复用） */
function finishTransition(el: HTMLElement): void {
  const t = transitions.get(el)
  if (!t) return
  transitions.delete(el)
  window.clearTimeout(t.timer)
  paintWallpaper(el, t.value)
  // 先无动画地把圆形收回圆心并清背景，避免复原瞬间闪出底层
  t.layer.style.transition = 'none'
  t.layer.style.clipPath = 'circle(0% at 50% 50%)'
  t.layer.style.removeProperty('background')
  t.layer.style.removeProperty('background-color')
  void t.layer.offsetWidth
  t.layer.style.removeProperty('transition')
}

/**
 * 以淡入过渡的方式把壁纸切换到指定背景值（纯色或图片）。
 * 目标与当前一致时直接跳过，避免重复调用打断进行中的动画。
 */
async function crossFadeWallpaper(el: HTMLElement, value: string): Promise<void> {
  if (requestedUrl.get(el) === value) return
  requestedUrl.set(el, value)
  // 上一次过渡还没结束又来了新壁纸：先让旧过渡立即落地，避免多层叠加
  finishTransition(el)

  // 首次应用或用户要求减少动效：直接落地，不做淡入
  if (!appliedUrl.has(el) || !canAnimate()) {
    paintWallpaper(el, value)
    return
  }

  const layer = getTransitionLayer(el)
  paintWallpaper(layer, value)
  // 从一组固定候选点中随机取一个作为揭示圆心：四角 / 四边中点 / 中心 / 四个屏外角。
  // 位置明确且分布分散，避免起点总偏向中央；半径足够覆盖到对角
  const REVEAL_POINTS: ReadonlyArray<readonly [number, number]> = [
    [50, 0], [0, 50], [100, 50], [50, 100],
    [50, 50],
  ]
  const [cx, cy] = REVEAL_POINTS[Math.floor(Math.random() * REVEAL_POINTS.length)]
  // 关键：先关闭 transition 让「半径 0、圆心=随机点」的起点立即生效，
  // 否则上一轮复位留下的圆心(50% 50%)会被 clip-path 过渡插值，导致实际起点被拉回中间
  layer.style.transition = 'none'
  layer.style.clipPath = `circle(0% at ${cx}% ${cy}%)`
  void layer.offsetWidth // 强制重排，提交起点
  layer.style.transition = '' // 恢复 CSS 过渡（clip-path 1.2s ease）
  layer.style.clipPath = `circle(240% at ${cx}% ${cy}%)`

  const timer = window.setTimeout(() => finishTransition(el), TRANSITION_MS + 60)
  transitions.set(el, { layer, timer, value })
}

/** 按壁纸类型切换指定元素的壁纸（解析 → 淡入过渡） */
async function setWallpaper(el: HTMLElement, type: Wallpaper): Promise<void> {
  const seq = (applySeq.get(el) ?? 0) + 1
  applySeq.set(el, seq)
  const value = await resolveWallpaperValue(type)
  // 解析期间又发生了切换（或壁纸不可用）：丢弃过期结果
  if (applySeq.get(el) !== seq) return
  if (!value) { paintFallback(el); return }
  if (el !== document.body) updateIconTheme(value)
  await crossFadeWallpaper(el, value)
}

/** 根据壁纸类型应用壁纸（自动淡入过渡；首次应用直接落地） */
export function applyWallpaper(wp: HTMLElement, type: Wallpaper): void {
  void setWallpaper(wp, type)
}

/** 同 applyWallpaper，返回 Promise 供调用方等待壁纸切换完成 */
export function applyWallpaperAsync(wp: HTMLElement, type: Wallpaper): Promise<void> {
  return setWallpaper(wp, type)
}

/** 同步壁纸到 body 背景，让 shell 透明时边框区透出壁纸（同样走淡入过渡） */
export function syncWallpaperToBody(type: Wallpaper): void {
  void setWallpaper(document.body, type)
}

// ============================================================
// 壁纸模糊（桌面壁纸与锁屏 / 登录壁纸共用同一套实现）
//
// 一律用 filter: blur() 直接作用于壁纸元素，配合 transform: scale 放大，
// 把 filter 在元素边缘的"变淡区"推出视口。
// 不用 backdrop-filter 覆盖层：backdrop 的采样范围受覆盖层自身边界限制，
// 贴视口的顶部/底部缺样本会被 clamp，形成一条平坦色带（阴影线）。
// ============================================================

/** 模糊时同步提升饱和度，补偿模糊带来的"发灰"观感 */
const WALLPAPER_BLUR_SATURATE = 1.1

/**
 * 壁纸模糊的放大系数：模糊半径越大，边缘"变淡区"越宽，需要按比例放大推出视口。
 * 桌面壁纸与锁屏 / 登录壁纸共用同一口径，保证同一设置下三处观感一致。
 */
function wallpaperBlurScale(strength: number): number {
  const minSide = Math.min(window.innerWidth, window.innerHeight) || 900
  const need = strength * 2 + 24
  return 1 + (need * 2) / minSide
}

/** 当前壁纸模糊半径（px）：跟随「壁纸模糊强度」滑杆，模糊关闭时为 0 */
function wallpaperBlurRadius(): number {
  if (!ui.wallpaperBlur) return 0
  return Math.max(0, Math.min(100, ui.wallpaperBlurStrength))
}

/** 把壁纸模糊写到元素上（--wp-blur-filter / --wp-blur-scale，与 _desktop.css 一致） */
export function applyWallpaperBlur(wp?: HTMLElement): void {
  const el = wp ?? document.querySelector('.desktop-wallpaper') as HTMLElement
  if (!el) return

  // 查找或创建遮罩覆盖层（明暗遮罩在所有壁纸场景共用）
  let maskLayer = el.querySelector('.desktop-wallpaper-mask') as HTMLElement
  if (!maskLayer) {
    maskLayer = document.createElement('div')
    maskLayer.className = 'desktop-wallpaper-mask'
    el.appendChild(maskLayer)
  }

  // 模糊：强度为 0（开关关闭或滑杆拉到 0）时清掉变量，回落到 CSS 的无模糊默认值
  const strength = wallpaperBlurRadius()
  if (strength > 0) {
    el.style.setProperty('--wp-blur-filter', `blur(${strength}px) saturate(${WALLPAPER_BLUR_SATURATE})`)
    el.style.setProperty('--wp-blur-scale', wallpaperBlurScale(strength).toFixed(3))
  } else {
    el.style.removeProperty('--wp-blur-filter')
    el.style.removeProperty('--wp-blur-scale')
  }

  // 遮罩层：明暗控制（负=变暗，正=变亮，0=无遮罩）
  const mask = Math.max(-100, Math.min(100, ui.wallpaperMask))
  if (mask === 0) {
    maskLayer.classList.add('hidden')
    maskLayer.style.removeProperty('background')
  } else {
    maskLayer.classList.remove('hidden')
    if (mask < 0) {
      // 变暗：黑色半透明
      const a = (-mask) / 100 * 0.6
      maskLayer.style.background = `rgba(0, 0, 0, ${a.toFixed(3)})`
    } else {
      // 变亮：白色半透明
      const a = mask / 100 * 0.6
      maskLayer.style.background = `rgba(255, 255, 255, ${a.toFixed(3)})`
    }
  }
}

/** 从右键菜单设置壁纸 */
export function setWallpaperFromMenu(type: Wallpaper): void {
  ui.setWallpaper(type)
  const wp = document.querySelector('.desktop-wallpaper') as HTMLElement
  if (wp) applyWallpaper(wp, type)
  syncWallpaperToBody(type)
  toast({ message: t('desktop.wallpaperSwitched') })
}

/** 循环切换壁纸（内置 → Bing 每日 → 内置…） */
export function changeWallpaper(): void {
  const cur = ui.wallpaper
  if (cur === '1') {
    ui.setWallpaper('2')
  } else if (cur === '2') {
    ui.setWallpaper('bing:0' as Wallpaper)
  } else {
    ui.setWallpaper('1')
  }
  const wp = document.querySelector('.desktop-wallpaper') as HTMLElement
  if (wp) applyWallpaper(wp, ui.wallpaper)
  syncWallpaperToBody(ui.wallpaper)
  toast({ message: t('desktop.wallpaperChanged') })
}

/** 切换上一张/下一张 Bing 图片 */
export async function switchBingWallpaper(direction: 1 | -1): Promise<void> {
  const wp = document.querySelector('.desktop-wallpaper') as HTMLElement
  if (!wp) return
  await loadBingImages()
  const curIdx = bingWallpaperIndex(ui.wallpaper)
  const maxIdx = Math.max(0, bingImages.length - 1)
  const nextIdx = Math.max(0, Math.min(maxIdx, curIdx + direction))
  ui.setWallpaper(`bing:${nextIdx}` as Wallpaper)
  await applyWallpaperAsync(wp, ui.wallpaper)
  syncWallpaperToBody(ui.wallpaper)
  toast({ message: direction > 0 ? t('desktop.nextWallpaper') : t('desktop.prevWallpaper') })
}

/** 将配色应用到主题并提示完成 */
function applyExtractedPalette(palette: ThemePreset): void {
  ui.setUserPrimary(palette.primary)
  ui.setUserSecondary(palette.secondary)
  ui.setOverrideMode(true)
  applyFullTheme()
  toast({ message: t('desktop.extractColorDone', { primary: palette.primary, secondary: palette.secondary }) })
}

/** 从当前壁纸提取主色调，用比例加权调和算法生成主题配色并应用 */
export async function extractFromWallpaper(): Promise<void> {
  // 纯色壁纸：没有多色像素可加权，直接按色相匹配最接近的预制种子色
  if (ui.wallpaper === '1' || ui.wallpaper === '2') {
    applyExtractedPalette(paletteFromSolidColor(SOLID_WALLPAPERS[ui.wallpaper]))
    return
  }

  // Bing 壁纸为跨域图片，取色会污染 canvas 而无法采样，暂不支持
  toast({ message: t('desktop.bingColorNotSupported'), type: 'info' })
}
