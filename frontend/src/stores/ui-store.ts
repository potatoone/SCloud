import { createPersistedStore, type Store } from '@/core/store'
import type { Theme } from '@/lib/constants'
import { STORAGE_KEYS, DESKTOP_UNPINNABLE_APPS } from '@/lib/constants'
import { applyDynamicColors, DEFAULT_SEED } from '@/lib/theme'

// 重导出预制色板与工具，供 UI 层使用
export { PRESET_COLORS, type ThemePreset, findClosestPreset } from '@/lib/theme'

/** 壁纸类型：内置壁纸编号 | Bing 每日一图 (bing:<index>) */
export type Wallpaper = '1' | '2' | 'bing' | `bing:${number}`

/** 判断壁纸 ID 是否为 Bing 类型（含 'bing' 和 'bing:0' 等格式） */
export function isBingWallpaper(w: Wallpaper): boolean {
  return w === 'bing' || w.startsWith('bing:')
}

/** 从 Bing 壁纸 ID 中提取索引，'bing' 或 'bing:0' → 0 */
export function bingWallpaperIndex(w: Wallpaper): number {
  if (w === 'bing') return 0
  const n = parseInt(w.slice(5), 10)
  return isNaN(n) ? 0 : n
}

interface UIState {
  sidebarCollapsed: boolean
  theme: Theme
  viewMode: 'list' | 'grid'
  /** 用户自定义主色（覆盖全局，空=用全局） */
  userPrimary: string
  /** 用户自定义强调色（空=用全局） */
  userSecondary: string
  /** 用户是否覆盖主题模式 */
  overrideMode: boolean
  /** 框架模式开关（true=框架模式有边距，false=沉浸模式全屏，默认 true=框架模式） */
  topbarBg: boolean
  /** 模糊效果开关 */
  topbarBlur: boolean
  /** 状态栏停靠方向 */
  topbarPos: 'top' | 'bottom' | 'left' | 'right'
  /** 桌面壁纸选择 */
  wallpaper: Wallpaper
  /** 壁纸模糊开关 */
  wallpaperBlur: boolean
  /** 壁纸模糊强度（0~100，映射 backdrop-filter blur px 值，默认 16） */
  wallpaperBlurStrength: number
  /** 壁纸遮罩明暗（-100~100，负值=变暗、正值=变亮，0=无遮罩，默认 0） */
  wallpaperMask: number
  /** 桌面图标自动排列（true=铺满无空洞、拖拽改顺序；false=手动网格、可拖到任意格子） */
  iconAutoArrange: boolean
  /** 手动网格模式下各图标的格子（图标 key → 列优先格子序号），随用户配置持久化 */
  iconCells: Record<string, number>
  /** 是否显示隐藏文件（以 . 开头的文件/目录） */
  showHidden: boolean
  /** 用户自定义自动锁屏时间（分钟，0=不自动锁屏，-1=跟随系统默认） */
  autoLockMinutes: number
  /**
   * 用户自建的桌面快捷方式（应用 id 列表）。
   * 桌面每次都是按「/desktop 目录 + 固定快捷方式」重建的，自建项必须持久化，
   * 否则刷新后 createDesktopShortcut 出来的图标会丢。
   */
  desktopShortcuts: string[]
  /**
   * 被用户从桌面移除的**固定**快捷方式（文件管理 / 管理后台，应用 id 列表）。
   * 固定项由 loadDesktop 常驻渲染，"移除"即记入此表跳过渲染；
   * 之后可在「创建快捷方式」里重新加回（从本表删除）。
   */
  hiddenDesktopShortcuts: string[]
}

export const uiStore: Store<UIState> = createPersistedStore<UIState>(
  STORAGE_KEYS.theme.replace(':theme', ':ui'),
  {
    sidebarCollapsed: false,
    theme: 'light',
    viewMode: 'list',
    userPrimary: '',
    userSecondary: '',
    overrideMode: false,
    topbarBg: true,
    topbarBlur: false,
    topbarPos: 'top',
    wallpaper: 'bing:0',
    wallpaperBlur: false,
    wallpaperBlurStrength: 16,
    wallpaperMask: 0,
    iconAutoArrange: false,
    iconCells: {},
    showHidden: false,
    autoLockMinutes: -1,
    desktopShortcuts: [],
    hiddenDesktopShortcuts: [],
  },
)

/**
 * 一次性迁移：清掉早期版本固定在桌面上的「编辑器」快捷方式。
 *
 * 桌面图标 = /desktop 目录条目 + DESKTOP_SHORTCUTS + 本表的自建项，自建项持久化
 * 在 localStorage，只从默认列表里删是删不掉的（会继续渲染）。产品已判定该快捷
 * 方式无用，这里从持久化列表中移除；APP_REGISTRY 里的 editor 应用本身保留，仍可
 * 从启动器打开。过滤幂等，清空后重复执行无副作用。
 */
uiStore.set((s) => {
  const kept = s.desktopShortcuts.filter((id) => !DESKTOP_UNPINNABLE_APPS.includes(id))
  return kept.length === s.desktopShortcuts.length ? {} : { desktopShortcuts: kept }
})

/** 便捷方法 */
export const ui = {
  get sidebarCollapsed() { return uiStore.get().sidebarCollapsed },
  get theme() { return uiStore.get().theme },
  get viewMode() { return uiStore.get().viewMode },
  get userPrimary() { return uiStore.get().userPrimary },
  get userSecondary() { return uiStore.get().userSecondary },
  get overrideMode() { return uiStore.get().overrideMode },
  toggleSidebar() { uiStore.set((s) => ({ sidebarCollapsed: !s.sidebarCollapsed })) },
  setSidebarCollapsed(v: boolean) { uiStore.set({ sidebarCollapsed: v }) },
  setTheme(theme: Theme) { uiStore.set({ theme }) },
  toggleTheme() { uiStore.set((s) => ({ theme: s.theme === 'light' ? 'dark' : 'light' })) },
  setViewMode(mode: 'list' | 'grid') { uiStore.set({ viewMode: mode }) },
  setUserPrimary(c: string) { uiStore.set({ userPrimary: c }) },
  setUserSecondary(c: string) { uiStore.set({ userSecondary: c }) },
  setOverrideMode(v: boolean) { uiStore.set({ overrideMode: v }) },
  get topbarBg() { return uiStore.get().topbarBg },
  toggleTopbarBg() { uiStore.set((s) => ({ topbarBg: !s.topbarBg })) },
  get topbarBlur() { return uiStore.get().topbarBlur },
  toggleTopbarBlur() { uiStore.set((s) => ({ topbarBlur: !s.topbarBlur })) },
  get topbarPos() { return uiStore.get().topbarPos },
  setTopbarPos(pos: 'top' | 'bottom' | 'left' | 'right') { uiStore.set({ topbarPos: pos }) },
  get wallpaper() { return uiStore.get().wallpaper },
  setWallpaper(w: Wallpaper) { uiStore.set({ wallpaper: w }) },
  get wallpaperBlur() { return uiStore.get().wallpaperBlur },
  setWallpaperBlur(v: boolean) { uiStore.set({ wallpaperBlur: v }) },
  get wallpaperBlurStrength() { return uiStore.get().wallpaperBlurStrength },
  setWallpaperBlurStrength(v: number) { uiStore.set({ wallpaperBlurStrength: v }) },
  get wallpaperMask() { return uiStore.get().wallpaperMask },
  setWallpaperMask(v: number) { uiStore.set({ wallpaperMask: v }) },
  get iconAutoArrange() { return uiStore.get().iconAutoArrange },
  setIconAutoArrange(v: boolean) { uiStore.set({ iconAutoArrange: v }) },
  get iconCells() { return uiStore.get().iconCells },
  setIconCells(cells: Record<string, number>) { uiStore.set({ iconCells: { ...cells } }) },
  get showHidden() { return uiStore.get().showHidden },
  setShowHidden(v: boolean) { uiStore.set({ showHidden: v }) },
  toggleShowHidden() { uiStore.set((s) => ({ showHidden: !s.showHidden })) },
  get autoLockMinutes() { return uiStore.get().autoLockMinutes },
  setAutoLockMinutes(v: number) { uiStore.set({ autoLockMinutes: v }) },
  get desktopShortcuts() { return uiStore.get().desktopShortcuts },
  setDesktopShortcuts(ids: string[]) { uiStore.set({ desktopShortcuts: [...ids] }) },
  get hiddenDesktopShortcuts() { return uiStore.get().hiddenDesktopShortcuts },
  setHiddenDesktopShortcuts(ids: string[]) { uiStore.set({ hiddenDesktopShortcuts: [...ids] }) },
}

/**
 * 全局主题配置（从后端 sc_settings 加载）。
 */
let globalTheme: {
  mode: string
  primary: string
  secondary: string
  logoUrl: string
  brandName: string
} = { mode: 'light', primary: '', secondary: '', logoUrl: '', brandName: 'SCloud' }

/** 设置全局主题（由 initApp 调用） */
export function setGlobalTheme(mode: string, primary: string, secondary: string, logoUrl?: string, brandName?: string) {
  globalTheme = { mode, primary, secondary, logoUrl: logoUrl || '', brandName: brandName || 'SCloud' }
  applyFullTheme()
}

/** 获取全局品牌信息 */
export function getGlobalBrand() {
  return { logoUrl: globalTheme.logoUrl, brandName: globalTheme.brandName }
}

/**
 * 仅切换 light/dark 类（快速切换，不涉及自定义色）。
 */
export function applyTheme(theme: Theme) {
  document.documentElement.classList.toggle('dark', theme === 'dark')
}

/**
 * 完整主题应用（合并全局 + 用户覆盖）。
 *
 * 优先级：用户覆盖 > 全局设置 > Material 默认（紫罗兰种子色）
 * 色彩引擎：Google DynamicScheme（HCT 色彩空间，实时生成完整 M3 色阶）
 */
export function applyFullTheme() {
  // 1. 主题模式
  const theme: Theme = ui.overrideMode ? ui.theme : (globalTheme.mode === 'dark' ? 'dark' : 'light')
  uiStore.set({ theme })
  const root = document.documentElement
  root.classList.toggle('dark', theme === 'dark')

  // 2. 清除之前的自定义色
  clearCustomColors(root)

  // 3. DynamicScheme 生成色阶（用户覆盖 > 全局 > 默认种子色）
  const seed = ui.userPrimary || globalTheme.primary || DEFAULT_SEED
  applyDynamicColors(root, seed, theme)
}

/** 清除所有自定义 M3 色彩变量 */
function clearCustomColors(root: HTMLElement) {
  const keys = [
    'primary', 'on-primary', 'primary-container', 'on-primary-container',
    'primary-fixed', 'primary-fixed-dim', 'on-primary-fixed', 'on-primary-fixed-variant',
    'secondary', 'on-secondary', 'secondary-container', 'on-secondary-container',
    'secondary-fixed', 'secondary-fixed-dim', 'on-secondary-fixed', 'on-secondary-fixed-variant',
    'tertiary', 'on-tertiary', 'tertiary-container', 'on-tertiary-container',
    'tertiary-fixed', 'tertiary-fixed-dim', 'on-tertiary-fixed', 'on-tertiary-fixed-variant',
    'error', 'on-error', 'error-container', 'on-error-container',
    'background', 'on-background',
    'surface', 'on-surface', 'surface-dim', 'surface-bright',
    'surface-container-lowest', 'surface-container-low', 'surface-container',
    'surface-container-high', 'surface-container-highest',
    'surface-variant', 'on-surface-variant',
    'outline', 'outline-variant',
    'inverse-surface', 'inverse-on-surface', 'inverse-primary',
    'shadow', 'scrim',
  ]
  for (const k of keys) {
    root.style.removeProperty(`--md-sys-color-${k}`)
  }
}
