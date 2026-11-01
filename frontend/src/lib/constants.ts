/** 应用名称 */
export const APP_NAME = 'SCloud'

/** API 基础路径 */
export const API_BASE = '/api/v1'

/** 路由路径 */
export const ROUTES = {
  login: '/login',
  register: '/register',
  home: '/',
  files: '/files',
  favorites: '/favorites',
  recent: '/recent',
  trash: '/trash',
  shared: '/shared',
  sharedByMe: '/shared-by-me',
  myTeamSpaces: '/my-team-spaces',
  granted: '/granted',
  search: '/search',
  desktop: '/desktop',
  preview: '/preview',
  editor: '/editor',
  admin: '/admin',
  lockscreen: '/lockscreen',
} as const

/** 主题 */
export type Theme = 'light' | 'dark'

/** 视图模式 */
export type ViewMode = 'list' | 'grid'

/** 排序字段 */
export type SortKey = 'name' | 'size' | 'time'

/** 排序方向 */
export type SortDir = 'asc' | 'desc'

/**
 * 排序选项（用于 UI 渲染）。
 * label 是 i18n key 而非文案：渲染层经 t() 翻译，语言切换即时生效。
 */
export const SORT_OPTIONS: { key: SortKey; label: string }[] = [
  { key: 'name', label: 'file.sortName' },
  { key: 'size', label: 'file.sortSize' },
  { key: 'time', label: 'file.sortTime' },
]

/**
 * 公开路径（无需认证）。
 * 单一来源：client.ts 的 401 处理与 main.ts 的路由守卫共用，
 * 两份列表一旦漂移会导致锁屏/setup 页被 401 处理器踢穿。
 * '/oauth/' 与 '/share/' 为前缀匹配（子路径均公开）。
 */
export const PUBLIC_PATHS = [
  ROUTES.login,
  ROUTES.register,
  '/oauth/',
  '/share/',
  ROUTES.lockscreen,
  '/setup',
] as const

/** 判断路径是否为公开页面（前缀匹配） */
export function isPublicPath(path: string): boolean {
  return PUBLIC_PATHS.some((p) => path.startsWith(p))
}

/** localStorage 键名 */
export const STORAGE_KEYS = {
  sidebarCollapsed: 'scloud:sidebar-collapsed',
  theme: 'scloud:theme',
  wallpaper: 'scloud:desktop-wallpaper',
  widgets: 'scloud:desktop-widgets',
} as const

/** 上传相关常量 */
export const UPLOAD = {
  /** 分片大小（5MB） */
  chunkSize: 5 * 1024 * 1024,
  /** 最大重试次数 */
  maxRetries: 3,
  /** 重试基础延迟（ms） */
  retryDelay: 1000,
  /** 最大并发上传数 */
  maxConcurrency: 3,
} as const

/** 不允许固定到桌面的应用 id（应用本身保留，仍可从启动器/路由打开） */
export const DESKTOP_UNPINNABLE_APPS: readonly string[] = ['editor']
