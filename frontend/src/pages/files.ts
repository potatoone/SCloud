/**
 * 文件浏览页 — Explorer 风格
 *
 * 三栏布局：导航窗格 | 主区域 | 详情面板
 *
 * 核心设计：
 * - 文件管理壳：侧栏持久不变，点击侧栏链接（回收站/收藏等）只切换右侧内容区，
 *   不开新窗口。文件列表视图隐藏后状态保留，切回时恢复。
 * - 导航拦截器：拦截所有文件管理路径（/files, /trash, /favorites, /recent,
 *   /shared, /shared-by-me, /granted），在窗口内完成导航。非文件管理路径委托给桌面端。
 * - popstate 处理：浏览器后退/前进时同步更新页面。
 * - 历史栈：维护一个路径栈用于控制后退/前进按钮的启用状态。
 * - 统一 reload：通过 FileListHandle.reload() 刷新列表，不替换容器。
 */
import '@/components/md'
import { createCompactIconBtn } from '@/components/md'

import type { RouteContext } from '@/core/router'
import { router } from '@/core/router'
import { shouldReloadOnModuleError } from '@/core/lazy-page'
import { ROUTES } from '@/lib/constants'
import { normalizePath, dirname, encodePath } from '@/lib/path'
import { currentHomePath } from '@/lib/home-path'
import { fileState } from '@/stores/file-store'
import { createBreadcrumb } from '@/components/file/breadcrumb'
import { createFileToolbar } from '@/components/file/file-toolbar'
import { createFileList, type FileListHandle } from '@/components/file/file-list'
import { createFolderTree } from '@/components/file/folder-tree'
import { createInfoPanel, updateInfoPanel } from '@/components/file/info-panel'
import { toast } from '@/components/ui'
import { getNodeForElement } from '@/lib/dom-node-map'
import { t } from '@/stores/i18n-store'
import { collectDroppedFiles } from '@/lib/upload/drag-entries'
import { enqueueUploads } from '@/lib/upload/enqueue'

import { pathnameToFilePath, isFilesPath, isFileManagementPath } from './files/path-utils'
import { createHistoryStack, historyPush, historyCanBack, historyCanForward, historySeek } from './files/history-stack'

export function createFilesPage(ctx: RouteContext): HTMLElement {
  let path = normalizePath(ctx.params.path || '/')

  if (path === '/') {
    // 用户态未就绪时不能降级成 `/home/<空>` —— 归一化后即 `/home`，
    // 那是所有用户个人空间的父目录，会让本页去列他人的家目录。
    path = currentHomePath() ?? '/'
  }

  fileState.setPath(path)

  const history = createHistoryStack(path)

  // 详情面板开闭状态
  let detailsOpen = true

  // ===== 根容器 =====
  const container = document.createElement('div')
  container.className = 'explorer-root'

  // ===== 左侧导航窗格 =====
  const sidebar = createFolderTree()
  container.appendChild(sidebar)

  // ===== 主区域 =====
  const mainArea = document.createElement('div')
  mainArea.className = 'explorer-main'

  // ---- 导航栏 ----
  const navBar = document.createElement('div')
  navBar.className = 'explorer-navbar'

  const backBtn = createCompactIconBtn('arrow_back', '后退 (Alt+←)')
  backBtn.classList.add('nav-btn')
  navBar.appendChild(backBtn)

  const fwdBtn = createCompactIconBtn('arrow_forward', '前进 (Alt+→)')
  fwdBtn.classList.add('nav-btn')
  navBar.appendChild(fwdBtn)

  const upBtn = createCompactIconBtn('arrow_upward', '上一级 (Alt+↑)')
  upBtn.classList.add('nav-btn')
  navBar.appendChild(upBtn)

  const addressBarWrapper = document.createElement('div')
  addressBarWrapper.className = 'explorer-addressbar-wrapper'
  addressBarWrapper.appendChild(createBreadcrumb(path))
  navBar.appendChild(addressBarWrapper)

  mainArea.appendChild(navBar)

  // ---- 状态栏 ----
  const statusBarItem = document.createElement('span')
  statusBarItem.className = 'statusbar-item-count'
  statusBarItem.textContent = t('common.loading')

  // ---- 文件列表 ----
  const fileList: FileListHandle = createFileList({
    onStatusUpdate: (total, selected) => {
      statusBarItem.textContent = selected > 0
        ? t('file.selectedOfTotal', { selected, total })
        : t('file.totalCount', { count: total })
    },
  })

  const fileListContainer = fileList.el
  fileListContainer.classList.add('file-list-container')

  // ---- 工具栏 ----
  const toggleDetails = () => {
    detailsOpen = !detailsOpen
    detailsPanel.style.display = detailsOpen ? 'flex' : 'none'
    // 用类名而非 aria-label 定位：aria-label 是 i18n 文案，非中文环境下按文案查
    // 会查不到，导致详情面板按钮的选中态永远不更新。
    const detailsBtn = toolbar.querySelector('.toolbar-details-toggle')
    if (detailsBtn) detailsBtn.classList.toggle('active', detailsOpen)
  }

  const toolbarHandle = createFileToolbar({
    onReload: () => fileList.reload(),
    onToggleDetails: toggleDetails,
    detailsOpen,
    listContainer: fileListContainer,
  })
  const toolbar = toolbarHandle.el
  mainArea.appendChild(toolbar)

  // ---- 内容行：文件列表 + 详情面板 ----
  const contentRow = document.createElement('div')
  contentRow.className = 'explorer-content-row'
  contentRow.appendChild(fileListContainer)

  const detailsPanel = createInfoPanel()
  updateInfoPanel(detailsPanel, null)
  contentRow.appendChild(detailsPanel)

  mainArea.appendChild(contentRow)

  // ---- 状态栏 ----
  const statusBar = document.createElement('div')
  statusBar.className = 'explorer-statusbar'
  statusBar.appendChild(statusBarItem)

  const spacer = document.createElement('div')
  spacer.classList.add('flex-1')
  statusBar.appendChild(spacer)

  const spaceInfo = document.createElement('span')
  spaceInfo.className = 'statusbar-space-info'
  statusBar.appendChild(spaceInfo)

  mainArea.appendChild(statusBar)

  // ---- 拖拽上传（仅外部文件拖入时触发；支持整棵文件夹） ----
  mainArea.addEventListener('dragover', (e) => {
    // 内部文件拖拽移动时不触发上传高亮
    if (e.dataTransfer?.types.includes('application/x-scloud-files')) return
    e.preventDefault()
    mainArea.classList.add('explorer-drag-active')
  })
  mainArea.addEventListener('dragleave', (e) => {
    if (e.target === mainArea) mainArea.classList.remove('explorer-drag-active')
  })
  mainArea.addEventListener('drop', (e) => {
    // 内部文件拖拽移动时由文件列表/侧栏组件处理
    if (e.dataTransfer?.types.includes('application/x-scloud-files')) return
    e.preventDefault()
    mainArea.classList.remove('explorer-drag-active')
    if (!e.dataTransfer) return
    // collectDroppedFiles 必须在事件同步阶段调用(内部同步抓取 entries,
    // 错过同步阶段 items 即失效),这里只同步启动;建目录/入队/提示异步完成。
    void collectDroppedFiles(e.dataTransfer)
      .then(async (dropped) => {
        if (dropped.items.length === 0) return
        // enqueueUploads 内部先建相对目录再入队(后端会把 name 里的目录段
        // 拍平,不建目录会丢失结构),返回实际入队数。
        const count = await enqueueUploads(path, dropped.items)
        toast({
          message: dropped.truncated
            ? t('file.addedToQueueTruncated', { count })
            : t('file.addedToQueue', { count }),
        })
      })
      .catch((err) => {
        toast({
          message: err instanceof Error ? err.message : t('common.failed'),
          type: 'error',
        })
      })
  })

  // ===== 内容区容器 =====
  const contentWrapper = document.createElement('div')
  contentWrapper.style.cssText = 'flex:1;display:flex;flex-direction:column;overflow:hidden;min-width:0;position:relative'
  contentWrapper.appendChild(mainArea)
  container.appendChild(contentWrapper)

  // ============================================================
  // 选中变化 & 文件加载监听
  // ============================================================

  let listTotal = 0
  fileListContainer.addEventListener('scloud:selection-changed', (e) => {
    const selected = (e as CustomEvent).detail.selected
    const total = listTotal
    statusBarItem.textContent = selected > 0
      ? `已选 ${selected} 项 / 共 ${total} 项`
      : `共 ${total} 项`

    const selectedIds = Array.from(fileState.selectedIds)
    if (selectedIds.length === 1) {
      // 同 file-list.ts：ID 直接进 CSS 属性选择器必须转义
      const el = fileListContainer.querySelector('[data-id="' + CSS.escape(selectedIds[0]) + '"]') as HTMLElement | null
      const node = getNodeForElement(el) ?? null
      updateInfoPanel(detailsPanel, node)
    } else if (selectedIds.length === 0) {
      updateInfoPanel(detailsPanel, null)
    } else {
      detailsPanel.innerHTML = ''
      const header = document.createElement('div')
      header.className = 'details-header'
      const multiInfo = document.createElement('div')
      multiInfo.className = 'details-header-info'
      const title = document.createElement('div')
      title.className = 'details-header-name'
      title.textContent = t('file.selected', { count: selectedIds.length })
      multiInfo.appendChild(title)
      header.appendChild(multiInfo)
      detailsPanel.appendChild(header)
    }
  })

  fileListContainer.addEventListener('scloud:files-loaded', (e) => {
    const total = (e as CustomEvent).detail.total
    listTotal = total
    statusBarItem.textContent = t('file.totalCount', { count: total })
  })

  fileListContainer.addEventListener('scloud:reload', () => {
    fileList.reload()
  })

  // ============================================================
  // 导航核心逻辑
  // ============================================================

  function doNavigate(newPath: string): void {
    if (newPath === path) return
    path = newPath
    fileState.setPath(path)
    updateAddressBar()
    updateNavButtons()
    fileList.reload()
  }

  function updateAddressBar(): void {
    addressBarWrapper.innerHTML = ''
    addressBarWrapper.appendChild(createBreadcrumb(path))
  }

  function updateNavButtons(): void {
    backBtn.classList.toggle('disabled', !historyCanBack(history))
    fwdBtn.classList.toggle('disabled', !historyCanForward(history))
    upBtn.classList.toggle('disabled', dirname(path) === path)
  }

  // ============================================================
  // 内容区切换：files 视图 ↔ 其他页面视图
  // ============================================================

  let otherView: HTMLElement | null = null
  let isInFilesMode = true

  function showFilesView(targetPath?: string): void {
    if (otherView) { otherView.remove(); otherView = null }
    mainArea.style.display = ''
    isInFilesMode = true
    updateSidebarActive()
    if (targetPath && targetPath !== path) doNavigate(targetPath)
  }

  function showOtherView(pageEl: HTMLElement): void {
    mainArea.style.display = 'none'
    if (otherView) otherView.remove()
    const contentArea = pageEl.querySelector('.file-manager-content')
    if (contentArea) {
      // 旧式内嵌布局：滚动由布局内部的 pageContent（flex:1 + overflow-y:auto）承担，
      // 提取出的 contentArea 本身必须 overflow:hidden 防止双滚动。
      otherView = contentArea as HTMLElement
      otherView.style.overflow = 'hidden'
    } else {
      // 纯页（.page 自带 height:100% + overflow-y:auto）：滚动就在页面自身。
      // 不能设 hidden —— 会覆盖 .page 的 overflow-y:auto，列表被裁掉无法滚动。
      otherView = pageEl
      otherView.style.overflow = ''
    }
    otherView.classList.add('flex-1')
    contentWrapper.appendChild(otherView)
    isInFilesMode = false
    updateSidebarActive()
  }

  function updateSidebarActive(): void {
    const currentPathname = window.location.pathname
    sidebar.querySelectorAll('.active').forEach(el => el.classList.remove('active'))
    sidebar.querySelectorAll('[data-route]').forEach(el => {
      const route = (el as HTMLElement).dataset.route || ''
      if (route && (currentPathname === route || currentPathname.startsWith(route + '/'))) {
        el.classList.add('active')
      }
    })
    if (isFilesPath(currentPathname)) {
      const filePath = pathnameToFilePath(currentPathname)
      sidebar.querySelectorAll('[data-path]').forEach(el => {
        if ((el as HTMLElement).dataset.path === filePath) el.classList.add('active')
      })
    }
  }

  // 子路由渲染序号：快速连点侧栏时多个 async renderer 并发，
  // 没有 seq 的话"谁最后 resolve 谁写入"，显示页与 URL / 侧栏高亮不一致。
  let otherViewSeq = 0

  /** 子路由渲染失败的可见兜底（原先只打日志，界面停在上一页，用户无任何提示） */
  function subRouteErrorState(err: unknown): HTMLElement {
    const box = document.createElement('div')
    box.className = 'empty-state'
    const p = document.createElement('p')
    p.textContent = t('router.renderFailed')
    const code = document.createElement('code')
    // 错误详情用 textContent 写入，防止错误信息中的 HTML 被执行（与 router.renderError 同口径）
    code.textContent = String(err)
    box.append(p, code)
    return box
  }

  function renderToOtherView(navigatePath: string): boolean {
    const match = router.matchRoute(navigatePath)
    if (!match) return false
    const seq = ++otherViewSeq
    const result = match.renderer(match.ctx)
    const show = (el: HTMLElement | null) => {
      if (seq !== otherViewSeq) return
      if (el) showOtherView(el)
    }
    if (result instanceof Promise) {
      // 渲染抛错会变成 unhandledrejection，界面停在上一页且无任何提示。
      // 模块加载类失败先交给路由同一套一次性重载兜底（界面由重载接管），
      // 其余错误渲染可见的失败态。
      result.then(show).catch((err) => {
        if (seq !== otherViewSeq) return
        if (shouldReloadOnModuleError(err)) return
        console.error('[files] sub-route render failed:', err)
        showOtherView(subRouteErrorState(err))
      })
    } else if (result) show(result)
    return true
  }

  // ---- 导航拦截器 ----
  const prevInterceptor = router.setNavigateInterceptor(null)

  const navigateInterceptor = (navigatePath: string): boolean => {
    const url = new URL(navigatePath, window.location.origin)
    const pathname = url.pathname

    if (isFilesPath(pathname)) {
      const filePath = pathnameToFilePath(pathname)
      if (isInFilesMode && filePath === path) return true
      window.history.pushState({}, '', pathname)
      if (isInFilesMode) {
        historyPush(history, filePath)
        doNavigate(filePath)
      } else {
        historyPush(history, filePath)
        showFilesView(filePath)
      }
      return true
    }

    if (isFileManagementPath(pathname)) {
      window.history.pushState({}, '', pathname)
      renderToOtherView(navigatePath)
      return true
    }

    if (prevInterceptor) return prevInterceptor(navigatePath)
    return false
  }

  router.setNavigateInterceptor(navigateInterceptor)

  // ---- popstate 处理 ----
  // 契约:本页在捕获阶段拦截所有文件管理路径(/files /trash /favorites /recent
  // /shared /shared-by-me /granted)的 popstate,stopImmediatePropagation 后在窗口内
  // 自行渲染,浏览器历史栈仍由浏览器维护。非文件管理路径不拦截,交给
  // router 的全局 popstate 处理器。此为对 core/router 的一等公民子路由
  // 能力落地前的过渡方案;若 router 提供页面内子路由,应迁移并删除本拦截器。
  const popstateHandler = (e: PopStateEvent) => {
    const pathname = window.location.pathname

    if (!isFileManagementPath(pathname)) return

    e.stopImmediatePropagation()

    if (isFilesPath(pathname)) {
      const filePath = pathnameToFilePath(pathname)
      if (isInFilesMode) {
        if (filePath === path) return
        historySeek(history, filePath)
        doNavigate(filePath)
      } else {
        historySeek(history, filePath)
        showFilesView(filePath)
      }
    } else {
      renderToOtherView(pathname + window.location.search)
    }
  }

  window.addEventListener('popstate', popstateHandler, true)

  // ---- 导航按钮事件 ----
  backBtn.addEventListener('click', () => {
    if (historyCanBack(history)) window.history.back()
  })

  fwdBtn.addEventListener('click', () => {
    if (historyCanForward(history)) window.history.forward()
  })

  upBtn.addEventListener('click', () => {
    const parent = dirname(path)
    if (parent !== path) router.navigate(`${ROUTES.files}${encodePath(parent)}`)
  })

  updateNavButtons()

  // ---- 键盘快捷键 ----
  mainArea.tabIndex = 0
  mainArea.addEventListener('keydown', (e: KeyboardEvent) => {
    const target = e.target as HTMLElement
    if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable) return

    if (e.altKey && e.key === 'ArrowLeft') { e.preventDefault(); backBtn.click(); return }
    if (e.altKey && e.key === 'ArrowRight') { e.preventDefault(); fwdBtn.click(); return }
    if (e.altKey && e.key === 'ArrowUp') { e.preventDefault(); upBtn.click(); return }
    if (e.altKey && e.key === 'Enter') {
      e.preventDefault()
      const selectedIds = Array.from(fileState.selectedIds)
      if (selectedIds.length === 1) {
        // ID 直接进 CSS 属性选择器，未转义时含引号/方括号的 ID 会让
        // querySelector 抛 SyntaxError（与 file-list.ts 同一处理）。
        const el = fileListContainer.querySelector('[data-id="' + CSS.escape(selectedIds[0]) + '"]') as HTMLElement | null
        const node = getNodeForElement(el) ?? null
        if (node) {
          import('@/components/file/file-properties-dialog').then(({ showFilePropertiesDialog }) => {
            showFilePropertiesDialog({ node })
          })
        }
      }
      return
    }
  })

  // ---- 文件变更监听 & 清理 ----
  const onFilesChanged = (e: Event) => {
    const detail = (e as CustomEvent).detail
    if (detail?.path === path) fileList.reload()
  }
  document.addEventListener('scloud:files-changed', onFilesChanged)

  router.setCleanup(() => {
    router.setNavigateInterceptor(prevInterceptor)
    window.removeEventListener('popstate', popstateHandler, true)
    document.removeEventListener('scloud:files-changed', onFilesChanged)
    toolbarHandle.destroy()
  })

  return container
}
