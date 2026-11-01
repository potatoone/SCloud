/**
 * Desktop Icons — 桌面图标创建、加载、排序、重命名、文件右键菜单。
 */
import { createIcon } from '@/components/md'
import { router } from '@/core/router'
import { toast, confirmDialog } from '@/components/ui'
import { filesApi } from '@/lib/api/files'
import { clipboard } from '@/stores/clipboard-store'
import { createFileIcon } from '@/components/file/file-icon'
import { showContextMenu } from '@/components/file/context-menu'
import { showFilePropertiesDialog } from '@/components/file/file-properties-dialog'
import { showFilePermissionDialog } from '@/components/file/file-permission-dialog'
import type { FileNode } from '@/types/file'

import { APP_REGISTRY, DESKTOP_SHORTCUTS, openAppWindow, getDesktopPath, appName, type AppMeta } from './app-registry'
import { encodePath } from '@/lib/path'
import { relayoutIcons } from './icon-arrange'
import { auth } from '@/stores/auth-store'
import { ui } from '@/stores/ui-store'
import { t } from '@/stores/i18n-store'

/**
 * 慢速双击判定窗口（毫秒），取系统双击间隔的常见默认值 500ms。
 * 文字上第二次单击距上一次超过该窗口即为“慢速双击” → 进入就地改名；
 * 窗口内的第二下浏览器会算作快速双击（click.detail > 1）→ 保持原来的“双击打开”。
 */
const SLOW_DOUBLE_CLICK_MS = 500

/** 加载桌面内容 */
let loadDesktopSeq = 0
export async function loadDesktop(iconsArea: HTMLElement): Promise<void> {
  // 请求序号：loadDesktop 有 6 个调用点且多处未 await，并发时若都在 await 之后
  // append，会让每个图标渲染两份。seq 让旧的加载结果直接作废。
  const seq = ++loadDesktopSeq

  // 用户态未就绪时 getDesktopPath() 为 null：宁可空列表，也不去请求
  // /home/desktop 这种所有用户共享的父级目录
  const desktopPath = getDesktopPath()

  let desktopFiles: FileNode[] = []
  if (desktopPath) {
    try {
      const result = await filesApi.list({ path: desktopPath, sort: 'name', dir: 'asc' })
      desktopFiles = result.items
    } catch {
      // desktop 目录可能还不存在，忽略
    }
  }
  // 已被更新的刷新取代 → 丢弃，不做任何 DOM 变更
  if (seq !== loadDesktopSeq) return

  // 清空放在 await 之后：在途期间的第二次调用会先由 seq 判掉，
  // 不会出现"A append 全套、B 再 append 全套"的重复。
  iconsArea.innerHTML = ''

  for (const node of desktopFiles) {
    iconsArea.appendChild(createDesktopFileIcon(node))
  }

  // 固定快捷方式（文件管理始终显示，管理后台仅管理员可见；被用户移除过的跳过渲染）
  for (const app of DESKTOP_SHORTCUTS) {
    if (app.id === 'admin' && !auth.isAdmin()) continue
    if (ui.hiddenDesktopShortcuts.includes(app.id)) continue
    iconsArea.appendChild(createDesktopShortcut(app))
  }

  // 用户自建的快捷方式：按 id 从用户配置还原（桌面是每次重建的，不还原就会"刷新即消失"）
  const fixedIds = new Set(DESKTOP_SHORTCUTS.map((a) => a.id))
  for (const id of ui.desktopShortcuts) {
    if (fixedIds.has(id)) continue // 固定快捷方式已在上方渲染，避免重复
    const app = APP_REGISTRY.find((a) => a.id === id)
    if (!app) continue // 应用已下线：跳过失效 id
    if (app.id === 'admin' && !auth.isAdmin()) continue // 与固定快捷方式同一可见性规则
    iconsArea.appendChild(createDesktopShortcut(app))
  }

  // 网格布局：手动模式恢复持久化格子，自动模式铺满（新图标进空闲格）
  relayoutIcons(iconsArea)
}

/** 创建桌面文件图标（来自 /desktop 目录） */
export function createDesktopFileIcon(node: FileNode): HTMLElement {
  const icon = document.createElement('div')
  icon.className = 'desktop-icon'
  icon.tabIndex = 0
  icon.dataset.path = node.path
  icon.dataset.type = node.type

  const img = document.createElement('div')
  // 文件/文件夹都带右下角类型标记点（.is-shortcut 才不带，见 _desktop.css）
  img.className = 'desktop-icon-img'
  // 桌面图标统一 22px（与文件管理器列表视图 20px 接近，略大以适配圆底留白）
  const fileIcon = createFileIcon(node, 22)
  // 清空内联色：让类别色（固定彩色，见 _file-list.css 的 --scloud-file-color-*）生效
  fileIcon.style.color = ''
  img.appendChild(fileIcon)
  icon.appendChild(img)

  const label = document.createElement('div')
  label.className = 'desktop-icon-label'
  label.textContent = node.name
  icon.appendChild(label)

  // 慢速双击文字区域 → 就地重命名（Windows 行为）。
  // 判定：文字上第二次单击若不在双击窗口内即为“慢速”，进入改名；
  // 快速双击的第二下 click.detail > 1，直接取消待执行的改名，仍交给 dblclick 打开文件。
  let renameTimer: number | undefined
  label.addEventListener('click', (e) => {
    if (e.ctrlKey || e.metaKey || e.shiftKey) return
    if (e.detail > 1) {
      window.clearTimeout(renameTimer)
      return
    }
    // 首次单击只负责选中，不进入改名
    if (!icon.classList.contains('selected')) return
    window.clearTimeout(renameTimer)
    renameTimer = window.setTimeout(() => {
      // 等待期间可能已点空白取消选中、或桌面已刷新替换掉该图标
      if (icon.isConnected && icon.classList.contains('selected')) showRenameInput(icon, node)
    }, SLOW_DOUBLE_CLICK_MS)
  })

  // 单击选中（Ctrl+Click 多选）
  icon.addEventListener('click', (e) => {
    e.stopPropagation()
    if (e.ctrlKey || e.metaKey) {
      // Ctrl 多选：切换选中状态
      icon.classList.toggle('selected')
    } else {
      // 普通单击：清除其他选中，选中当前
      document.querySelectorAll('.desktop-icon.selected').forEach((el) => el.classList.remove('selected'))
      icon.classList.add('selected')
    }
  })

  // 打开（双击 / 键盘 Enter、Space）
  const open = () => {
    if (node.type === 'dir') {
      openAppWindow(APP_REGISTRY[0], `/files${node.path}`)
    } else {
      router.navigate(`/editor${encodePath(node.path)}`)
    }
  }
  icon.addEventListener('dblclick', (e) => {
    e.stopPropagation()
    // 改名输入框里双击是选词，不应打开文件
    if ((e.target as HTMLElement).closest('.desktop-icon-rename')) return
    open()
  })
  icon.addEventListener('keydown', (e: KeyboardEvent) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      e.stopPropagation()
      open()
    }
  })

  // 右键
  icon.addEventListener('contextmenu', (e) => {
    e.preventDefault()
    e.stopPropagation()
    if (!icon.classList.contains('selected')) {
      document.querySelectorAll('.desktop-icon.selected').forEach((el) => el.classList.remove('selected'))
      icon.classList.add('selected')
    }
    showFileContextMenu(e, node, icon)
  })

  return icon
}

/** 创建桌面快捷方式图标（固定入口） */
export function createDesktopShortcut(app: AppMeta, onClick?: () => void): HTMLElement {
  const icon = document.createElement('div')
  icon.className = 'desktop-icon desktop-shortcut'
  icon.tabIndex = 0
  icon.dataset.app = app.id

  const img = document.createElement('div')
  img.className = 'desktop-icon-img is-shortcut'
  const iconEl = createIcon(app.icon)
  // 与文件/文件夹图标统一尺寸（桌面图标统一 22px，样式见 _desktop.css 的 .desktop-icon-img .scloud-icon）
  img.appendChild(iconEl)
  icon.appendChild(img)

  const label = document.createElement('div')
  label.className = 'desktop-icon-label'
  label.textContent = appName(app)
  icon.appendChild(label)

  icon.addEventListener('click', (e) => {
    e.stopPropagation()
    if (e.ctrlKey || e.metaKey) {
      icon.classList.toggle('selected')
    } else {
      document.querySelectorAll('.desktop-icon.selected').forEach((el) => el.classList.remove('selected'))
      icon.classList.add('selected')
    }
  })

  // 打开（双击 / 键盘 Enter、Space）
  const open = () => {
    if (onClick) { onClick(); return }
    openAppWindow(app)
  }
  icon.addEventListener('dblclick', (e) => {
    e.stopPropagation()
    open()
  })
  icon.addEventListener('keydown', (e: KeyboardEvent) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      e.stopPropagation()
      open()
    }
  })

  // 右键：移除快捷方式。多选时对整组选中的快捷方式生效（文件图标不参与，避免误删用户文件）。
  // 固定项记"已隐藏"、自建项从 id 列表里删，两种都要落盘，否则下次 loadDesktop 又会建回来。
  icon.addEventListener('contextmenu', (e) => {
    e.preventDefault()
    e.stopPropagation()
    if (!icon.classList.contains('selected')) {
      document.querySelectorAll('.desktop-icon.selected').forEach((el) => el.classList.remove('selected'))
      icon.classList.add('selected')
    }
    const area = icon.parentElement
    const selected = area ? Array.from(area.querySelectorAll<HTMLElement>('.desktop-shortcut.selected')) : []
    const targets = selected.length > 0 ? selected : [icon]
    showContextMenu(e, (menu) => {
      menu.item({
        icon: 'delete',
        label: targets.length > 1 ? `${t('desktop.removeShortcut')} (${targets.length})` : t('desktop.removeShortcut'),
        danger: true,
        onClick: () => {
          removeShortcutIcons(targets)
          if (area) relayoutIcons(area)
          toast({
            message: targets.length === 1
              ? t('desktop.shortcutRemoved', { name: appName(app) })
              : t('desktop.shortcutsRemoved', { count: targets.length }),
          })
        },
      })
      return menu
    })
  })

  return icon
}

/** 排序桌面图标 */
export function sortDesktopIcons(iconsArea: HTMLElement): void {
  const shortcuts = Array.from(iconsArea.querySelectorAll('.desktop-shortcut'))
  const files = Array.from(iconsArea.querySelectorAll<HTMLDivElement>('.desktop-icon:not(.desktop-shortcut)'))
  files.sort((a, b) => {
    const aName = a.querySelector('.desktop-icon-label')?.textContent || ''
    const bName = b.querySelector('.desktop-icon-label')?.textContent || ''
    const aDir = a.dataset.type === 'dir' ? 0 : 1
    const bDir = b.dataset.type === 'dir' ? 0 : 1
    if (aDir !== bDir) return aDir - bDir
    return aName.localeCompare(bName)
  })
  files.forEach((el) => iconsArea.appendChild(el))
  shortcuts.forEach((el) => iconsArea.appendChild(el))
  relayoutIcons(iconsArea)
  toast({ message: t('desktop.iconsArranged') })
}

/** 内联重命名输入框（原生 input，不用 md 组件：md 输入框在 80px 图标格里会溢出、文字被裁） */
export function showRenameInput(iconEl: HTMLElement, node: FileNode): void {
  const label = iconEl.querySelector('.desktop-icon-label') as HTMLElement
  if (!label) return
  const oldName = label.textContent || ''

  const input = document.createElement('input')
  input.type = 'text'
  input.className = 'desktop-icon-rename'
  input.value = oldName
  input.spellcheck = false
  // 顶掉 label 的位置，而不是塞进 label 里：label 是 line-clamp + overflow:hidden
  // 的两行盒，子元素会被裁切；且替换后高度一致，不会搅乱图标网格
  label.replaceWith(input)
  setTimeout(() => { input.focus(); input.select() }, 0)

  let finished = false
  /** 退出改名态：还原 label（取消或空名时用原名） */
  const exitRename = (name: string): void => {
    label.textContent = name
    input.replaceWith(label)
  }
  const finish = async () => {
    // Enter 与 blur 都会触发 finish，加标志防止重命名请求双发
    if (finished) return
    finished = true
    const newName = input.value.trim()
    exitRename(newName || oldName)
    if (newName && newName !== oldName) {
      try {
        await filesApi.rename(node.path, newName)
        toast({ message: t('desktop.renamed') })
        // 路径已变化：刷新桌面，避免图标上挂着的旧节点（右键/双击）继续用旧路径
        const area = iconEl.parentElement
        if (area) void loadDesktop(area)
      } catch { toast({ message: t('desktop.renameFailed'), type: 'error' }); label.textContent = oldName }
    }
  }
  input.addEventListener('keydown', (e: KeyboardEvent) => {
    e.stopPropagation()
    if (e.key === 'Enter') finish()
    else if (e.key === 'Escape') { finished = true; exitRename(oldName) }
  })
  input.addEventListener('blur', finish)
}

/** 图标显示名（label 文本） */
function iconLabel(el: HTMLElement): string {
  return (el.querySelector('.desktop-icon-label')?.textContent ?? '').trim()
}

/**
 * 从桌面移除快捷方式图标（不做确认，由调用方负责）：
 * 固定项记入 hiddenDesktopShortcuts（可从创建菜单加回），自建项从 id 列表删除。
 */
function removeShortcutIcons(icons: HTMLElement[]): void {
  const hidden = new Set(ui.hiddenDesktopShortcuts)
  const removedIds = new Set(icons.map((el) => el.dataset.app).filter((id): id is string => !!id))
  for (const el of icons) {
    const id = el.dataset.app
    if (!id) continue
    if (DESKTOP_SHORTCUTS.some((a) => a.id === id)) hidden.add(id)
    el.remove()
  }
  ui.setHiddenDesktopShortcuts([...hidden])
  ui.setDesktopShortcuts(ui.desktopShortcuts.filter((id) => !removedIds.has(id)))
}

/**
 * 删除桌面图标（支持多选，右键菜单 / Delete 键共用）：
 * - 文件/文件夹（data-path）→ 移入回收站，可恢复
 * - 快捷方式（data-app）→ 从桌面移除（固定项记隐藏）
 *
 * @returns 是否真的执行了删除（用户取消或无有效目标返回 false）
 */
export async function deleteDesktopIcons(icons: HTMLElement[]): Promise<boolean> {
  const targets = icons.filter((el) => el.isConnected && (el.dataset.path || el.dataset.app))
  if (targets.length === 0) return false
  // 先记住图标区与名字：下面会移除节点，之后再取 parentElement / label 就晚了
  const area = targets[0].parentElement
  const singleName = targets.length === 1 ? iconLabel(targets[0]) : ''

  const ok = await confirmDialog({
    title: t('file.deleteConfirm'),
    content: targets.length === 1
      ? t('file.confirmDeleteSingle', { name: singleName })
      : t('file.confirmDelete', { count: targets.length }),
  })
  if (!ok) return false

  const files = targets.filter((el) => el.dataset.path)
  const shortcuts = targets.filter((el) => !el.dataset.path)
  if (files.length > 0) {
    try {
      await filesApi.delete(files.map((el) => el.dataset.path as string))
    } catch {
      toast({ message: t('file.deleteFailed'), type: 'error' })
      return false
    }
  }
  if (shortcuts.length > 0) removeShortcutIcons(shortcuts)
  for (const el of files) el.remove()
  if (area) relayoutIcons(area)

  if (files.length > 0) toast({ message: t('file.deletedToTrash') })
  else if (shortcuts.length === 1) toast({ message: t('desktop.shortcutRemoved', { name: singleName }) })
  else toast({ message: t('desktop.shortcutsRemoved', { count: shortcuts.length }) })
  return true
}

/** 桌面文件/文件夹右键菜单 — 完整操作集 */
function showFileContextMenu(e: MouseEvent, node: FileNode, iconEl: HTMLElement): void {
  showContextMenu(e, (menu) => {
    // ===== 打开 =====
    if (node.type === 'dir') {
      menu.item({
        icon: 'folder_open', label: t('file.preview'), shortcut: 'Enter', onClick: () => openAppWindow(APP_REGISTRY[0], `/files${node.path}`),
      })
    } else {
      menu.submenu({
        icon: 'open_in_new', label: t('desktop.openWith'), items: (sub) => {
          sub.item({ icon: 'edit_note', label: t('desktop.textEditor'), onClick: () => router.navigate(`/editor${encodePath(node.path)}`) })
          sub.item({ icon: 'download', label: t('desktop.downloadLocal'), onClick: async () => {
            try {
              const { downloadFile: dl } = await import('@/lib/api/files')
              await dl(node.path); toast({ message: t('file.downloadStarted') })
            } catch { toast({ message: t('file.downloadFailed'), type: 'error' }) }
          }})
          return sub
        },
      })
    }

    // 转换为可编辑格式（原生 office → 自研格式，产物为新文件）
    if (/\.(docx|xlsx|pptx)$/i.test(node.name)) {
      menu.item({
        icon: 'edit_document', label: t('office.convert') + '...', onClick: () => {
          void import('@/components/office/convert-dialog').then((m) => m.openConvertDialog(node))
        },
      })
    }

    menu.separator()

    // ===== 剪贴板 =====
    menu.item({
      icon: 'content_copy', label: t('file.copyVerb'), shortcut: 'Ctrl+C', onClick: () => {
        clipboard.set([node], 'copy', node.parentPath || '/')
        toast({ message: t('file.copied', { count: 1 }) })
      },
    })
    menu.item({
      icon: 'content_cut', label: t('file.cutVerb'), shortcut: 'Ctrl+X', onClick: () => {
        clipboard.set([node], 'cut', node.parentPath || '/')
        toast({ message: t('file.cut', { count: 1 }) })
      },
    })

    menu.separator()

    // ===== 编辑 =====
    menu.item({
      icon: 'drive_file_rename_outline', label: t('file.rename'), shortcut: 'F2', onClick: () => showRenameInput(iconEl, node),
    })
    // 删除作用于整组选中项（右键对象不在选中集里时，只删它自己）
    const area = iconEl.parentElement
    const selection = iconEl.classList.contains('selected') && area
      ? Array.from(area.querySelectorAll<HTMLElement>('.desktop-icon.selected'))
      : [iconEl]
    menu.item({
      icon: 'delete',
      label: selection.length > 1 ? `${t('file.delete')} (${selection.length})` : t('file.delete'),
      shortcut: 'Delete', danger: true,
      onClick: () => { void deleteDesktopIcons(selection) },
    })

    menu.separator()

    // ===== 高级 =====
    menu.item({
      icon: 'star_border', label: t('desktop.addFavorite'), onClick: async () => {
        try { await filesApi.favorites.add(node.path); toast({ message: t('desktop.favoriteAdded') }) }
        catch { toast({ message: t('desktop.favoriteFailed'), type: 'error' }) }
      },
    })
    // 权限管理：仅 admin 与节点 owner 可用（同后端 manageableNode 判定）
    if (auth.isAdmin() || node.ownerId === auth.user?.id) {
      menu.item({
        icon: 'security', label: t('file.permission') + '...', onClick: () => {
          showFilePermissionDialog({ node })
        },
      })
    }
    menu.item({
      icon: 'info', label: t('file.properties'), shortcut: 'Alt+Enter', onClick: () => {
        showFilePropertiesDialog({ node })
      },
    })

    return menu
  })
}
