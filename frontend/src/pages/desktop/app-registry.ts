/**
 * Desktop App Registry — 应用窗口注册表与导航拦截。
 */
import { router } from '@/core/router'
import { renderGuarded } from '@/core/lazy-page'
import { toast } from '@/components/ui'
import { windowManager } from '@/components/window-manager'
import { currentDesktopPath } from '@/lib/home-path'
import { encodePath, decodePath } from '@/lib/path'
import { t } from '@/stores/i18n-store'

export interface AppMeta {
  id: string
  /** 应用名的 i18n key（渲染时经 t() 翻译，模块加载时求值会锁死语言） */
  nameKey: string
  icon: string
  routePrefix: string
  width?: number
  height?: number
}

/** 应用显示名（每次调用实时翻译，跟随语言切换） */
export function appName(app: Pick<AppMeta, 'nameKey'>): string {
  return t(app.nameKey)
}

export const APP_REGISTRY: AppMeta[] = [
  { id: 'files',         nameKey: 'desktop.fileManager', icon: 'folder_open',  routePrefix: '/files',         width: 820, height: 560 },
  { id: 'admin',         nameKey: 'desktop.adminPanel',  icon: 'settings',     routePrefix: '/admin',         width: 900, height: 600 },
  { id: 'editor',        nameKey: 'desktop.editor',      icon: 'edit_note',    routePrefix: '/editor',        width: 720, height: 560 },
  { id: 'favorites',     nameKey: 'desktop.favorites',   icon: 'star',         routePrefix: '/favorites',     width: 640, height: 480 },
  { id: 'recent',        nameKey: 'desktop.recent',      icon: 'history',      routePrefix: '/recent',        width: 640, height: 480 },
  { id: 'trash',         nameKey: 'desktop.trash',       icon: 'delete',       routePrefix: '/trash',         width: 640, height: 480 },
  { id: 'shared',        nameKey: 'desktop.shared',      icon: 'share',        routePrefix: '/shared',        width: 640, height: 480 },
  { id: 'shared-by-me',  nameKey: 'desktop.sharedByMe', icon: 'folder_shared', routePrefix: '/shared-by-me', width: 640, height: 480 },
  { id: 'my-team-spaces', nameKey: 'desktop.myTeamSpaces', icon: 'folder_shared', routePrefix: '/my-team-spaces', width: 640, height: 480 },
  { id: 'granted',       nameKey: 'desktop.granted',     icon: 'inbox',         routePrefix: '/granted',      width: 640, height: 480 },
  { id: 'search',        nameKey: 'desktop.search',      icon: 'search',       routePrefix: '/search',        width: 640, height: 480 },
]

/** 桌面固定快捷方式 */
export const DESKTOP_SHORTCUTS: AppMeta[] = [
  { id: 'files', nameKey: 'desktop.fileManager', icon: 'folder_open', routePrefix: '/files', width: 820, height: 560 },
  { id: 'admin', nameKey: 'desktop.adminPanel',  icon: 'settings',    routePrefix: '/admin', width: 900, height: 600 },
]

/**
 * 获取桌面路径 `/home/<username>/desktop`。
 *
 * 用户态未就绪时返回 null 而不是 `/home/desktop`：后者是所有用户共享的父级
 * 目录，会把「新建文件夹 / 新建文档 / 粘贴 / 上传」落到别人（或无人）的空间里。
 * 调用方必须处理 null。
 */
export function getDesktopPath(): string | null {
  return currentDesktopPath()
}

function matchPrefix(pathname: string, prefix: string): boolean {
  return pathname === prefix || pathname.startsWith(prefix + '/')
}

export function findAppByPath(pathname: string): AppMeta | null {
  if (pathname === '/') return APP_REGISTRY[0]
  return APP_REGISTRY.find((a) => matchPrefix(pathname, a.routePrefix)) || null
}

/**
 * 窗口 id — 编辑器按文件路径一窗一文件（多个文件各自独立窗口、互不替换），
 * 其余应用单窗复用（同一应用再次打开时聚焦/切换内容）。
 */
export function windowIdFor(app: AppMeta, pathname: string): string {
  if (app.id !== 'editor') return app.id
  const filePath = pathname.startsWith(app.routePrefix)
    ? pathname.slice(app.routePrefix.length)
    : pathname
  return filePath && filePath !== '/' ? `${app.id}:${filePath}` : app.id
}

export function openAppWindow(app: AppMeta, path?: string) {
  // 调用方传入原始（未编码）路径；此处统一编码，避免 `?`/`#` 被 new URL
  // 当成 query/hash 截断（navigateInterceptor 会先 decodePath 再传入）。
  const fullPath = path ? encodePath(path) : app.routePrefix
  const match = router.matchRoute(fullPath)
  if (!match) { toast({ message: t('desktop.cannotOpen'), type: 'error' }); return }
  const pathname = new URL(fullPath, window.location.origin).pathname
  windowManager.open({
    id: windowIdFor(app, pathname),
    title: appName(app),
    icon: app.icon,
    width: app.width,
    height: app.height,
    // renderGuarded:与路由主路径共用"模块加载失败 → 一次性重载"的兜底
    render: async () =>
      (await renderGuarded(() => match.renderer(match.ctx))) ?? document.createElement('div'),
  })
}

export function navigateInterceptor(path: string): boolean {
  const match = router.matchRoute(path)
  if (!match) return false
  const pathname = new URL(path, window.location.origin).pathname
  const app = findAppByPath(pathname)
  if (!app) return false
  const winId = windowIdFor(app, pathname)
  if (windowManager.has(winId)) {
    // 编辑器：同一文件已开窗 → 只聚焦（不重建内容，避免丢失未保存修改）；
    // 其他应用：同一路径导航（如切换目录）需刷新内容。
    if (winId !== app.id) {
      windowManager.restore(winId)
      return true
    }
    // 用 renderWith（而非 updateContent）：既记录最新渲染工厂（供 refreshPage 重渲染），
    // 也在替换内容前回收上一份页面注册的副作用（拦截器/document 监听等）。
    const factory = async (): Promise<HTMLElement> =>
      (await renderGuarded(() => match.renderer(match.ctx))) ?? document.createElement('div')
    windowManager.renderWith(app.id, factory)
    windowManager.restore(app.id)
    return true
  }
  // 拦截器拿到的 path 已是编码形式（location.pathname），转回原始再交给
  // openAppWindow 编码，否则会双重编码、窗口 id 与文件页对不上。
  openAppWindow(app, decodePath(path))
  return true
}
