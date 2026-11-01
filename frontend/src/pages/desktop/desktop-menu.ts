/**
 * Desktop Menu — 桌面空白处右键菜单、新建操作、快捷方式对话框。
 */
import { createIcon } from '@/components/md'
import { toast } from '@/components/ui'
import { router } from '@/core/router'
import { ROUTES, DESKTOP_UNPINNABLE_APPS } from '@/lib/constants'
import { filesApi } from '@/lib/api/files'
import { upload } from '@/stores/upload-store'
import { clipboard } from '@/stores/clipboard-store'
import { showContextMenu, closeAllContextMenus } from '@/components/file/context-menu'
import { ui, isBingWallpaper } from '@/stores/ui-store'

import { APP_REGISTRY, DESKTOP_SHORTCUTS, getDesktopPath, appName } from './app-registry'
import { loadDesktop, sortDesktopIcons, createDesktopShortcut, showRenameInput } from './desktop-icons'
import { relayoutIcons } from './icon-arrange'
import { switchBingWallpaper } from '@/lib/wallpaper'
import { WIDGET_REGISTRY } from './widget-registry'
import { widgetActions } from '@/stores/widget-store'
import type { WidgetDefinition } from '@/types/widget'
import type { FileNode } from '@/types/file'
import { createOfficeDocument } from '@/components/office/create-office'
import { OFFICE_EXT_ICON } from '@/components/file/file-icon'
import { availableFileName, joinPath } from '@/lib/file-names'
import { waitUploadDone } from '@/lib/upload/wait'
import { basename } from '@/lib/path'
import { t } from '@/stores/i18n-store'

/** 桌面空白处右键菜单 — Windows/Mac 资源管理器风格 */
export function showDesktopContextMenu(
  e: MouseEvent,
  _container: HTMLElement,
  iconsArea: HTMLElement,
  widgetLayer?: HTMLElement,
): void {
  showContextMenu(e, (menu) => {
    // ===== 新建 =====
    menu.submenu({
      icon: 'add_circle', label: t('desktop.new'), items: (sub) => {
        sub.item({ icon: 'create_new_folder', label: t('desktop.newFolder'), onClick: () => createDesktopFolder(iconsArea) })
        sub.item({ icon: 'note_add', label: t('desktop.newTextDoc'), onClick: () => createDesktopFile(iconsArea) })
        // 自研 office：新建空白文档/表格/演示（不自动打开编辑器，新图标就地改名）
        sub.separator()
        for (const kind of ['swd', 'sxl', 'spt'] as const) {
          sub.item({ icon: OFFICE_EXT_ICON[kind], label: t(`office.kind.${kind}`), onClick: () => {
            const dir = getDesktopPath()
            if (!dir) return // 用户态未就绪：不落到 /home/desktop 共享目录
            void createOfficeDocument(kind, dir).then(async (path) => {
              if (!path) return
              await loadDesktop(iconsArea)
              beginDesktopRename(iconsArea, path)
            })
          }})
        }
        sub.separator()
        sub.item({ icon: 'insert_drive_file', label: t('desktop.shortcut'), onClick: () => showCreateShortcutDialog(iconsArea) })
        return sub
      },
    })

    // ===== 添加小组件 =====
    menu.submenu({
      icon: 'widgets', label: t('widget.add'), items: (sub) => {
        for (const def of WIDGET_REGISTRY) {
          // 每种小组件只允许一个：已在桌面上的类型灰显
          sub.item({
            icon: def.icon,
            label: t(def.nameKey),
            disabled: widgetActions.countOf(def.kind) > 0,
            onClick: () => addWidget(e, def, widgetLayer),
          })
        }
        // 已有小组件时才提供一次性清空入口
        if (widgetActions.list().length > 0) {
          sub.separator()
          sub.item({
            icon: 'clear', label: t('widget.removeAll'), danger: true, onClick: () => {
              widgetActions.clear()
              toast({ message: t('widget.cleared') })
            },
          })
        }
        return sub
      },
    })

    menu.separator()

    // ===== 粘贴 =====
    if (clipboard.hasItems()) {
      menu.item({
        icon: 'content_paste', label: t('desktop.paste'), shortcut: 'Ctrl+V',         onClick: async () => {
          const desktopPath = getDesktopPath()
          if (!desktopPath) return // 用户态未就绪：不粘贴到 /home/desktop 共享目录
          try {
            const paths = clipboard.nodes.map((n) => n.path)
            if (clipboard.mode === 'copy') {
              await filesApi.copy(paths, desktopPath)
              toast({ message: t('file.pasteDone') })
            } else {
              await filesApi.move(paths, desktopPath)
              toast({ message: t('desktop.moveDone') })
              clipboard.clear()
            }
            loadDesktop(iconsArea)
          } catch { toast({ message: t('file.pasteFailed'), type: 'error' }) }
        },
      })
      menu.separator()
    }

    // ===== 显示选项 =====
    menu.item({
      icon: 'refresh', label: t('common.refresh'), shortcut: 'F5', onClick: () => loadDesktop(iconsArea),
    })
    menu.submenu({
      icon: 'view_agenda', label: t('desktop.sortIcons'), items: (sub) => {
        // 自动排列开关：开启后图标铺满无空洞，拖拽仅改变顺序；
        // 关闭（手动网格）后可拖到任意网格位，位置持久保存
        sub.item({
          icon: ui.iconAutoArrange ? 'check_box' : 'check_box_outline_blank',
          label: t('desktop.autoArrange'),
          onClick: () => {
            ui.setIconAutoArrange(!ui.iconAutoArrange)
            relayoutIcons(iconsArea)
          },
        })
        sub.item({ icon: 'sort_by_alpha', label: t('desktop.sortByName'), onClick: () => sortDesktopIcons(iconsArea) })
        return sub
      },
    })

    menu.separator()

    // ===== 壁纸（仅 Bing 模式下显示上一张/下一张） =====
    if (isBingWallpaper(ui.wallpaper)) {
      menu.submenu({
        icon: 'wallpaper', label: t('theme.wallpaper'), items: (sub) => {
          sub.item({ icon: 'chevron_left', label: t('desktop.prevWallpaper'), onClick: () => switchBingWallpaper(-1) })
          sub.item({ icon: 'chevron_right', label: t('desktop.nextWallpaper'), onClick: () => switchBingWallpaper(1) })
          return sub
        },
      })
    }

    menu.separator()

    // ===== 锁定屏幕 =====
    menu.item({
      icon: 'lock', label: t('desktop.lockScreen'), onClick: () => {
        const redirect = encodeURIComponent(window.location.pathname + window.location.search)
        router.navigate(`${ROUTES.lockscreen}?redirect=${redirect}`)
      },
    })

    return menu
  })
}

/** 小组件摆放吸附网格（px） */
const WIDGET_SNAP = 8

/**
 * 在右键位置添加小组件。
 *
 * 以光标为中心摆放到小组件层内；每种类型只允许一个，已存在时提示且不再添加。
 * 未传入图层（如从其它入口调用）时退回到左上角起点。
 */
function addWidget(e: MouseEvent, def: WidgetDefinition, layer?: HTMLElement): void {
  // 点击子菜单项后整棵菜单树由 ContextMenu.close 的 click-item 级联统一收起
  // （见 context-menu.ts），这里无需再手动 closeAllContextMenus。
  const { w, h } = def.defaultSize
  const maxX = layer ? Math.max(0, layer.clientWidth - w) : 0
  const maxY = layer ? Math.max(0, layer.clientHeight - h) : 0

  const rawX = layer ? e.clientX - layer.getBoundingClientRect().left - w / 2 : 0
  const rawY = layer ? e.clientY - layer.getBoundingClientRect().top - h / 2 : 0

  const x = Math.max(0, Math.min(rawX, maxX))
  const y = Math.max(0, Math.min(rawY, maxY))

  const added = widgetActions.add(def.kind, {
    x: Math.round(x / WIDGET_SNAP) * WIDGET_SNAP,
    y: Math.round(y / WIDGET_SNAP) * WIDGET_SNAP,
    w,
    h,
  })
  toast({
    message: added
      ? t('widget.added', { name: t(def.nameKey) })
      : t('widget.exists', { name: t(def.nameKey) }),
  })
}

/** 新建桌面文件夹：默认名先落盘，随后在桌面图标处就地改名（不弹命名输入框） */
async function createDesktopFolder(iconsArea: HTMLElement): Promise<void> {
  const desktopPath = getDesktopPath()
  if (!desktopPath) return // 用户态未就绪：不建到 /home/desktop 共享目录
  try {
    const name = await availableFileName(desktopPath, t('file.newFolderDefault'))
    await filesApi.mkdir(desktopPath, name)
    // 静默新建：不出 toast（新图标出现并就地进入改名即反馈）
    await loadDesktop(iconsArea)
    beginDesktopRename(iconsArea, joinPath(desktopPath, name))
  } catch {
    toast({ message: t('desktop.createFailed'), type: 'error' })
  }
}

/** 新建桌面文本文件：同上（等落盘完成再刷新，保证新图标已出现） */
async function createDesktopFile(iconsArea: HTMLElement): Promise<void> {
  const desktopPath = getDesktopPath()
  if (!desktopPath) return // 用户态未就绪：不上传进 /home/desktop 共享目录
  try {
    const def = t('file.newFileDefault') // 如「新建文件.txt」：拆出基名与扩展名
    const dot = def.lastIndexOf('.')
    const name = await availableFileName(
      desktopPath,
      dot > 0 ? def.slice(0, dot) : def,
      dot > 0 ? def.slice(dot + 1) : 'txt',
    )
    const file = new File([''], name, { type: 'text/plain' })
    // 新建空文件是瞬时任务：静默入队，只在上传球出角标，不顶出上传面板、不弹 toast
    const [taskId] = upload.addTasks([{ path: desktopPath, name, size: 0, mime: 'text/plain', mtime: Math.floor(Date.now() / 1000), file }], { silent: true })
    await waitUploadDone(taskId)
    await loadDesktop(iconsArea)
    beginDesktopRename(iconsArea, joinPath(desktopPath, name))
  } catch {
    toast({ message: t('desktop.createFailed'), type: 'error' })
  }
}

/** 定位新建的桌面图标并进入就地改名（找不到时静默跳过，用户可沿用默认名） */
function beginDesktopRename(iconsArea: HTMLElement, path: string): void {
  const el = iconsArea.querySelector<HTMLElement>('.desktop-icon[data-path="' + CSS.escape(path) + '"]')
  if (!el) return
  showRenameInput(el, { path, name: basename(path) } as FileNode)
}

/** 显示创建快捷方式对话框 */
function showCreateShortcutDialog(iconsArea: HTMLElement): void {
  closeAllContextMenus()

  const overlay = document.createElement('div')
  overlay.style.cssText = [
    'position:fixed', 'inset:0', 'background:rgba(0,0,0,0.4)', 'z-index:10000',
    'display:flex', 'align-items:center', 'justify-content:center',
  ].join(';')

  const dialog = document.createElement('div')
  dialog.style.cssText = [
    'background:var(--md-sys-color-surface-container-high)', 'border-radius:16px',
    'box-shadow:var(--scloud-elevation-panel, 0 8px 24px rgba(0,0,0,0.18))', 'padding:24px',
    'min-width:320px', 'max-width:400px', 'display:flex', 'flex-direction:column', 'gap:16px',
  ].join(';')

  const title = document.createElement('h3')
  title.textContent = t('desktop.createShortcut')
  title.style.cssText = 'margin:0;font-size:18px;font-weight:600;color:var(--md-sys-color-on-surface)'
  dialog.appendChild(title)

  const list = document.createElement('div')
  list.style.cssText = 'display:flex;flex-direction:column;gap:4px;max-height:300px;overflow-y:auto'

  for (const app of APP_REGISTRY) {
    // 不允许固定到桌面的应用不在弹窗里出现（产品已判定其桌面快捷方式无用）
    if (DESKTOP_UNPINNABLE_APPS.includes(app.id)) continue
    const item = document.createElement('div')
    item.style.cssText = [
      'display:flex', 'align-items:center', 'gap:12px', 'padding:10px 12px',
      'border-radius:8px', 'cursor:pointer', 'font-size:14px',
      'color:var(--md-sys-color-on-surface)', 'transition:background 0.15s',
    ].join(';')
    item.addEventListener('mouseenter', () => { item.style.background = 'var(--md-sys-color-surface-container-highest)' })
    item.addEventListener('mouseleave', () => { item.style.background = '' })

    const ic = createIcon(app.icon)
    ic.style.fontSize = 'var(--scloud-icon-lg)'
    ic.style.color = 'var(--md-sys-color-primary)'
    item.appendChild(ic)

    const label = document.createElement('span')
    label.textContent = appName(app)
    item.appendChild(label)

    item.addEventListener('click', () => {
      const isFixed = DESKTOP_SHORTCUTS.some((a) => a.id === app.id)
      // 已在桌面（固定项未隐藏，或自建项已创建）：不重复添加
      const existed = isFixed
        ? !ui.hiddenDesktopShortcuts.includes(app.id)
        : ui.desktopShortcuts.includes(app.id)
      if (existed) {
        toast({ message: t('widget.exists', { name: appName(app) }) })
        overlay.remove()
        return
      }
      // 必须写进用户配置：桌面每次都由 loadDesktop 重建，只往 DOM 追加会"刷新即消失"
      if (isFixed) {
        // 加回被移除的固定快捷方式 = 取消隐藏
        ui.setHiddenDesktopShortcuts(ui.hiddenDesktopShortcuts.filter((id) => id !== app.id))
      } else {
        ui.setDesktopShortcuts([...ui.desktopShortcuts, app.id])
      }
      iconsArea.appendChild(createDesktopShortcut(app))
      // 新图标走一次网格布局：手动模式找空闲格并持久化，避免叠在已有图标上
      relayoutIcons(iconsArea)
      toast({ message: t('desktop.shortcutCreated', { name: appName(app) }) })
      overlay.remove()
    })

    list.appendChild(item)
  }

  dialog.appendChild(list)

  const btnRow = document.createElement('div')
  btnRow.style.cssText = 'display:flex;justify-content:flex-end;gap:8px'
  const cancelBtn = document.createElement('md-text-button')
    cancelBtn.textContent = t('common.cancel')
  cancelBtn.addEventListener('click', () => overlay.remove())
  btnRow.appendChild(cancelBtn)
  dialog.appendChild(btnRow)

  overlay.appendChild(dialog)
  document.body.appendChild(overlay)

  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) overlay.remove()
  })
}
