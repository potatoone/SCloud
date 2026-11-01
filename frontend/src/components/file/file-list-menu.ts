/**
 * File List Menu — 文件列表右键菜单。
 */
import type { FileNode } from '@/types/file'
import { router } from '@/core/router'
import { ROUTES } from '@/lib/constants'
import { encodePath } from '@/lib/path'
import { fileState } from '@/stores/file-store'
import { clipboard } from '@/stores/clipboard-store'
import { filesApi } from '@/lib/api/files'
import { downloadManager } from '@/core/download-manager'
import { toast, confirmDialog, inputDialog } from '@/components/ui'
import { upload } from '@/stores/upload-store'
import { getMimeByName } from '@/lib/mime'
import { isAudio } from '@/lib/mime'
import { showShareCreateDialog } from '@/components/share/share-create-dialog'
import { showContextMenu } from './context-menu'
import { showFilePropertiesDialog } from './file-properties-dialog'
import { showFilePermissionDialog } from './file-permission-dialog'
import { auth } from '@/stores/auth-store'
import { t } from '@/stores/i18n-store'
import { createOfficeDocument } from '@/components/office/create-office'
import { availableFileName, joinPath } from '@/lib/file-names'
import { OFFICE_EXT_ICON } from '@/components/file/file-icon'
import { waitUploadDone } from '@/lib/upload/wait'

import type { FileListOptions } from './file-list-types'
import { getSelectedNodes, handleFileOpen } from './file-list-types'
import { requestInlineRename, startInlineRename } from './file-list-rename'

/** 文件右键菜单 */
export function showFileRowContextMenu(e: MouseEvent, node: FileNode, opts: FileListOptions, container: HTMLElement): void {
  const selectedNodes = getSelectedNodes(container, node)
  const isMultiSelect = selectedNodes.length > 1

  showContextMenu(e, (menu) => {
    // Win11 命令行：剪切/复制/粘贴/重命名 无文字图标钮
    menu.commandRow([
      { icon: 'content_cut', label: t('file.cutVerb'), shortcut: 'Ctrl+X', onClick: () => {
        clipboard.set(selectedNodes, 'cut', fileState.currentPath)
        toast({ message: t('file.cut', { count: selectedNodes.length }) })
      }},
      { icon: 'content_copy', label: t('file.copyVerb'), shortcut: 'Ctrl+C', onClick: () => {
        clipboard.set(selectedNodes, 'copy', fileState.currentPath)
        toast({ message: t('file.copied', { count: selectedNodes.length }) })
      }},
      { icon: 'content_paste', label: t('file.paste'), shortcut: 'Ctrl+V',
        enabled: () => clipboard.hasItems(),
        onClick: async () => {
          try {
            const paths = clipboard.nodes.map((n) => n.path)
            if (clipboard.mode === 'copy') { await filesApi.copy(paths, fileState.currentPath); toast({ message: t('file.pasteDone') }) }
            else { await filesApi.move(paths, fileState.currentPath); toast({ message: t('file.moveDone') }); clipboard.clear() }
            container.dispatchEvent(new CustomEvent('scloud:reload'))
          } catch { toast({ message: t('file.pasteFailed'), type: 'error' }) }
        }},
      { icon: 'drive_file_rename_outline', label: t('file.rename'), shortcut: 'F2',
        enabled: () => !isMultiSelect,
        onClick: () => {
          // 就地重命名：输入框落在文件名处（与 F2、新建流程一致）
          startInlineRename(container, node, () => container.dispatchEvent(new CustomEvent('scloud:reload')))
        }},
    ])

    menu.separator()

    if (!isMultiSelect) {
      if (node.type === 'dir') {
        menu.item({ icon: 'folder_open', label: t('file.preview'), shortcut: 'Enter', onClick: () => router.navigate(`${ROUTES.files}${encodePath(node.path)}`) })
      } else {
        menu.item({ icon: isAudio(node.mime) ? 'music_note' : 'open_in_new', label: t('file.preview'), shortcut: 'Enter', onClick: () => handleFileOpen(node) })
      }
    }

    menu.separator()

    if (node.type === 'file' && !isMultiSelect) {
      menu.item({ icon: 'download', label: t('file.download'), onClick: async () => {
        // 走下载管理器：可取消 + 跨标签页同步（错误在托盘内展示，无需 try/catch）
        downloadManager.start(node.path)
        toast({ message: t('file.downloadStarted') })
      }})
      // 转换为可编辑格式（原生 office → 自研格式，产物为新文件）
      if (/\.(docx|xlsx|pptx)$/i.test(node.name)) {
        menu.item({ icon: 'edit_document', label: t('office.convert') + '...', onClick: () => {
          void import('@/components/office/convert-dialog').then((m) => m.openConvertDialog(node))
        }})
      }
    } else if (isMultiSelect) {
      menu.item({ icon: 'download', label: t('file.download'), onClick: async () => {
        // 单个文件失败不中断整批：错误在各自托盘项内展示
        const fileCount = selectedNodes.filter((n) => n.type === 'file').length
        for (const n of selectedNodes) { if (n.type === 'file') downloadManager.start(n.path) }
        toast({ message: t('file.downloadStartedCount', { count: fileCount }) })
      }})
    }

    if (!isMultiSelect && node.type === 'file') {
      menu.item({ icon: 'share', label: t('file.share') + '...', onClick: () => {
        // 打开选项对话框（密码/有效期/下载限额）后再创建
        showShareCreateDialog({ path: node.path })
      }})
    }

    // 权限管理：仅 admin 与节点 owner 可用（后端 manageableNode 判定同条件）。
    // 非 owner 即使被授予了写权限也无法改动他人目录的授权，故直接不展示，
    // 避免点开才报 403。
    if (!isMultiSelect && (auth.isAdmin() || node.ownerId === auth.user?.id)) {
      menu.item({ icon: 'security', label: t('file.permission') + '...', onClick: () => {
        showFilePermissionDialog({ node })
      }})
    }

    if (selectedNodes.length > 0) {
      menu.submenu({ icon: 'folder_zip', label: t('file.zip') + '/' + t('file.unzip'), items: (sub) => {
        sub.item({ icon: 'folder_zip', label: t('file.zip') + '...', onClick: async () => {
          const name = await inputDialog({ title: t('file.zip'), label: t('file.zipName'), placeholder: t('file.zipPlaceholder') })
          if (!name) return
          try { await filesApi.zip(selectedNodes.map((n) => n.path), name); toast({ message: t('file.zipDone') }); opts.onStatusUpdate?.(0, 0); container.dispatchEvent(new CustomEvent('scloud:reload')) }
          catch { toast({ message: t('file.zipFailed'), type: 'error' }) }
        }})
        sub.item({ icon: 'folder_zip', label: t('file.unzip'), onClick: async () => {
          try { await filesApi.unzip(selectedNodes[0].path); toast({ message: t('file.unzipDone') }); container.dispatchEvent(new CustomEvent('scloud:reload')) }
          catch { toast({ message: t('file.unzipFailed'), type: 'error' }) }
        }})
        return sub
      }})
    }

    menu.item({ icon: 'delete', label: isMultiSelect ? `${t('file.delete')} (${selectedNodes.length})` : t('file.delete'),
      shortcut: 'Delete', danger: true,
      onClick: async () => {
        // 保护系统配置文件夹不可删除
        if (selectedNodes.some((n) => n.name === '.SCloud-Config')) {
          toast({ message: t('file.protectedFolder'), type: 'error' }); return
        }
        const ok = await confirmDialog({ title: t('file.deleteConfirm'), content: t('file.confirmDelete', { count: selectedNodes.length || 1 }) })
        if (!ok) return
        try { await filesApi.delete(selectedNodes.map((n) => n.path)); toast({ message: t('file.deletedToTrash') }); container.dispatchEvent(new CustomEvent('scloud:reload')) }
        catch { toast({ message: t('file.deleteFailed'), type: 'error' }) }
      }})

    menu.separator()

    menu.item({ icon: 'info', label: t('file.properties'), shortcut: 'Alt+Enter', onClick: () => {
      if (isMultiSelect) showFilePropertiesDialog({ nodes: selectedNodes })
      else showFilePropertiesDialog({ node })
    }})

    return menu
  })
}

/** 空白处右键菜单 — 新建 / 粘贴 / 刷新 */
export function showFileBlankContextMenu(
  e: MouseEvent,
  _opts: FileListOptions,
  container: HTMLElement,
): void {
  showContextMenu(e, (menu) => {
    menu.commandRow([
      { icon: 'content_paste', label: t('file.paste'), shortcut: 'Ctrl+V',
        enabled: () => clipboard.hasItems(),
        onClick: async () => {
          try {
            const paths = clipboard.nodes.map((n) => n.path)
            if (clipboard.mode === 'copy') { await filesApi.copy(paths, fileState.currentPath); toast({ message: t('file.pasteDone') }) }
            else { await filesApi.move(paths, fileState.currentPath); toast({ message: t('file.moveDone') }); clipboard.clear() }
            container.dispatchEvent(new CustomEvent('scloud:reload'))
          } catch { toast({ message: t('file.pasteFailed'), type: 'error' }) }
        }},
      { icon: 'refresh', label: t('common.refresh'), onClick: () => container.dispatchEvent(new CustomEvent('scloud:reload')) },
    ])

    menu.separator()

    // 新建均以默认名先落盘，再在原位置就地改名（不弹命名对话框、不自动打开）
    menu.item({ icon: 'create_new_folder', label: t('file.newFolderShort'), onClick: async () => {
      try {
        const dir = fileState.currentPath
        const name = await availableFileName(dir, t('file.newFolderDefault'))
        await filesApi.mkdir(dir, name)
        // 静默新建：不 toast，新项刷新后就地进入改名
        requestInlineRename(container, joinPath(dir, name))
        container.dispatchEvent(new CustomEvent('scloud:reload'))
      } catch { toast({ message: t('file.mkdirFailed'), type: 'error' }) }
    }})

    menu.item({ icon: 'note_add', label: t('file.newTextFile'), onClick: async () => {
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
        requestInlineRename(container, joinPath(dir, name))
        container.dispatchEvent(new CustomEvent('scloud:reload'))
      } catch { toast({ message: t('file.uploadFailed'), type: 'error' }) }
    }})

    // 自研 office：新建空白文档/表格/演示（不自动打开编辑器，就地改名）
    for (const kind of ['swd', 'sxl', 'spt'] as const) {
      menu.item({ icon: OFFICE_EXT_ICON[kind], label: t(`office.kind.${kind}`), onClick: () => {
        void createOfficeDocument(kind, fileState.currentPath).then((path) => {
          if (!path) return
          requestInlineRename(container, path)
          container.dispatchEvent(new CustomEvent('scloud:reload'))
        })
      }})
    }

    return menu
  })
}
