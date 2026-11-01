/**
 * 管理后台页 — /admin
 *
 * 包含子页面：概览、用户管理、用户组、存储管理、组织同步、后台进程、系统设置
 * 各子页面已拆分至 ./admin/ 目录下的独立模块
 */
import { createIcon } from '@/components/md'
import type { RouteContext } from '@/core/router'
import { router } from '@/core/router'
import { createPage, createEmptyState } from '@/components/ui'
import { auth } from '@/stores/auth-store'
import { t } from '@/stores/i18n-store'

/**
 * 缓存左侧导航菜单的滚动位置，路由切换 / 页面刷新重渲染后恢复。
 *
 * 为什么用模块级变量而不是 DOM 上直接取：refreshPage() 会重建整棵 admin DOM，
 * 旧元素在重建前就已被清空（handleLocationChange / setContent 都先 innerHTML = '')，
 * 无法在重建时从旧元素读回 scrollTop。因此这里用 scroll 事件实时把最新位置
 * 沉淀到模块级变量，重建后从这里恢复。
 */
let cachedNavScrollTop = 0

/**
 * 按子页（section）缓存右侧内容区的滚动位置。
 *
 * 每个子页独立记忆自己的滚动位置：切换菜单后各自保持，同一页操作刷新后也保持。
 * 与导航菜单同理，值由 scroll 事件实时写入，重建时从这里恢复。
 */
const cachedContentScrollTop = new Map<string, number>()

import { renderOverview } from './admin/admin-overview'
import { renderUsers } from './admin/admin-users'
import { renderGroups } from './admin/admin-groups'
import { renderTeamSpaces } from './admin/admin-team-spaces'
import { renderStorage } from './admin/admin-storage'
import { renderOrgSync } from './admin/admin-org-sync'
import { renderNotification } from './admin/admin-notification'
import { renderSecurityLogs } from './admin/admin-security-logs'
import { renderShares } from './admin/admin-shares'
import { renderRecycle } from './admin/admin-recycle'
import { renderDaemons } from './admin/admin-daemons'
import { renderRuntime, clearRuntimeRefreshTimer } from './admin/admin-runtime'
import { renderSystem } from './admin/admin-system'
import { renderFiles } from './admin/admin-files'
import { renderAuthProvidersDB } from './admin/admin-auth-providers'
import { renderAppearance } from './admin/admin-appearance'

export function createAdminPage(ctx: RouteContext): HTMLElement {
  // 非管理员禁止访问
  if (!auth.isAdmin()) {
    const page = document.createElement('div')
    page.className = 'page'
    page.appendChild(createEmptyState(t('admin.noAccess'), 'block'))
    return page
  }

  const subPath = ctx.params.path || ''
  const section = subPath.replace(/^\//, '').split('/')[0] || 'overview'

  const { container, content } = createPage()
  container.classList.add('page-admin')

  // 双列布局：左侧导航 + 右侧内容
  const layout = document.createElement('div')
  layout.className = 'admin-layout'

  // 左侧列：标题 + 导航栏
  const navColumn = document.createElement('div')
  navColumn.className = 'admin-nav-column'

  // 标题（在导航栏背景之外）
  const navHeader = document.createElement('div')
  navHeader.className = 'admin-nav-header'
  const h1 = document.createElement('h2')
  h1.className = 'admin-nav-title'
  h1.textContent = t('admin.title')
  navHeader.appendChild(h1)
  const subtitle = document.createElement('p')
  subtitle.className = 'admin-nav-subtitle'
  subtitle.textContent = t('admin.subtitle')
  navHeader.appendChild(subtitle)
  navColumn.appendChild(navHeader)

  // 导航栏
  const nav = document.createElement('nav')
  nav.className = 'admin-nav'

  // 菜单滚动容器（标题固定，菜单区域独立滚动）
  const navMenu = document.createElement('div')
  navMenu.className = 'admin-nav-menu'

  const navGroups = [
    {
      label: t('admin.navSystem'),
      items: [
        { key: 'overview', label: t('admin.overview'), icon: 'dashboard' },
        { key: 'users', label: t('admin.users'), icon: 'people' },
        { key: 'groups', label: t('admin.groups'), icon: 'group' },
        // 图标用 folder_shared:ICON_MAP 中不存在 workspaces,未映射的名字会渲染成空白
        { key: 'team-spaces', label: t('admin.teamSpaces'), icon: 'folder_shared' },
        { key: 'storage', label: t('admin.storage'), icon: 'storage' },
        { key: 'files', label: t('admin.files'), icon: 'folder_open' },
        { key: 'appearance', label: t('admin.appearance'), icon: 'palette' },
      ],
    },
    {
      label: t('admin.navIntegration'),
      items: [
        { key: 'auth-providers', label: t('admin.authProviders'), icon: 'key' },
        { key: 'org-sync', label: t('admin.orgSync'), icon: 'sync' },
        { key: 'notification', label: t('admin.notification'), icon: 'mail' },
      ],
    },
    {
      label: t('admin.navOps'),
      items: [
        // 分享管理与安全日志同组:两者都是"事后追查"性质的界面,
        // 且分享管理每次查询都会写入安全日志。
        { key: 'shares', label: t('admin.shares'), icon: 'share' },
        // 全站回收站:文件去向追查 + 释放被占配额(用户侧回收站的跨用户视角)
        { key: 'recycle', label: t('admin.recycle'), icon: 'delete' },
        { key: 'security-logs', label: t('admin.securityLogs'), icon: 'security' },
        { key: 'daemons', label: t('admin.daemons'), icon: 'memory' },
        { key: 'runtime', label: t('admin.runtime'), icon: 'monitor_heart' },
        { key: 'system', label: t('admin.system'), icon: 'settings' },
      ],
    },
  ]

  for (let gi = 0; gi < navGroups.length; gi++) {
    const g = navGroups[gi]
    // 分组标签（替代原来的分隔线）
    const groupLabel = document.createElement('div')
    groupLabel.className = 'admin-nav-group-label'
    groupLabel.textContent = g.label
    navMenu.appendChild(groupLabel)
    for (const s of g.items) {
      const item = document.createElement('button')
      item.className = 'admin-nav-item' + (section === s.key ? ' active' : '')
      item.dataset.section = s.key
      const icon = createIcon(s.icon)
      item.appendChild(icon)
      const label = document.createElement('span')
      label.textContent = s.label
      item.appendChild(label)
      item.addEventListener('click', () => {
        router.navigate(`/admin/${s.key}`)
      })
      navMenu.appendChild(item)
    }
  }
  nav.appendChild(navMenu)
  navColumn.appendChild(nav)

  layout.appendChild(navColumn)

  // 右侧内容区
  const sectionContent = document.createElement('div')
  sectionContent.className = 'admin-content'
  layout.appendChild(sectionContent)

  content.appendChild(layout)

  // 页面清理:清除运行时性能监控的自动刷新定时器
  router.setCleanup(() => {
    clearRuntimeRefreshTimer()
  })

  // 渲染对应子页面
  switch (section) {
    case 'overview': renderOverview(sectionContent); break
    case 'users': renderUsers(sectionContent); break
    case 'groups': renderGroups(sectionContent); break
    case 'team-spaces': renderTeamSpaces(sectionContent); break
    case 'storage': renderStorage(sectionContent); break
    case 'files': renderFiles(sectionContent); break
    case 'appearance': renderAppearance(sectionContent); break
    case 'auth-providers': renderAuthProvidersDB(sectionContent); break
    case 'org-sync': renderOrgSync(sectionContent); break
    case 'notification': renderNotification(sectionContent); break
    case 'shares': renderShares(sectionContent); break
    case 'recycle': renderRecycle(sectionContent); break
    case 'security-logs': renderSecurityLogs(sectionContent); break
    case 'daemons': renderDaemons(sectionContent); break
    case 'runtime': renderRuntime(sectionContent); break
    case 'system': renderSystem(sectionContent); break
    default: renderOverview(sectionContent)
  }

  // 实时记录导航菜单的滚动位置。这里不能改成"离开前统一读一次"：重建
  // （refreshPage / 切页）都发生在用户操作里，旧 DOM 在重建前已被清空，读旧元素
  // 的 scrollTop 已无意义。scroll 事件保证任何时刻缓存都是最新值。
  navMenu.addEventListener('scroll', () => {
    cachedNavScrollTop = navMenu.scrollTop
  })

  // 内容区的滚动容器是子页面自己异步 append 进来的 .admin-page，而不是
  // sectionContent（.admin-content）本身。scroll 事件不冒泡，用捕获阶段在
  // 祖先上拦截所有后代的滚动，按当前 section 记录位置。
  // 只认 .admin-page 的滚动：页内的列表容器（.admin-list）也是 overflow-y:auto，
  // 但那是列表自身的内部滚动，不能当成页面滚动位置来恢复。
  sectionContent.addEventListener(
    'scroll',
    (e) => {
      const node = e.target as HTMLElement
      if (node && node.classList && node.classList.contains('admin-page')) {
        cachedContentScrollTop.set(section, node.scrollTop)
      }
    },
    { capture: true },
  )

  // 重建后恢复导航菜单滚动位置。navMenu 虽已挂入 DOM，但其高度依赖父级布局、
  // 需等下一帧才确定；同步写 scrollTop 会被夹成 0，表现为「切换页面后导航跳回顶部」。
  // 内容区（.admin-page 异步就位）用 MutationObserver+rAF 同理，这里菜单是同步创建，
  // 单个 rAF 即可在布局完成后生效。
  if (cachedNavScrollTop > 0) {
    requestAnimationFrame(() => {
      navMenu.scrollTop = cachedNavScrollTop
    })
  }

  // 内容区滚动恢复要在 .admin-page 异步就位之后：子页面函数是 async，
  // 在其内部的 await（如拉取列表数据）完成后才把 .admin-page append 进来。
  // 用 MutationObserver 等到 .admin-page 出现，再写回上一次的滚动位置。
  const contentScrollTop = cachedContentScrollTop.get(section)
  if (contentScrollTop && contentScrollTop > 0) {
    const targetScrollTop = contentScrollTop
    const observer = new MutationObserver(() => {
      const page = sectionContent.querySelector('.admin-page')
      if (!page) return
      // .admin-page 刚插入时高度可能尚未布局完成，下一帧再设 scrollTop 才生效
      requestAnimationFrame(() => {
        page.scrollTop = targetScrollTop
      })
      observer.disconnect()
    })
    observer.observe(sectionContent, { childList: true, subtree: true })
  }

  return container
}
