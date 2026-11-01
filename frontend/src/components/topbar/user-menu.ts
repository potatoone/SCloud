/**
 * User Menu — 用户按钮（头像 + 下拉面板）、退出登录、导航高亮。
 * 面板风格与 theme-panel / app-menu 统一：自定义浮层，非 md-menu。
 */
import { createIcon, iconClass } from '@/components/md'
import { router } from '@/core/router'
import { auth } from '@/stores/auth-store'
import { i18n } from '@/stores/i18n-store'
import { locales, getLocaleName } from '@/i18n/config'
import { authApi } from '@/core/auth-api'
import { setAccessToken } from '@/lib/api/client'
import { clipboard } from '@/stores/clipboard-store'
import { systemSettings } from '@/stores/system-settings-store'
import { upload } from '@/stores/upload-store'
import { music } from '@/stores/music-store'
import { widgetActions } from '@/stores/widget-store'
import { tree } from '@/stores/tree-store'
import { clearCalendarEvents } from '@/components/widgets/calendar-widget'
import { ROUTES } from '@/lib/constants'
import { formatSize } from '@/lib/utils'
import { safeHttpUrl } from '@/lib/safe-url'
import { getPanelLayer } from '@/lib/panel-layer'
import { toast } from '@/components/ui'
import { windowManager } from '@/components/window-manager'
import { authChannel } from '@/core/auth-channel'
import { lockScreen } from '@/core/session-lock'
import { t } from '@/stores/i18n-store'
import { quickLaunch } from './app-menu'
import { notifyPanelOpen, registerPanelMutex, hidePanelAnimated, cancelPanelHide } from './panel-manager'

/** 创建用户按钮（头像 + 下拉面板） */
export function createUserButton(): HTMLElement {
  const container = document.createElement('div')
  container.className = 'scloud-topbar-user'

  const user = auth.user
  if (!user) return container

  // 头像
  const avatar = document.createElement('div')
  avatar.className = 'scloud-topbar-avatar'
  // 头像 URL 由用户自己填写（后端只校验长度）：过协议白名单，
  // 拒绝 `javascript:` / `data:` 等（见 lib/safe-url.ts）
  const avatarUrl = safeHttpUrl(user.avatar)
  if (avatarUrl) {
    const img = document.createElement('img')
    img.src = avatarUrl
    img.style.cssText = 'width:100%;height:100%;object-fit:cover'
    avatar.appendChild(img)
  } else {
    avatar.textContent = (user.nickname || user.username)[0]?.toUpperCase() || '?'
  }
  container.appendChild(avatar)

  // 用户名
  const nameEl = document.createElement('span')
  nameEl.className = 'scloud-topbar-username'
  nameEl.textContent = user.nickname || user.username
  container.appendChild(nameEl)

  // 下拉箭头按钮
  const menuBtn = document.createElement('md-icon-button')
  menuBtn.setAttribute('aria-label', t('user.menuLabel'))
  menuBtn.appendChild(createIcon('expand_more'))
  container.appendChild(menuBtn)

  // ── 用户面板（自定义浮层，与 theme-panel/app-menu 风格一致） ──
  const panel = document.createElement('div')
  panel.className = 'scloud-user-panel hidden'

  // 用户信息头
  const header = document.createElement('div')
  header.className = 'scloud-user-panel-header'
  const headerAvatar = document.createElement('div')
  headerAvatar.className = 'scloud-user-panel-avatar'
  if (avatarUrl) {
    const img = document.createElement('img')
    img.src = avatarUrl
    img.style.cssText = 'width:100%;height:100%;object-fit:cover'
    headerAvatar.appendChild(img)
  } else {
    headerAvatar.textContent = (user.nickname || user.username)[0]?.toUpperCase() || '?'
  }
  const headerInfo = document.createElement('div')
  headerInfo.className = 'scloud-user-panel-info'
  const headerName = document.createElement('div')
  headerName.className = 'scloud-user-panel-name'
  headerName.textContent = user.nickname || user.username
  const headerEmail = document.createElement('div')
  headerEmail.className = 'scloud-user-panel-email'
  headerEmail.textContent = user.username
  headerInfo.appendChild(headerName)
  headerInfo.appendChild(headerEmail)
  header.appendChild(headerAvatar)
  header.appendChild(headerInfo)
  panel.appendChild(header)

  // 配额进度条
  const quotaSection = document.createElement('div')
  quotaSection.className = 'scloud-user-panel-quota'
  const quotaLabel = document.createElement('div')
  quotaLabel.className = 'scloud-user-panel-quota-label'
  const quotaUsed = formatSize(user.usedBytes)
  const quotaTotal = user.quotaBytes === 0 ? t('user.unlimited') : formatSize(user.quotaBytes)
  quotaLabel.textContent = `${quotaUsed} / ${quotaTotal}`
  quotaSection.appendChild(quotaLabel)

  if (user.quotaBytes > 0) {
    const quotaBar = document.createElement('div')
    quotaBar.className = 'scloud-user-panel-quota-bar'
    const quotaFill = document.createElement('div')
    quotaFill.className = 'scloud-user-panel-quota-fill'
    const pct = Math.min(100, (user.usedBytes / user.quotaBytes) * 100)
    quotaFill.style.width = `${pct}%`
    if (pct > 90) quotaFill.classList.add('danger')
    quotaBar.appendChild(quotaFill)
    quotaSection.appendChild(quotaBar)
  }
  panel.appendChild(quotaSection)

  // 分隔线
  panel.appendChild(createDivider())

  // 个人资料
  panel.appendChild(createMenuItem('person', t('user.profile'), () => {
    windowManager.open({
      id: 'profile',
      title: t('user.profile'),
      icon: 'person',
      width: 820,
      height: 560,
      // 动态导入：静态 import '@/pages/profile' 会让组件层反向依赖页面层。
      // windowManager 的 render 支持返回 Promise，故按需加载即可。
      render: () => import('@/pages/profile').then((m) => m.createProfilePage()),
    })
  }))

  // 语言切换（内联展开/折叠列表，不使用 createMenuItem 以避免点击时关闭面板）
  const langSection = document.createElement('div')
  langSection.className = 'scloud-user-panel-lang-section'

  const langTrigger = document.createElement('div')
  langTrigger.className = 'scloud-user-panel-item'
  const langIcon = createIcon('language')
  langIcon.classList.add('scloud-user-panel-item-icon')
  langTrigger.appendChild(langIcon)
  const langLabel = document.createElement('span')
  langLabel.className = 'scloud-user-panel-item-label'
  langLabel.textContent = t('user.language')
  langTrigger.appendChild(langLabel)
  // 当前语言标签
  const langTrailing = document.createElement('span')
  langTrailing.className = 'scloud-user-panel-item-trailing'
  langTrailing.textContent = getLocaleName(i18n.locale)
  langTrigger.appendChild(langTrailing)
  // 箭头
  const langArrow = createIcon('expand_more')
  langArrow.classList.add('scloud-user-panel-item-arrow')
  langTrigger.appendChild(langArrow)
  langTrigger.addEventListener('click', () => {
    langSection.classList.toggle('expanded')
    langArrow.classList.toggle('rotated')
  })
  langSection.appendChild(langTrigger)

  // 语言列表（展开时显示）
  const langList = document.createElement('div')
  langList.className = 'scloud-user-panel-lang-list'
  // 内层：承担裁剪与内边距，外层用 grid-template-rows 0fr→1fr 控制高度，
  // 使面板高度延伸的时长与内容高度精确匹配（与主题面板折叠区同一套动画）
  const langInner = document.createElement('div')
  langInner.className = 'scloud-user-panel-lang-inner'
  langList.appendChild(langInner)
  for (const lc of locales) {
    const langItem = document.createElement('div')
    langItem.className = 'scloud-user-panel-lang-item'
    const langLabel = document.createElement('span')
    langLabel.textContent = getLocaleName(lc)
    langItem.appendChild(langLabel)
    if (lc === i18n.locale) {
      const check = createIcon('check')
      check.classList.add('scloud-user-panel-lang-check')
      langItem.appendChild(check)
      langItem.classList.add('active')
    }
    langItem.addEventListener('click', () => {
      if (lc !== i18n.locale) {
        i18n.setLocale(lc)
        toast({ message: `${t('user.language')}: ${getLocaleName(lc)}` })
        // 刷新页面使新语言立即全局生效
        setTimeout(() => window.location.reload(), 300)
      }
    })
    langInner.appendChild(langItem)
  }
  langSection.appendChild(langList)
  panel.appendChild(langSection)

  // 管理后台
  if (auth.isAdmin()) {
    panel.appendChild(createMenuItem('settings', t('user.adminPanel'), () => router.navigate('/admin')))
  }

  panel.appendChild(createDivider())

  // 锁定屏幕
  // 必须走 lockScreen：仅 navigate 不会清理内存令牌，锁定后手输 /files 即可绕过。
  panel.appendChild(createMenuItem('lock', t('user.lockScreen'), () => {
    lockScreen()
  }))

  // 退出登录
  const logoutItem = createMenuItem('logout', t('user.logout'), handleLogout)
  logoutItem.classList.add('danger')
  panel.appendChild(logoutItem)

  getPanelLayer().appendChild(panel)

  let justToggled = false

  /** 面板可见（含正在播放收起动画） */
  function isPanelVisible(): boolean {
    return !panel.classList.contains('hidden') || panel.classList.contains('closing')
  }

  /** 打开面板：取消进行中的收起动画，重新定位并广播互斥 */
  function showPanel() {
    cancelPanelHide(panel)
    panel.classList.remove('hidden')
    container.classList.add('user-menu-open')
    positionPanel()
    notifyPanelOpen(panel)
  }

  /** 关闭面板：带收起动画；语言列表同步收起（高度变化被收起动画掩盖） */
  function hidePanel() {
    container.classList.remove('user-menu-open')
    langSection.classList.remove('expanded')
    hidePanelAnimated(panel)
  }

  // 切换面板显示
  function togglePanel() {
    menuBtn.blur()
    justToggled = true
    if (isPanelVisible()) hidePanel()
    else showPanel()
    setTimeout(() => { justToggled = false }, 0)
  }

  // 定位面板：跟随状态栏停靠方向，设置 max-height 确保不超出屏幕
  function positionPanel() {
    // 右对齐到胶囊段（container.parentElement），而非用户胶囊本身
    const capsule = container.parentElement
    const rect = (capsule || container).getBoundingClientRect()
    const panelWidth = 280
    const pos = document.documentElement.dataset.topbarPos || 'top'
    const margin = 8
    // 坐标吸附到设备像素网格：非整数 DPR（Windows 125%/150% 缩放）下，
    // 整数 CSS px 仍可能落在半个物理像素上，与状态栏贴合处出现 0.xpx 细缝
    const dpr = window.devicePixelRatio || 1
    const snap = (v: number): number => Math.round(v * dpr) / dpr
    // 贴合边越过 1 物理像素，盖住状态栏/边框线边缘的抗锯齿（与主题面板同一方案）
    const cover = 1 / dpr
    const R = snap(rect.right)
    // 贴合基准取状态栏实际矩形：原「胶囊底边 + margin」是间接推算，
    // 依赖「胶囊底边 = 状态栏底边 - 8」的等式，状态栏厚度微差时即留缝
    const barRect = document.querySelector('.scloud-topbar')?.getBoundingClientRect()
    const barLeft = barRect ? snap(barRect.left) : snap(rect.left) - margin
    const barRight = barRect ? snap(barRect.right) : R + margin
    const barTop = barRect ? snap(barRect.top) : snap(rect.top) - margin
    const barBottom = barRect ? snap(barRect.bottom) : snap(rect.bottom) + margin
    if (pos === 'left' || pos === 'right') {
      // 竖排：面板底边贴着内容区边框的底端（状态栏背景底端减去边框宽度）。
      // 贴合边直接用 bottom 锚定（top + offsetHeight 的高度会随内容/图片变化累积误差）
      const edge = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--scloud-edge-margin')) || 8
      const frameBottom = snap(barBottom - edge)
      panel.style.left = pos === 'left'
        // 面板贴住状态栏右缘，越过 cover 盖住其边缘抗锯齿
        ? `${barRight - cover}px`
        : `${Math.max(8, barLeft + cover - panelWidth)}px`
      panel.style.top = ''
      // 底边越过内容区边框线 cover，盖住边框线抗锯齿
      panel.style.bottom = `${snap(window.innerHeight - frameBottom) - cover}px`
      // 缩放起点对准贴合的底边 + 贴状态栏侧，展开像是从状态栏边缘长出来
      panel.style.transformOrigin = pos === 'left' ? 'left bottom' : 'right bottom'
    } else if (pos === 'bottom') {
      // 底部停靠：面板向上弹出（右对齐胶囊段），底边越过状态栏顶缘 cover
      panel.style.top = ''
      panel.style.bottom = `${snap(window.innerHeight - barTop) - cover}px`
      panel.style.left = `${Math.max(8, R - panelWidth)}px`
      panel.style.transformOrigin = 'bottom right'
    } else {
      // 顶部停靠：面板向下展开（右对齐胶囊段），顶边越过状态栏底缘 cover
      panel.style.left = `${Math.max(8, R - panelWidth)}px`
      panel.style.top = `${barBottom - cover}px`
      panel.style.bottom = ''
      panel.style.transformOrigin = 'top right'
    }
  }

  menuBtn.addEventListener('click', (e) => {
    e.stopPropagation()
    togglePanel()
  })

  // 点击外部关闭
  const onDocClick = (e: MouseEvent) => {
    if (justToggled) return
    const path = e.composedPath()
    if (path.includes(panel) || path.includes(container)) return
    hidePanel()
  }
  document.addEventListener('click', onDocClick)

  // 互斥：其他面板打开时关闭自身
  const unregisterMutex = registerPanelMutex(
    () => hidePanel(),
    (source) => source === panel,
  )

  // 窗口大小变化时重新定位
  const onResize = () => {
    if (!panel.classList.contains('hidden')) positionPanel()
  }
  window.addEventListener('resize', onResize)

  // 销毁：移除 panel 与全部 document/window 监听（authStore 变化重建按钮时调用，防面板/监听泄漏）
  ;(container as HTMLElement & { _destroy?: () => void })._destroy = () => {
    document.removeEventListener('click', onDocClick)
    window.removeEventListener('resize', onResize)
    unregisterMutex()
    panel.remove()
  }

  return container
}

/** 创建分隔线 */
function createDivider(): HTMLElement {
  const d = document.createElement('div')
  d.className = 'scloud-user-panel-divider'
  return d
}

/** 创建菜单项 */
function createMenuItem(icon: string, label: string, onClick: () => void): HTMLElement {
  const item = document.createElement('div')
  item.className = 'scloud-user-panel-item'
  const iconEl = createIcon(icon)
  iconEl.classList.add('scloud-user-panel-item-icon')
  const labelEl = document.createElement('span')
  labelEl.className = 'scloud-user-panel-item-label'
  labelEl.textContent = label
  item.appendChild(iconEl)
  item.appendChild(labelEl)
  item.addEventListener('click', () => {
    // 先关闭面板再执行操作
    const panel = item.closest('.scloud-user-panel')
    const container = item.closest('.scloud-topbar-user')
    panel?.classList.add('hidden')
    container?.classList.remove('user-menu-open')
    onClick()
  })
  return item
}

/** 退出登录 */
export async function handleLogout() {
  // 先广播：其它标签页处于"已登录但 token 仍在内存"的状态，必须同步下线。
  // 放在 await 之前，避免登出接口慢时其它标签页长时间保持可用。
  authChannel.post({ type: 'logout' })
  try { await authApi.logout() } catch { /* ignore */ }
  // 清理内存中的认证态与用户态缓存，避免下一个登录用户看到上一个用户的残留数据
  setAccessToken(null)
  clipboard.clear()
  systemSettings.clear()
  auth.clear()
  // 持久化 store 同样要清:上传任务(含文件名与完整路径)、音乐播放列表、
  // 便签正文(随 widget 配置持久化)、日历日程(独立 localStorage key)——
  // 不清则共用浏览器时下一个登录用户可直接看到上一个用户的文件元数据。
  upload.clearAll()
  music.clear()
  widgetActions.clear()
  clearCalendarEvents()
  // 目录树展开项持久化的 key 是完整路径(`personal:/home/<username>/...`),
  // 只按 path 不按 userId —— 不清会让下一个登录用户直接看到上一个用户的目录结构。
  tree.collapseAll()
  toast(t('auth.signedOut'))
  window.location.href = ROUTES.login
}

/** 路由变化时更新导航高亮 */
export function updateNavActive() {
  const path = window.location.pathname
  const buttons = document.querySelectorAll('.scloud-topbar-center md-icon-button')
  buttons.forEach((btn) => btn.classList.remove('active'))
  for (const nav of quickLaunch) {
    if (path.startsWith(nav.href)) {
      buttons.forEach((btn) => {
        const ic = btn.querySelector('.scloud-icon')
        if (ic?.classList.contains(iconClass(nav.icon))) {
          btn.classList.add('active')
        }
      })
      break
    }
  }
}
