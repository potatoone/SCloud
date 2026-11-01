/**
 * 桌面页 — /desktop
 *
 * 桌面 = 个人空间 /home/{user}/desktop 目录的可视化。
 * 桌面图标就是该目录里的文件和文件夹。
 * 右键菜单：新建文件夹/文件、排列图标、刷新、更换壁纸。
 * 双击文件夹 → 文件管理窗口打开该目录；双击文件 → 编辑器打开。
 * 快捷方式（文件管理、管理后台）固定显示在末尾。
 */
import '@/components/md'

import { router } from '@/core/router'
import { windowManager } from '@/components/window-manager'
import { ui } from '@/stores/ui-store'
import { consumePendingPath } from '@/core/pending-path'

import { navigateInterceptor } from './desktop/app-registry'
import { applyWallpaper, syncWallpaperToBody, changeWallpaper, extractFromWallpaper, applyWallpaperBlur, refreshIconBackgrounds } from '@/lib/wallpaper'
import { loadDesktop, deleteDesktopIcons } from './desktop/desktop-icons'
import { showDesktopContextMenu } from './desktop/desktop-menu'
import { enableDesktopDragSelect } from './desktop/desktop-drag'
import { enableIconDragging, relayoutIcons } from './desktop/icon-arrange'
import { createWidgetLayer } from './desktop/widget-layer'
import { createEmptyState } from '@/components/ui'
import { t } from '@/stores/i18n-store'

export function createDesktopPage(_ctx?: unknown): HTMLElement {
  const container = document.createElement('div')
  container.className = 'scloud-desktop-page'
  container.tabIndex = 0
  container.style.cssText = 'height:100%;position:relative;overflow:clip;overflow-clip-margin:2px;outline:none'

  // 壁纸
  const wallpaper = document.createElement('div')
  wallpaper.className = 'desktop-wallpaper'
  applyWallpaper(wallpaper, ui.wallpaper)
  syncWallpaperToBody(ui.wallpaper)
  container.appendChild(wallpaper)

  // 监听主题面板的壁纸切换事件
  const onWallpaperChange = () => {
    applyWallpaper(wallpaper, ui.wallpaper)
    syncWallpaperToBody(ui.wallpaper)
  }
  window.addEventListener('scloud-wallpaper-change', onWallpaperChange)

  // 监听主题面板的循环切换壁纸
  const onWallpaperShuffle = () => {
    changeWallpaper()
    applyWallpaper(wallpaper, ui.wallpaper)
    syncWallpaperToBody(ui.wallpaper)
  }
  window.addEventListener('scloud-wallpaper-shuffle', onWallpaperShuffle)

  // 监听主题面板的从壁纸取色
  const onWallpaperExtract = () => {
    extractFromWallpaper()
  }
  window.addEventListener('scloud-wallpaper-extract', onWallpaperExtract)

  // 初始化壁纸模糊状态（直接传入元素引用，此时元素尚未挂载到 DOM）
  applyWallpaperBlur(wallpaper)

  // 监听主题面板的壁纸模糊/强度/遮罩切换
  const onWallpaperBlurChange = () => {
    applyWallpaperBlur()
  }
  window.addEventListener('scloud-wallpaper-blur-change', onWallpaperBlurChange)
  // 视口变化时重算壁纸模糊的放大系数（与视口短边相关，锁屏同口径）
  window.addEventListener('resize', onWallpaperBlurChange)

  // 图标区
  const iconsArea = document.createElement('div')
  iconsArea.className = 'desktop-icons'
  container.appendChild(iconsArea)

  // 小组件层（在图标之上、窗口之下）
  const widgetLayer = createWidgetLayer()
  container.appendChild(widgetLayer.el)

  // 窗口层
  const windowLayer = document.createElement('div')
  windowLayer.className = 'scloud-window-layer'
  container.appendChild(windowLayer)

  windowManager.mount(windowLayer)
  router.setNavigateInterceptor(navigateInterceptor)

  // 加载桌面内容
  // loadDesktop 只 try 了 filesApi.list；之后的 createDesktopFileIcon / relayoutIcons
  // 若抛错，没有 .catch 会变成未处理的 Promise 拒绝，桌面停在空白且不报错。
  loadDesktop(iconsArea)
    .then(refreshIconBackgrounds)
    .catch((err) => {
      console.error('[desktop] loadDesktop failed:', err)
      iconsArea.appendChild(createEmptyState(t('desktop.loadFailed'), 'error_outline'))
    })

  // 窗口尺寸变化或图标区滚动后，网格列数/图标背后的壁纸区域变了，重新布局并采样
  let iconRefreshTimer: number | undefined
  const scheduleIconRefresh = () => {
    window.clearTimeout(iconRefreshTimer)
    iconRefreshTimer = window.setTimeout(() => {
      relayoutIcons(iconsArea)
      refreshIconBackgrounds()
    }, 150)
  }
  window.addEventListener('resize', scheduleIconRefresh)
  iconsArea.addEventListener('scroll', scheduleIconRefresh)

  // 刷新后恢复：如果有待打开的路径，自动打开对应应用窗口（消费后清空，避免重复打开）
  const pending = consumePendingPath()
  if (pending) {
    navigateInterceptor(pending)
  }

  // 启用拖拽框选
  enableDesktopDragSelect(container)

  // 自由摆放模式下支持拖动图标
  enableIconDragging(iconsArea)

  // 右键菜单
  container.addEventListener('contextmenu', (e) => {
    const target = e.target as HTMLElement
    // 图标 / 窗口 / 小组件各自提供右键菜单，桌面菜单只在空白处弹出
    if (target.closest('.desktop-icon') || target.closest('.scloud-window') || target.closest('.desktop-widget')) return
    e.preventDefault()
    showDesktopContextMenu(e, container, iconsArea, widgetLayer.el)
  })

  // 单击空白取消选中（拖拽产生的 click 不处理）
  container.addEventListener('click', (e) => {
    const target = e.target as HTMLElement
    if (!target.closest('.desktop-icon')) {
      container.querySelectorAll('.desktop-icon.selected').forEach((el) => el.classList.remove('selected'))
    }
  })

  // 键盘：Ctrl+A 全选，Delete 删除选中（多选），Esc 取消选中
  container.addEventListener('keydown', (e: KeyboardEvent) => {
    // 焦点落在窗口内（office 编辑器 / 输入框等）时，Ctrl+A 等交给对应组件处理，
    // 桌面不再误触"全选图标"（表格里的 Ctrl+A 会冒泡到这里）
    const t = e.target as HTMLElement | null
    if (t && (t.closest('.scloud-window') || t.closest('input, textarea, select, [contenteditable="true"]'))) return
    if ((e.ctrlKey || e.metaKey) && e.key === 'a') {
      e.preventDefault()
      container.querySelectorAll('.desktop-icon').forEach((el) => el.classList.add('selected'))
    } else if (e.key === 'Delete') {
      const selected = Array.from(container.querySelectorAll<HTMLElement>('.desktop-icon.selected'))
      if (selected.length === 0) return
      e.preventDefault()
      void deleteDesktopIcons(selected)
    } else if (e.key === 'Escape') {
      container.querySelectorAll('.desktop-icon.selected').forEach((el) => el.classList.remove('selected'))
    }
  })

  router.setCleanup(() => {
    router.setNavigateInterceptor(null)
    windowManager.unmount()
    widgetLayer.destroy()
    window.removeEventListener('scloud-wallpaper-change', onWallpaperChange)
    window.removeEventListener('scloud-wallpaper-shuffle', onWallpaperShuffle)
    window.removeEventListener('scloud-wallpaper-extract', onWallpaperExtract)
    window.removeEventListener('scloud-wallpaper-blur-change', onWallpaperBlurChange)
    window.removeEventListener('resize', onWallpaperBlurChange)
    window.removeEventListener('resize', scheduleIconRefresh)
    iconsArea.removeEventListener('scroll', scheduleIconRefresh)
    window.clearTimeout(iconRefreshTimer)
  })

  return container
}
