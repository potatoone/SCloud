/**
 * 工具栏 — Explorer 风格紧凑命令栏
 *
 * 布局：[新建▼][上传][刷新] | [剪切][复制][粘贴] | [删除][重命名][下载][分享][压缩] | ←spacer→ | [排序▼][视图▼][详情]
 * 选中文件后中间操作组自动激活。
 *
 * 路径从 fileState.currentPath 动态读取，导航时无需重建工具栏。
 */
import '@/components/md'
import { createIcon, createCompactIconBtn, setIcon } from '@/components/md'

import { SORT_OPTIONS, type SortKey, type SortDir } from '@/lib/constants'
import { fileState, fileStore } from '@/stores/file-store'
import { ui } from '@/stores/ui-store'
import { upload } from '@/stores/upload-store'
import { clipboard } from '@/stores/clipboard-store'
import { filesApi } from '@/lib/api/files'
import { downloadManager } from '@/core/download-manager'
import { getNodeForElement } from '@/lib/dom-node-map'
import { enqueueUploads } from '@/lib/upload/enqueue'
import { showShareCreateDialog } from '@/components/share/share-create-dialog'
import { getMimeByName } from '@/lib/mime'
import type { FileNode } from '@/types/file'
import { toast, inputDialog, confirmDialog } from '@/components/ui'
import { t } from '@/stores/i18n-store'
import { createOfficeDocument } from '@/components/office/create-office'
import { OFFICE_EXT_ICON } from '@/components/file/file-icon'
import { availableFileName, joinPath } from '@/lib/file-names'
import { waitUploadDone } from '@/lib/upload/wait'
import { requestInlineRename, startInlineRename } from './file-list-rename'

export interface FileToolbarOptions {
  onReload?: () => void
  /** 详情面板切换回调 */
  onToggleDetails?: () => void
  detailsOpen?: boolean
  /** 文件列表容器：新建后就地改名（内联重命名）与定位新项使用 */
  listContainer?: HTMLElement
}

export interface FileToolbarHandle {
  el: HTMLElement
  /** 退订 store 订阅并断开观察器（页面 cleanup 时调用） */
  destroy(): void
}

export function createFileToolbar(opts: FileToolbarOptions): FileToolbarHandle {
  const toolbar = document.createElement('div')
  toolbar.className = 'explorer-toolbar'

  // ===== 左组：文件操作 =====
  const leftGroup = document.createElement('div')
  leftGroup.className = 'toolbar-group'

  // 新建（下拉：文件夹 / 文本文件）
  const newBtn = createToolbarBtn(t('file.newFile'), 'add', true)
  newBtn.dataset.testid = 'file-new'
  newBtn.addEventListener('click', (e) => {
    e.stopPropagation()
    showNewMenu(newBtn, opts)
  })
  leftGroup.appendChild(newBtn)

  // 上传
  const uploadBtn = createToolbarBtn(t('file.upload'), 'upload', false, () => triggerFileInput(false))
  uploadBtn.dataset.testid = 'file-upload'
  leftGroup.appendChild(uploadBtn)
  // 上传文件夹（保持目录结构入队，见 lib/upload/enqueue.ts）
  leftGroup.appendChild(createToolbarBtn(t('file.uploadFolder'), 'drive_folder_upload', false, () => triggerFileInput(true)))

  // 刷新
  leftGroup.appendChild(createIconBtn('refresh', t('common.refresh'), () => opts.onReload?.()))

  leftGroup.appendChild(createDivider())
  toolbar.appendChild(leftGroup)

  // ===== 中组：剪贴板 + 编辑（需要选中才可用） =====
  const midGroup = document.createElement('div')
  midGroup.className = 'toolbar-group'

  midGroup.appendChild(createIconBtn('content_cut', t('file.cutVerb'), () => {
    const nodes = getSelectedNodes()
    if (!nodes.length) { toast({ message: t('file.selectFirst') }); return }
    clipboard.set(nodes, 'cut', fileState.currentPath)
    toast({ message: t('file.cut', { count: nodes.length }) })
  }, true))

  midGroup.appendChild(createIconBtn('content_copy', t('file.copyVerb'), () => {
    const nodes = getSelectedNodes()
    if (!nodes.length) { toast({ message: t('file.selectFirst') }); return }
    clipboard.set(nodes, 'copy', fileState.currentPath)
    toast({ message: t('file.copied', { count: nodes.length }) })
  }, true))

  midGroup.appendChild(createIconBtn('content_paste', t('file.paste'), async () => {
    if (!clipboard.hasItems()) { toast({ message: t('file.clipboardEmpty') }); return }
    try {
      const paths = clipboard.nodes.map((n) => n.path)
      if (clipboard.mode === 'copy') {
        await filesApi.copy(paths, fileState.currentPath)
        toast({ message: t('file.pasteDone') })
      } else {
        await filesApi.move(paths, fileState.currentPath)
        toast({ message: t('file.moveDone') })
        clipboard.clear()
      }
      opts.onReload?.()
    } catch { toast({ message: t('file.pasteFailed'), type: 'error' }) }
  }))

  midGroup.appendChild(createDivider())

  midGroup.appendChild(createIconBtn('delete', t('file.delete'), async () => {
    const nodes = getSelectedNodes()
    if (!nodes.length) { toast({ message: t('file.selectFirst') }); return }
    // 保护系统配置文件夹不可删除
    if (nodes.some((n) => n.name === '.SCloud-Config')) {
      toast({ message: t('file.protectedFolder'), type: 'error' }); return
    }
    const ok = await confirmDialog({ title: t('file.deleteConfirm'), content: t('file.deleteConfirmMsg', { count: nodes.length }) })
    if (!ok) return
    try { await filesApi.delete(nodes.map((n) => n.path)); toast({ message: t('file.deletedToTrash') }); opts.onReload?.() }
    catch { toast({ message: t('file.deleteFailed'), type: 'error' }) }
  }, true))

  midGroup.appendChild(createIconBtn('drive_file_rename_outline', t('file.rename'), async () => {
    const nodes = getSelectedNodes()
    if (nodes.length !== 1) { toast({ message: t('file.selectOne') }); return }
    // 就地重命名：输入框落在文件名处（与 F2 / 右键菜单一致）
    if (opts.listContainer) startInlineRename(opts.listContainer, nodes[0], opts.onReload)
  }, true))

  midGroup.appendChild(createIconBtn('download', t('file.download'), async () => {
    const nodes = getSelectedNodes()
    if (!nodes.length) { toast({ message: t('file.selectFirst') }); return }
    for (const n of nodes) {
      if (n.type === 'file') downloadManager.start(n.path)
    }
    toast({ message: t('file.downloadStarted') })
  }, true, 'toolbar-optional'))

  midGroup.appendChild(createIconBtn('share', t('file.share'), () => {
    const nodes = getSelectedNodes()
    if (!nodes.length) { toast({ message: t('file.selectFirst') }); return }
    // 打开选项对话框（密码/有效期/下载限额）后再创建，不再直接创建无选项分享
    showShareCreateDialog({ path: nodes[0].path })
  }, true, 'toolbar-optional'))

  midGroup.appendChild(createIconBtn('folder_zip', t('file.zip'), async () => {
    const nodes = getSelectedNodes()
    if (!nodes.length) { toast({ message: t('file.selectFirst') }); return }
    const name = await inputDialog({ title: t('file.zip'), label: t('file.zipName'), placeholder: t('file.zipPlaceholder') })
    if (!name) return
    try { await filesApi.zip(nodes.map((n) => n.path), name); toast({ message: t('file.zipDone') }); opts.onReload?.() }
    catch { toast({ message: t('file.zipFailed'), type: 'error' }) }
  }, true, 'toolbar-optional'))

  toolbar.appendChild(midGroup)

  // ===== 右组：视图控制 =====
  const rightGroup = document.createElement('div')
  rightGroup.className = 'toolbar-group toolbar-group-right'

  // 排序下拉
  const sortBtn = createToolbarBtn(t('file.sort'), 'sort', true)
  sortBtn.addEventListener('click', (e) => {
    e.stopPropagation()
    showSortMenu(sortBtn, opts)
  })
  rightGroup.appendChild(sortBtn)

  // 视图切换
  const viewBtn = createIconBtn(
    ui.viewMode === 'list' ? 'view_list' : 'grid_view',
    t('file.toggleView'),
    () => {
      ui.setViewMode(ui.viewMode === 'list' ? 'grid' : 'list')
      const iconEl = viewBtn.querySelector('.scloud-icon') as HTMLElement | null
      if (iconEl) setIcon(iconEl, ui.viewMode === 'list' ? 'view_list' : 'grid_view')
      opts.onReload?.()
    },
  )
  rightGroup.appendChild(viewBtn)

  // 显示/隐藏隐藏文件
  const hiddenBtn = createIconBtn(
    ui.showHidden ? 'visibility' : 'visibility_off',
    ui.showHidden ? t('file.hideHidden') : t('file.showHidden'),
    () => {
      ui.toggleShowHidden()
      const iconEl = hiddenBtn.querySelector('.scloud-icon') as HTMLElement | null
      if (iconEl) setIcon(iconEl, ui.showHidden ? 'visibility' : 'visibility_off')
      hiddenBtn.title = ui.showHidden ? t('file.hideHidden') : t('file.showHidden')
      opts.onReload?.()
    },
  )
  if (ui.showHidden) hiddenBtn.classList.add('active')
  rightGroup.appendChild(hiddenBtn)

  // 详情面板切换
  if (opts.onToggleDetails) {
    const detailsBtn = createIconBtn('info', t('file.detailsPanel'), () => opts.onToggleDetails?.())
    detailsBtn.classList.add('toolbar-details-toggle')
    if (opts.detailsOpen) detailsBtn.classList.add('active')
    rightGroup.appendChild(detailsBtn)
  }

  toolbar.appendChild(rightGroup)

  // ===== 禁用态管理：订阅选中变化 =====
  function updateButtonStates(): void {
    const hasSelection = fileState.selectedIds.size > 0
    toolbar.querySelectorAll('[data-requires-selection]').forEach((btn) => {
      btn.classList.toggle('disabled', !hasSelection)
    })
  }

  const unsub = fileStore.subscribe(updateButtonStates)
  updateButtonStates()

  // 兜底：工具栏被移出 DOM 时自动清理（正常路径由 destroy() 显式退订）
  const observer = new MutationObserver(() => {
    if (!toolbar.isConnected) {
      unsub()
      observer.disconnect()
    }
  })
  observer.observe(toolbar.parentElement || document.body, { childList: true })

  return {
    el: toolbar,
    destroy() {
      unsub()
      observer.disconnect()
    },
  }
}

// ============================================================
// 辅助函数
// ============================================================

function getSelectedNodes(): FileNode[] {
  const container = document.querySelector('.file-list-container')
  if (!container) return []
  const ids = fileState.selectedIds
  const nodes: FileNode[] = []
  container.querySelectorAll('[data-id]').forEach((el) => {
    const id = (el as HTMLElement).dataset.id
    if (id && ids.has(id)) {
      const node = getNodeForElement(el as HTMLElement)
      if (node) nodes.push(node)
    }
  })
  return nodes
}

function createToolbarBtn(label: string, icon: string, hasDropdown: boolean, onClick?: () => void): HTMLElement {
  const btn = document.createElement('button')
  btn.className = 'toolbar-btn'
  if (hasDropdown) btn.classList.add('has-dropdown')

  const iconEl = createIcon(icon)
  btn.appendChild(iconEl)

  const labelEl = document.createElement('span')
  labelEl.textContent = label
  btn.appendChild(labelEl)

  if (hasDropdown) {
    const chevron = createIcon('arrow_drop_down')
    chevron.className = 'toolbar-btn-chevron'
    btn.appendChild(chevron)
  }

  if (onClick) btn.addEventListener('click', onClick)
  return btn
}

function createIconBtn(icon: string, title: string, onClick: () => void, requiresSelection = false, extraClass = ''): HTMLElement {
  const btn = createCompactIconBtn(icon)
  // 统一补稳定测试锚点:图标名是内部枚举,不受 i18n 文案与 CSS 重构影响
  btn.dataset.testid = 'file-' + icon
  if (extraClass) btn.classList.add(extraClass)
  btn.title = title
  btn.setAttribute('aria-label', title)
  if (requiresSelection) btn.setAttribute('data-requires-selection', '')
  btn.addEventListener('click', onClick)
  return btn
}

function createDivider(): HTMLElement {
  const div = document.createElement('div')
  div.className = 'toolbar-divider'
  return div
}

// ============================================================
// 新建菜单
// ============================================================

/** 新建后：先在渲染完成事件上登记就地改名，再触发刷新（顺序不能反） */
function reloadWithRename(opts: FileToolbarOptions, path: string): void {
  if (opts.listContainer) requestInlineRename(opts.listContainer, path)
  opts.onReload?.()
}

function showNewMenu(anchor: HTMLElement, opts: FileToolbarOptions): void {
  document.querySelectorAll('.toolbar-dropdown').forEach((m) => m.remove())

  const menu = document.createElement('div')
  menu.className = 'toolbar-dropdown'

  // 新建均以默认名先落盘，再在原位置就地改名（不弹命名对话框、不自动打开）
  const items = [
    { icon: 'create_new_folder', label: t('file.newFolderShort'), action: async () => {
      try {
        const dir = fileState.currentPath
        const name = await availableFileName(dir, t('file.newFolderDefault'))
        await filesApi.mkdir(dir, name)
        // 静默新建：不 toast，新项刷新后就地进入改名
        reloadWithRename(opts, joinPath(dir, name))
      } catch { toast({ message: t('file.mkdirFailed'), type: 'error' }) }
    }},
    { icon: 'note_add', label: t('file.newTextFile'), action: async () => {
      try {
        const dir = fileState.currentPath
        const def = t('file.newFileDefault') // 如「新建文件.txt」：拆出基名与扩展名
        const dot = def.lastIndexOf('.')
        const name = await availableFileName(
          dir,
          dot > 0 ? def.slice(0, dot) : def,
          dot > 0 ? def.slice(dot + 1) : 'txt',
        )
        const file = new File([''], name, { type: 'text/plain' })
        // 新建空文件：静默入队，只出角标不弹上传面板、不弹 toast
        const [taskId] = upload.addTasks([{ path: dir, name, size: 0, mime: getMimeByName(name), mtime: Math.floor(Date.now() / 1000), file }], { silent: true })
        await waitUploadDone(taskId) // 等落盘完成再刷新，保证新项已出现在列表里
        reloadWithRename(opts, joinPath(dir, name))
      } catch { toast({ message: t('file.uploadFailed'), type: 'error' }) }
    }},
    // 自研 office：新建空白文档/表格/演示（不自动打开编辑器，就地改名）
    ...(['swd', 'sxl', 'spt'] as const).map((kind) => ({
      icon: OFFICE_EXT_ICON[kind],
      label: t(`office.kind.${kind}`),
      action: async () => {
        const path = await createOfficeDocument(kind, fileState.currentPath)
        if (path) reloadWithRename(opts, path)
      },
    })),
  ]

  for (const item of items) {
    const el = document.createElement('div')
    el.className = 'dropdown-item'
    const ic = createIcon(item.icon); el.appendChild(ic)
    const label = document.createElement('span'); label.textContent = item.label; el.appendChild(label)
    el.addEventListener('click', () => { menu.remove(); item.action() })
    menu.appendChild(el)
  }

  const rect = anchor.getBoundingClientRect()
  menu.style.left = `${rect.left}px`
  menu.style.top = `${rect.bottom + 2}px`
  document.body.appendChild(menu)

  const close = (e: MouseEvent) => {
    if (!menu.contains(e.target as Node)) { menu.remove(); document.removeEventListener('click', close) }
  }
  setTimeout(() => document.addEventListener('click', close), 0)
}

// ============================================================
// 排序菜单
// ============================================================

function showSortMenu(anchor: HTMLElement, opts: FileToolbarOptions): void {
  document.querySelectorAll('.toolbar-dropdown').forEach((m) => m.remove())

  const menu = document.createElement('div')
  menu.className = 'toolbar-dropdown'

  for (const opt of SORT_OPTIONS) {
    const el = document.createElement('div')
    el.className = 'dropdown-item'
    if (fileState.sortBy === opt.key) el.classList.add('checked')

    const ic = createIcon(fileState.sortBy === opt.key ? 'check' : ' ')
    ic.className = 'dropdown-item-check-icon'
    el.appendChild(ic)

    const label = document.createElement('span'); label.textContent = t(opt.label); el.appendChild(label)
    el.addEventListener('click', () => {
      fileState.setSortBy(opt.key as SortKey)
      opts.onReload?.()
      menu.remove()
    })
    menu.appendChild(el)
  }

  // 分隔线
  const sep = document.createElement('div')
  sep.className = 'dropdown-separator'
  menu.appendChild(sep)

  // 升序/降序
  const ascItem = document.createElement('div')
  ascItem.className = 'dropdown-item'
  if (fileState.sortDir === 'asc') ascItem.classList.add('checked')
  const ascIcon = createIcon(fileState.sortDir === 'asc' ? 'check' : ' ')
  ascIcon.className = 'dropdown-item-check-icon'
  ascItem.appendChild(ascIcon)
  const ascLabel = document.createElement('span'); ascLabel.textContent = t('sort.asc'); ascItem.appendChild(ascLabel)
  ascItem.addEventListener('click', () => { fileState.setSortDir('asc' as SortDir); opts.onReload?.(); menu.remove() })
  menu.appendChild(ascItem)

  const descItem = document.createElement('div')
  descItem.className = 'dropdown-item'
  if (fileState.sortDir === 'desc') descItem.classList.add('checked')
  const descIcon = createIcon(fileState.sortDir === 'desc' ? 'check' : ' ')
  descIcon.className = 'dropdown-item-check-icon'
  descItem.appendChild(descIcon)
  const descLabel = document.createElement('span'); descLabel.textContent = t('sort.desc'); descItem.appendChild(descLabel)
  descItem.addEventListener('click', () => { fileState.setSortDir('desc' as SortDir); opts.onReload?.(); menu.remove() })
  menu.appendChild(descItem)

  const rect = anchor.getBoundingClientRect()
  menu.style.right = `${window.innerWidth - rect.right}px`
  menu.style.top = `${rect.bottom + 2}px`
  document.body.appendChild(menu)

  const close = (e: MouseEvent) => {
    if (!menu.contains(e.target as Node)) { menu.remove(); document.removeEventListener('click', close) }
  }
  setTimeout(() => document.addEventListener('click', close), 0)
}

// ============================================================
// 文件上传
// ============================================================

function triggerFileInput(directory: boolean): void {
  const input = document.createElement('input')
  input.type = 'file'
  input.multiple = true
  if (directory) input.setAttribute('webkitdirectory', '')
  input.style.display = 'none'
  input.addEventListener('change', () => {
    if (input.files && input.files.length > 0) {
      // 目录选择时 webkitRelativePath = "所选目录名/子路径/文件名",
      // enqueueUploads 会先建父目录、再以子目录为目标入队(后端会把 name
      // 里的目录段拍平,直接传会丢失结构)。
      void enqueueUploads(
        fileState.currentPath,
        Array.from(input.files).map((file) => ({
          file,
          relPath: file.webkitRelativePath || file.name,
        })),
      )
        .then((count) => toast({ message: t('file.addedToQueue', { count }) }))
        .catch((err) => {
          toast({
            message: err instanceof Error ? err.message : t('common.failed'),
            type: 'error',
          })
        })
    }
    input.remove()
  })
  document.body.appendChild(input)
  input.click()
}
