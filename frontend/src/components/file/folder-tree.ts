/**
 * 导航窗格 — Windows Explorer 风格左侧栏
 *
 * 分区：
 * - 快速访问：个人空间、最近访问、我的收藏
 * - 文件夹树：个人空间下可展开的目录树（含「共享空间」团队空间目录入口）
 * - 其他位置：回收站、我的分享
 */
import '@/components/md'
import { createIcon, setIcon } from '@/components/md'

import { router } from '@/core/router'
import { tree } from '@/stores/tree-store'
import { filesApi, type TreeNode } from '@/lib/api/files'
import { ROUTES } from '@/lib/constants'
import { encodePath } from '@/lib/path'
import { currentHomePath } from '@/lib/home-path'
import { t } from '@/stores/i18n-store'
import { enableTreeDrop } from '@/components/file/file-drag-move'

// ============================================================
// 类型定义
// ============================================================

type NodeType = 'dir' | 'link'

interface TreeItem {
  id: string
  label: string
  icon: string
  path: string
  type: NodeType
  hasChildren: boolean
  children?: TreeItem[]
  loaded: boolean
  loading: boolean
}

// ============================================================
// 快速访问 & 其他位置 — 静态链接
// ============================================================

interface QuickLink {
  id: string
  label: string
  icon: string
  route: string
}

const QUICK_ACCESS: QuickLink[] = [
  { id: 'personal', label: '', icon: 'drive', route: '' },
  { id: 'recent', label: '', icon: 'schedule', route: ROUTES.recent },
  { id: 'favorites', label: '', icon: 'star', route: ROUTES.favorites },
]

const OTHER_LOCATIONS: QuickLink[] = [
  { id: 'granted', label: '', icon: 'inbox', route: ROUTES.granted },
  { id: 'shares', label: '', icon: 'share', route: ROUTES.shared },
  { id: 'trash', label: '', icon: 'delete_outline', route: ROUTES.trash },
]

// Label resolver: returns i18n key for each link id
function quickAccessLabel(id: string): string {
  if (id === 'personal') return t('folderTree.personal')
  if (id === 'recent') return t('folderTree.recent')
  if (id === 'favorites') return t('folderTree.favorites')
  return id
}

function otherLocationLabel(id: string): string {
  if (id === 'granted') return t('folderTree.granted')
  if (id === 'shared-space') return t('folderTree.sharedSpace')
  if (id === 'shares') return t('folderTree.shared')
  if (id === 'trash') return t('folderTree.trash')
  return id
}

// ============================================================
// 「共享空间」(/shared 根)可访问性探测
// ============================================================

/** /shared 根可访问性缓存:true=可列 / false=403 无权限 / null=未探测或探测遇非权限错误 */
let sharedSpaceAccess: boolean | null = null

/**
 * 探测 `/shared` 根是否可列。
 *
 * 后端未在 `/shared` 根给普通成员授予 ACL,列该根直接返回 403 —— 侧栏若无条件
 * 展示该入口,用户点进去必然撞 403(只能绕道"我的团队空间"页)。
 * 故以"能否列该根"作为侧栏过滤依据(R4「/shared 根过滤或改入口」)。
 *
 * 仅 403 判定为无权限并缓存;网络等其它错误返回 true 且不缓存,
 * 避免把瞬时故障误判成无权限、以及把偶发失败永久写死成"不可见"。
 */
async function sharedSpaceAccessible(): Promise<boolean> {
  if (sharedSpaceAccess !== null) return sharedSpaceAccess
  try {
    await filesApi.list({ path: '/shared', pageSize: 1 })
    sharedSpaceAccess = true
  } catch (err) {
    if ((err as { httpStatus?: number }).httpStatus === 403) {
      sharedSpaceAccess = false
    }
  }
  return sharedSpaceAccess ?? true
}

// ============================================================
// 创建导航窗格
// ============================================================

export function createFolderTree(): HTMLElement {
  const container = document.createElement('div')
  container.className = 'explorer-sidebar'
  container.setAttribute('role', 'navigation')
  container.setAttribute('aria-label', t('folderTree.navLabel'))

  // 用户态未就绪时为 null：此时不拼 `/home/`（归一化后 = 所有用户 home 的父目录）
  const homePath = currentHomePath()

  // ---- 快速访问区 ----
  const quick = createSidebarSection(t('folderTree.quickAccess'))
  for (const link of QUICK_ACCESS) {
    const route = link.id === 'personal'
      ? (homePath ? `${ROUTES.files}${encodePath(homePath)}` : ROUTES.files)
      : link.route
    const item = createLinkItem({ ...link, label: quickAccessLabel(link.id) }, route)
    quick.list.appendChild(item)
  }
  container.appendChild(quick.section)

  // ---- 目录树区（个人空间可展开） ----
  const treeSec = createSidebarSection(t('folderTree.folders'))
  const personalRoot: TreeItem = {
    id: 'personal',
    label: t('folderTree.personal'),
    icon: 'home',
    // 用户态未就绪时 path 为空且不可展开：避免以 `/home` 为根去列他人家目录
    path: homePath ?? '',
    type: 'dir',
    hasChildren: homePath !== null,
    loaded: false,
    loading: false,
  }
  treeSec.list.appendChild(createTreeItem(personalRoot, 0))

  // 「共享空间」实为团队空间目录入口(/shared),语义是"目录位置"而非"其他位置",
  // 故归入"文件夹"分类,与个人空间并列为可直达的目录根。
  //
  // 但 /shared 根普通成员无 ACL(列根即 403),故先探测可访问性再挂载:
  // 无权限时不渲染该入口(而非先显示再消失),用户改走「共享给我」/「我的团队空间」。
  const sharedSpaceLink: QuickLink = {
    id: 'shared-space',
    label: '',
    icon: 'folder_shared',
    route: `${ROUTES.files}/shared`,
  }
  void sharedSpaceAccessible().then((ok) => {
    if (!ok) return
    // 探测期间可能已导航离开:元素已脱离文档则不挂载,避免残留在旧视图
    if (!treeSec.list.isConnected) return
    treeSec.list.appendChild(
      createLinkItem(
        { ...sharedSpaceLink, label: otherLocationLabel(sharedSpaceLink.id) },
        sharedSpaceLink.route,
      ),
    )
  })

  container.appendChild(treeSec.section)

  // ---- 其他位置区 ----
  const other = createSidebarSection(t('folderTree.otherLocations'))
  for (const link of OTHER_LOCATIONS) {
    const item = createLinkItem({ ...link, label: otherLocationLabel(link.id) }, link.route)
    other.list.appendChild(item)
  }
  container.appendChild(other.section)

  return container
}

// ============================================================
// 侧栏分区标题
// ============================================================

function createSidebarSection(title: string): { section: HTMLElement; list: HTMLElement } {
  const section = document.createElement('div')
  section.className = 'sidebar-section'

  const header = document.createElement('div')
  header.className = 'sidebar-section-header'
  header.textContent = title
  section.appendChild(header)

  const list = document.createElement('div')
  list.className = 'sidebar-section-list'
  section.appendChild(list)

  return { section, list }
}

// ============================================================
// 静态链接项（不可展开）
// ============================================================

function createLinkItem(link: QuickLink, route: string): HTMLElement {
  const row = document.createElement('div')
  row.className = 'sidebar-link-item'
  row.dataset.route = route

  const icon = createIcon(link.icon)
  icon.classList.add('sidebar-item-icon')
  row.appendChild(icon)

  const label = document.createElement('span')
  label.className = 'sidebar-item-label'
  label.textContent = link.label
  row.appendChild(label)

  // 高亮当前路由
  const currentPath = window.location.pathname
  if (
    currentPath === route ||
    (link.id === 'personal' && currentPath.startsWith(`${ROUTES.files}/home`)) ||
    (link.id === 'shared-space' && currentPath.startsWith(`${ROUTES.files}/shared`))
  ) {
    row.classList.add('active')
  }

  row.addEventListener('click', () => {
    router.navigate(route)
  })

  return row
}

// ============================================================
// 树节点（可展开/折叠的目录）
// ============================================================

function createTreeItem(item: TreeItem, level: number): HTMLElement {
  const body = document.createElement('div')
  body.className = 'tree-item-body'
  body.dataset.id = item.id
  body.dataset.path = item.path

  const row = document.createElement('div')
  row.className = 'sidebar-tree-row'
  // 缩进基准 10px 与快捷链接行(.sidebar-link-item)/分组标题的左内边距一致
  // (原为 6px,导致顶级目录的图标比"我的文件"等快捷项左移 4px,视觉不齐),
  // 每层 14px 步进不变。
  row.style.paddingLeft = `${10 + level * 14}px`

  // 图标
  const icon = createIcon(item.icon)
  icon.classList.add('sidebar-item-icon')
  row.appendChild(icon)

  // 标签
  const label = document.createElement('span')
  label.className = 'sidebar-item-label'
  label.textContent = item.label
  row.appendChild(label)

  // loading 指示器（自绘 spinner，见 _form.css .x-spin）
  if (item.loading) {
    const spinner = document.createElement('span')
    spinner.className = 'x-spin'
    row.appendChild(spinner)
  }

  // 展开/折叠箭头 — 置于行尾右侧:
  // 标签为 flex:1 占满中间空间,箭头自然贴右(见 _sidebar.css .tree-arrow);
  // 层级缩进仍由 row 的左内边距体现。
  const arrow = document.createElement('span')
  arrow.className = 'tree-arrow'
  if (item.hasChildren) {
    const expanded = tree.isExpanded(item.id)
    const arrowIcon = createIcon(expanded ? 'expand_more' : 'chevron_right')
    arrow.appendChild(arrowIcon)
  }
  row.appendChild(arrow)

  // 高亮当前路径（location.pathname 是编码形式，item.path 是原始路径，须同侧比较）
  const currentPath = window.location.pathname
  const fileMgrPath = `${ROUTES.files}${encodePath(item.path)}`
  if (currentPath === fileMgrPath) {
    row.classList.add('active')
  }

  body.appendChild(row)

  // 箭头点击：仅展开/折叠
  arrow.addEventListener('click', async (e) => {
    e.stopPropagation()
    if (item.hasChildren) {
      await toggleExpand(item, body, level)
    }
  })

  // 行点击：导航 + 展开
  row.addEventListener('click', (e) => {
    e.stopPropagation()
    router.navigate(`${ROUTES.files}${encodePath(item.path)}`)
    if (item.hasChildren && !tree.isExpanded(item.id)) {
      toggleExpand(item, body, level)
    }
  })

  // 多选拖拽移动 — 作为 drop 目标
  enableTreeDrop(row, item.path, () => {
    document.dispatchEvent(new CustomEvent('scloud:files-changed', { detail: { path: item.path } }))
  })

  // 恢复展开状态
  if (item.hasChildren && tree.isExpanded(item.id) && !item.loaded) {
    setTimeout(() => toggleExpand(item, body, level), 0)
  }

  return body
}

// ============================================================
// 展开/折叠
// ============================================================

async function toggleExpand(item: TreeItem, body: HTMLElement, level: number): Promise<void> {
  const row = body.querySelector('.sidebar-tree-row') as HTMLElement
  if (!row) return

  // 防重入:加载进行中忽略新的展开/折叠触发,避免并发请求与子树渲染错乱
  // (箭头/行点击、恢复展开状态的 setTimeout 都可能在本轮加载完成前再次触发)。
  if (item.loading) return

  if (tree.isExpanded(item.id)) {
    tree.collapse(item.id)
    updateArrow(row, false)
    const children = body.querySelector('.tree-children')
    if (children) children.remove()
    return
  }

  tree.expand(item.id)
  updateArrow(row, true)

  if (!item.loaded) {
    item.loading = true
    row.querySelector('.x-spin')?.remove()
    const spinner = document.createElement('span')
    spinner.className = 'x-spin'
    row.appendChild(spinner)

    try {
      const nodes = await filesApi.tree(item.path)
      item.children = nodes.map((n: TreeNode) => ({
        id: `${item.id}:${n.path}`,
        label: n.name,
        icon: 'folder',
        path: n.path,
        type: 'dir' as NodeType,
        hasChildren: n.hasChildren,
        loaded: false,
        loading: false,
      }))
      item.loaded = true
    } catch {
      item.children = []
    } finally {
      item.loading = false
      row.querySelector('.x-spin')?.remove()
    }
  }

  renderChildren(item, body, level)
}

function renderChildren(item: TreeItem, body: HTMLElement, level: number): void {
  const existing = body.querySelector('.tree-children')
  if (existing) existing.remove()

  if (!item.children || item.children.length === 0) return

  const container = document.createElement('div')
  container.className = 'tree-children'
  for (const child of item.children!) {
    container.appendChild(createTreeItem(child, level + 1))
  }
  body.appendChild(container)
}

function updateArrow(row: HTMLElement, expanded: boolean): void {
  const arrowIcon = row.querySelector('.tree-arrow .scloud-icon')
  if (arrowIcon) {
    setIcon(arrowIcon as HTMLElement, expanded ? 'expand_more' : 'chevron_right')
  }
}
