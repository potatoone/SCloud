/**
 * App Menu — 应用注册表、导航配置、应用菜单弹出层。
 */
import { createIcon } from '@/components/md'
import { router } from '@/core/router'
import { renderGuarded } from '@/core/lazy-page'
import { auth } from '@/stores/auth-store'
import { ROUTES } from '@/lib/constants'
import { encodePath } from '@/lib/path'
import { safeHttpUrl } from '@/lib/safe-url'
import { getPanelLayer } from '@/lib/panel-layer'
import { toast } from '@/components/ui'
import { windowManager } from '@/components/window-manager'
import { apps as appsStore } from '@/stores/app-store'
import { t } from '@/stores/i18n-store'
import { notifyPanelOpen, registerPanelMutex, hidePanelAnimated, cancelPanelHide } from './panel-manager'

/** 导航项 */
export interface NavItem {
  href: string
  label: string
  icon: string
}

/** 应用元数据 */
export interface AppMeta {
  id: string
  name: string
  icon: string
  routePrefix: string
  width?: number
  height?: number
}

/** 应用注册表 */
export const APP_REGISTRY: AppMeta[] = [
  { id: 'files', name: 'nav.files', icon: 'folder_open', routePrefix: '/files', width: 820, height: 560 },
  { id: 'search', name: 'nav.search', icon: 'search', routePrefix: '/search', width: 640, height: 480 },
  { id: 'desktop', name: 'nav.desktop', icon: 'desktop_windows', routePrefix: '/desktop', width: 800, height: 600 },
]

/** 主导航 */
export const mainNav: NavItem[] = [
  { href: '/desktop', label: 'nav.desktop', icon: 'desktop_windows' },
  { href: ROUTES.files, label: 'nav.files', icon: 'folder_open' },
  { href: ROUTES.search, label: 'nav.search', icon: 'search' },
  { href: ROUTES.favorites, label: 'nav.favorites', icon: 'star' },
  { href: ROUTES.recent, label: 'nav.recent', icon: 'history' },
  { href: ROUTES.trash, label: 'nav.trash', icon: 'delete' },
  { href: ROUTES.shared, label: 'nav.shared', icon: 'share' },
  { href: ROUTES.sharedByMe, label: 'nav.sharedByMe', icon: 'folder_shared' },
  { href: ROUTES.myTeamSpaces, label: 'nav.myTeamSpaces', icon: 'groups' },
  { href: ROUTES.granted, label: 'nav.granted', icon: 'inbox' },
]

/** 管理员导航 */
export const adminNav: NavItem[] = [
  { href: ROUTES.admin, label: 'nav.admin', icon: 'settings' },
]

/** 快速启动项 */
export const quickLaunch: NavItem[] = [
  { href: ROUTES.files, label: 'nav.files', icon: 'folder_open' },
  { href: ROUTES.search, label: 'nav.search', icon: 'search' },
]

/** 根据路径查找应用 */
export function findAppByPath(pathname: string): AppMeta | null {
  if (pathname === '/') return APP_REGISTRY[0]
  return APP_REGISTRY.find((a) => pathname === a.routePrefix || pathname.startsWith(a.routePrefix + '/')) || null
}

/** 打开应用窗口 */
export function openAppWindow(app: AppMeta, path?: string) {
  // 与 app-registry 的 openAppWindow 保持同一编码口径：原始路径在此统一 encode，
  // 避免 `?`/`#` 被 new URL 当成 query/hash 截断。
  const fullPath = path ? encodePath(path) : app.routePrefix
  const match = router.matchRoute(fullPath)
  if (!match) { toast({ message: t('appMenu.cannotOpen'), type: 'error' }); return }
  windowManager.open({
    id: app.id,
    title: t(app.name),
    icon: app.icon,
    width: app.width,
    height: app.height,
    // renderGuarded:与路由主路径共用"模块加载失败 → 一次性重载"的兜底
    render: async () =>
      (await renderGuarded(() => match.renderer(match.ctx))) ?? document.createElement('div'),
  })
}

/** 创建应用菜单按钮 + 弹出层 */
export function createAppMenuButton(): { button: HTMLElement; rerender: () => void } {
  const button = document.createElement('md-icon-button')
  button.setAttribute('aria-label', t('appMenu.label'))
  button.appendChild(createIcon('apps'))

  const appMenu = document.createElement('div')
  appMenu.className = 'scloud-app-menu hidden'

  function renderAppMenu() {
    appMenu.innerHTML = ''
    const grid = document.createElement('div')
    grid.className = 'scloud-app-menu-grid'

    for (const item of mainNav) {
      const appItem = document.createElement('div')
      appItem.className = 'scloud-app-menu-item'
      appItem.addEventListener('click', () => {
        router.navigate(item.href)
        appMenu.classList.add('hidden')
      })

      const iconWrap = document.createElement('div')
      iconWrap.className = 'scloud-app-menu-icon'
      const ic = createIcon(item.icon)
      iconWrap.appendChild(ic)
      appItem.appendChild(iconWrap)

      const label = document.createElement('span')
      label.textContent = t(item.label)
      appItem.appendChild(label)

      grid.appendChild(appItem)
    }

    // 管理员入口
    if (auth.isAdmin()) {
      for (const item of adminNav) {
        const appItem = document.createElement('div')
        appItem.className = 'scloud-app-menu-item'
        appItem.addEventListener('click', () => {
          router.navigate(item.href)
          appMenu.classList.add('hidden')
        })

        const iconWrap = document.createElement('div')
        iconWrap.className = 'scloud-app-menu-icon'
        const ic = createIcon(item.icon)
        ic.style.fontSize = 'var(--scloud-icon-xl)'
        iconWrap.appendChild(ic)
        appItem.appendChild(iconWrap)

        const label = document.createElement('span')
        label.textContent = t(item.label)
        appItem.appendChild(label)

        grid.appendChild(appItem)
      }
    }

    // 自定义应用
    if (appsStore.customApps.length > 0) {
      const sep = document.createElement('div')
      sep.className = 'scloud-app-menu-sep'
      grid.appendChild(sep)
      for (const app of appsStore.customApps) {
        const appItem = document.createElement('div')
        appItem.className = 'scloud-app-menu-item'
        appItem.addEventListener('click', () => {
          // 应用 URL 由用户配置（后端只校验长度）：过协议白名单后再打开 ——
          // `javascript:` 在 window.open 上会执行，等价于一次 XSS（见 lib/safe-url.ts）。
          // noopener：第三方应用页面不得通过 window.opener 反向操作主站
          const appUrl = safeHttpUrl(app.url)
          if (!appUrl) {
            toast({ message: t('appMenu.invalidUrl'), type: 'error' })
            return
          }
          window.open(appUrl, '_blank', 'noopener')
          appMenu.classList.add('hidden')
        })

        const iconWrap = document.createElement('div')
        iconWrap.className = 'scloud-app-menu-icon'
        const ic = createIcon(app.icon || 'web')
        ic.style.fontSize = 'var(--scloud-icon-xl)'
        iconWrap.appendChild(ic)
        appItem.appendChild(iconWrap)

        const label = document.createElement('span')
        label.textContent = app.name
        appItem.appendChild(label)

        grid.appendChild(appItem)
      }
    }

    appMenu.appendChild(grid)
  }

  renderAppMenu()
  getPanelLayer().appendChild(appMenu)

  button.addEventListener('click', (e) => {
    e.stopPropagation()
    renderAppMenu()
    // 已展示（或正在收起）→ 带收起动画关闭
    if (!appMenu.classList.contains('hidden') && !appMenu.classList.contains('closing')) {
      hidePanelAnimated(appMenu)
      return
    }
    // 重新打开：取消进行中的收起动画，避免旧定时器把面板藏起来
    cancelPanelHide(appMenu)
    appMenu.classList.remove('hidden')
    // 位置跟随状态栏停靠方向：顶/底从胶囊段左端弹出，左右从侧方弹出
    const capsule = button.parentElement
    const rect = (capsule || button).getBoundingClientRect()
    const pos = document.documentElement.dataset.topbarPos || 'top'
    const margin = 8
    appMenu.style.right = ''
    if (pos === 'left') {
      // 朝状态栏方向外扩 1px，盖住贴合边界线的抗锯齿
      appMenu.style.left = `${rect.right + margin - 1}px`
      appMenu.style.top = `${Math.max(margin, Math.min(rect.top, window.innerHeight - 420))}px`
    } else if (pos === 'right') {
      // 右侧停靠：右锚定（面板右缘对齐状态栏左缘），与面板实际宽度无关
      appMenu.style.left = 'auto'
      appMenu.style.right = `${Math.max(margin, window.innerWidth - rect.left + margin - 1)}px`
      appMenu.style.top = `${Math.max(margin, Math.min(rect.top, window.innerHeight - 420))}px`
    } else if (pos === 'bottom') {
      // 底部停靠：面板向上弹出（左对齐胶囊段）
      const h = appMenu.offsetHeight || 360
      appMenu.style.top = `${Math.max(margin, rect.top - h - margin) + 1}px`
      appMenu.style.bottom = ''
      appMenu.style.left = `${rect.left}px`
    } else {
      appMenu.style.left = `${rect.left}px`
      appMenu.style.top = `calc(${rect.bottom}px + var(--scloud-edge-margin) - 1px)`
    }
    // 通知其他面板关闭
    notifyPanelOpen(appMenu)
  })

  // 点击外部关闭
  document.addEventListener('click', (e) => {
    if (!appMenu.contains(e.target as Node) && e.target !== button) {
      hidePanelAnimated(appMenu)
    }
  })

  // 互斥：其他面板打开时关闭自身
  registerPanelMutex(
    () => hidePanelAnimated(appMenu),
    (source) => source === appMenu,
  )

  return { button, rerender: renderAppMenu }
}
