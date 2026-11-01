/**
 * 编辑器页 — /editor/*path
 *
 * 编辑内核：CodeMirror 6（多语言语法高亮、按需分包）。
 * 文本类文件 → 代码编辑器；Markdown 额外提供 编辑/分屏/预览 三模式
 * （预览为 markdown-it 渲染的所见即所得视图）。
 */
import '@/components/md'
import { createButton, createIconButton, createIcon, createCompactIconBtn, setCompactIcon } from '@/components/md'
import { installToolbarAutoFit, markToolbarPriority, toolbarHost } from '@/components/editor-toolbar'

import type { RouteContext } from '@/core/router'
import { router } from '@/core/router'
import { windowManager, isInWindow } from '@/components/window-manager'
import { getFileIconName, getFileIconCategory } from '@/components/file/file-icon'
import { toPseudoNode } from '@/components/file/file-row'
import { showSharePanel } from '@/components/share/share-panel'
import { showShareCreateDialog } from '@/components/share/share-create-dialog'
import { shareApi } from '@/lib/api/share'
import { copyText } from '@/lib/clipboard'
import { auth } from '@/stores/auth-store'
import { normalizePath, basename, extname, encodePath } from '@/lib/path'
import { ROUTES } from '@/lib/constants'
import { filesApi } from '@/lib/api/files'
import { downloadManager } from '@/core/download-manager'
import { getMimeByName, isText } from '@/lib/mime'
import { limits } from '@/lib/limits'
import { toast, createLoading, createEmptyState } from '@/components/ui'
import { showTitlebarHint } from '@/components/titlebar-hint'
import { t } from '@/stores/i18n-store'
import { ApiError } from '@/types/api'
import { createCodeEditor, type CodeEditorHandle, type MdFormatKind } from '@/lib/codemirror'
import { renderMarkdown } from '@/lib/markdown'
import { mountOfficeDocEditor } from '@/components/office/doc/doc-editor'
import { mountOfficeSheetEditor } from '@/components/office/sheet/sheet-editor'
import { mountOfficeSlideEditor } from '@/components/office/slide/slide-editor'


/** docx / pdf MIME 常量 */
const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
const PDF_MIME = 'application/pdf'

/** 后端业务码 response.ErrCodeFileConflict：保存时 updated_at 与基准不一致 */
const ERR_CODE_FILE_CONFLICT = 3005

/** 可在线编辑的文本类扩展名（MIME 兜底判断之外的白名单） */
const EDITABLE_EXTS = [
  'txt', 'md', 'markdown', 'json', 'js', 'ts', 'css', 'html', 'xml', 'yaml', 'yml',
  'sh', 'py', 'go', 'rs', 'java', 'c', 'cpp', 'sql', 'ini', 'conf', 'log',
]

/** Markdown 编辑器布局模式（编辑区自带实时渲染，另可并排查看完整预览） */
type EditorMode = 'edit' | 'split'

/** md 格式工具栏条目：图标用 Remix 直名，标签走 i18n */
const MD_FORMAT_ITEMS: { kind: MdFormatKind; icon: string; label: () => string }[] = [
  { kind: 'bold', icon: 'ri-bold', label: () => t('editor.fmtBold') },
  { kind: 'italic', icon: 'ri-italic', label: () => t('editor.fmtItalic') },
  { kind: 'strike', icon: 'ri-strikethrough', label: () => t('editor.fmtStrike') },
  { kind: 'inlineCode', icon: 'ri-code-line', label: () => t('editor.fmtCode') },
  { kind: 'heading1', icon: 'ri-h-1', label: () => t('editor.fmtH1') },
  { kind: 'heading2', icon: 'ri-h-2', label: () => t('editor.fmtH2') },
  { kind: 'heading3', icon: 'ri-h-3', label: () => t('editor.fmtH3') },
  { kind: 'bulletList', icon: 'ri-list-unordered', label: () => t('editor.fmtList') },
  { kind: 'orderedList', icon: 'ri-list-ordered', label: () => t('editor.fmtOrderedList') },
  { kind: 'quote', icon: 'ri-double-quotes-l', label: () => t('editor.fmtQuote') },
  { kind: 'codeBlock', icon: 'ri-code-box-line', label: () => t('editor.fmtCodeBlock') },
  { kind: 'link', icon: 'ri-link', label: () => t('editor.fmtLink') },
]

// ============================================================
// 未保存修改的离开确认（beforeunload + 整页模式下的路由守卫）
// 每个文件一个窗口 → 脏状态按文件路径分别登记，互不干扰
// ============================================================

/** 单个编辑器实例的脏状态登记项 */
interface EditorDirtyEntry {
  /** 是否有未保存修改 */
  isDirty: () => boolean
  /** 是否位于桌面窗口内（动态判定；窗口内实例不参与主内容区导航判定） */
  isWindowed: () => boolean
}

/** 各编辑器实例的脏检查器（key = 文件路径） */
const dirtyEditors = new Map<string, EditorDirtyEntry>()

/** 是否存在未保存修改（onlyPage = 只统计整页模式的编辑器） */
function isAnyEditorDirty(onlyPage = false): boolean {
  for (const entry of dirtyEditors.values()) {
    if (onlyPage && entry.isWindowed()) continue
    try {
      if (entry.isDirty()) return true
    } catch {
      // 实例已销毁（登记项随页面 cleanup 移除），忽略
    }
  }
  return false
}

let leaveGuardInstalled = false

function installLeaveGuard(): void {
  if (leaveGuardInstalled) return
  leaveGuardInstalled = true

  // 整页模式（未在桌面窗口内）离开编辑器时确认。
  // 窗口内编辑器各自独立：主内容区导航不因某个编辑器窗口的未保存修改被阻塞。
  router.beforeEach((ctx) => {
    if (ctx.path.startsWith('/editor')) return true // 打开 / 切换编辑器文件不拦截
    if (!isAnyEditorDirty(true)) return true
    if (!window.confirm(t('editor.leaveConfirm'))) return false
    dirtyEditors.clear() // 用户确认放弃后放行，后续导航不再重复询问
    return true
  })

  // 刷新 / 关闭标签页确认（任一编辑器有未保存修改即拦截）
  window.addEventListener('beforeunload', (e) => {
    if (isAnyEditorDirty()) {
      e.preventDefault()
      e.returnValue = ''
    }
  })
}

export function createEditorPage(ctx: RouteContext): HTMLElement {
  const path = normalizePath(ctx.params.path || '/')
  installLeaveGuard()

  const container = document.createElement('div')
  container.style.cssText = 'height:100%;display:flex;flex-direction:column;overflow:hidden'

  // 未保存状态按文件路径登记：一个文件一个窗口，多窗口并存互不干扰。
  // 窗口销毁（关闭/内容替换）时移除登记，否则 beforeunload 会持续拦截刷新与导航
  let windowDirty = (): boolean => false
  const setDirty = (check: () => boolean): void => {
    windowDirty = check
  }
  dirtyEditors.set(path, {
    isDirty: () => windowDirty(),
    isWindowed: () => container.isConnected && isInWindow(container),
  })
  router.setCleanup(() => {
    dirtyEditors.delete(path)
  })

  // 工具栏（布局/尺寸/收起态统一在 _editor.css 的 .scloud-editor-toolbar，
  // 不再用内联样式，避免内联优先级覆盖收起态的 padding）
  const toolbar = document.createElement('div')
  toolbar.className = 'scloud-editor-toolbar'

  const backBtn = createIconButton('arrow_back')
  backBtn.addEventListener('click', () => history.back())
  toolbar.appendChild(backBtn)

  const title = document.createElement('span')
  title.className = 'scloud-editor-title'
  title.style.cssText = 'font-weight:600;font-size:var(--scloud-text-sm)'
  title.textContent = basename(path)
  title.title = t('office.renameHint')
  // 双击标题 → 编辑器内重命名（成功后导航到新路径，避免继续用旧路径保存）
  title.addEventListener('dblclick', () => void startRename())
  toolbar.appendChild(title)

  async function startRename(): Promise<void> {
    // 有未保存改动时先要求保存（重命名后当前实例的路径会失效）
    if (dirtyEditors.get(path)?.isDirty()) {
      toast({ message: t('editor.saveBeforeRename'), type: 'error' })
      return
    }
    const oldName = basename(path)
    const input = document.createElement('input')
    input.className = 'scloud-editor-title-input'
    input.value = oldName
    title.replaceWith(input)
    input.focus()
    input.select()

    const finish = async (commit: boolean): Promise<void> => {
      const name = input.value.trim()
      if (commit && name && name !== oldName) {
        try {
          await filesApi.rename(path, name)
          document.dispatchEvent(new CustomEvent('scloud:files-changed'))
          toast({ message: t('office.reopenAfterRename') })
          // 当前编辑器实例绑定旧路径，继续保存会指向不存在的文件。
          // 窗口模式：关闭窗口；整页模式：导航到新路径（原先只处理了窗口模式，
          // 整页模式会留下一个卡住的输入框并继续用旧路径保存）
          const dir = path.slice(0, path.lastIndexOf('/')) || '/'
          const newPath = dir.endsWith('/') ? `${dir}${name}` : `${dir}/${name}`
          title.textContent = name
          input.replaceWith(title)
          if (winId) windowManager.close(winId)
          else router.navigate(`${ROUTES.editor}${encodePath(newPath)}`)
          return
        } catch {
          toast({ message: t('file.renameFailed'), type: 'error' })
        }
      }
      input.replaceWith(title)
    }
    input.addEventListener('keydown', (e) => {
      e.stopPropagation()
      if (e.key === 'Enter') {
        e.preventDefault()
        void finish(true)
      } else if (e.key === 'Escape') {
        e.preventDefault()
        void finish(false)
      }
    })
    input.addEventListener('blur', () => void finish(true))
  }

  // 顶栏三栏布局（见 _editor.css）：
  //   .scloud-editor-keys    左：关键功能（保存 / 撤销 / 重做 / 打印 / 导出），折叠后保留
  //   .scloud-editor-fmt     中：格式按钮，宽度不足时组内换行成第二行
  //   .scloud-editor-actions 右：下载 / 模式切换 / 收起，固定不换行
  const keysHost = document.createElement('div')
  keysHost.className = 'scloud-editor-keys'
  toolbar.appendChild(keysHost)

  const fmtHost = document.createElement('div')
  fmtHost.className = 'scloud-editor-fmt'
  toolbar.appendChild(fmtHost)

  const actions = document.createElement('div')
  actions.className = 'scloud-editor-actions'
  toolbar.appendChild(actions)

  // 下载按钮：文档预览模式（docx/pdf）下显示
  const downloadBtn = createButton('text', t('editor.downloadFile'), 'download')
  downloadBtn.style.display = 'none'
  downloadBtn.addEventListener('click', () => {
    // 走下载管理器：可取消 + 跨标签页同步（错误在托盘内展示）
    downloadManager.start(path)
    toast({ message: t('file.downloadStarted') })
  })
  actions.appendChild(downloadBtn)

  // 保存：图标按钮（无文字、无默认底色，与其它工具按钮同款），
  // 与撤销 / 重做 / 打印 / 导出同在左栏关键功能区
  const saveBtn = document.createElement('button')
  saveBtn.type = 'button'
  saveBtn.className = 'scloud-editor-save'
  saveBtn.title = t('editor.save')
  saveBtn.setAttribute('aria-label', t('editor.save'))
  saveBtn.setAttribute('disabled', '')
  saveBtn.appendChild(createIcon('ri-save-3-line'))
  keysHost.appendChild(saveBtn)

  // ---- 工具栏折叠 / 展开（持久化：只收起格式区，保留关键功能） ----
  const COLLAPSE_KEY = 'scloud.editor.toolbarCollapsed'
  const toolbarToggle = createCompactIconBtn('ri-arrow-up-s-line', t('editor.toolbarCollapse'), 28, 16)
  toolbarToggle.classList.add('scloud-editor-toolbar-toggle')
  const applyToolbarCollapsed = (collapsed: boolean): void => {
    toolbar.classList.toggle('collapsed', collapsed)
    setCompactIcon(toolbarToggle, collapsed ? 'ri-arrow-down-s-line' : 'ri-arrow-up-s-line')
    const label = collapsed ? t('editor.toolbarExpand') : t('editor.toolbarCollapse')
    toolbarToggle.title = label
    toolbarToggle.setAttribute('aria-label', label)
    try { localStorage.setItem(COLLAPSE_KEY, collapsed ? '1' : '0') } catch { /* 隐私模式忽略 */ }
  }
  toolbarToggle.addEventListener('click', () => {
    applyToolbarCollapsed(!toolbar.classList.contains('collapsed'))
  })
  actions.appendChild(toolbarToggle)
  try {
    if (localStorage.getItem(COLLAPSE_KEY) === '1') applyToolbarCollapsed(true)
  } catch { /* 隐私模式忽略 */ }

  container.appendChild(toolbar)

  // ---- 窗口标识：窗口图标 = 文件类型图标（固定类别色），标题 = 文件名，尾部图标标识编辑/预览模式 ----
  const fileName = basename(path)
  const fileMime = getMimeByName(path)
  const fileNode = toPseudoNode({ name: fileName, path, mime: fileMime })
  const fileIconName = fileName ? getFileIconName(fileNode) : 'edit_note'
  // 与文件列表/桌面同一套固定类别色（见 _file-list.css 的 --scloud-file-color-*）
  const fileIconColor = fileName
    ? `var(--scloud-file-color-${getFileIconCategory(fileNode)}, var(--md-sys-color-on-surface-variant))`
    : ''
  let winId: string | null = null
  let windowMode: 'edit' | 'preview' = 'edit'
  /** 实时编辑者（协作中他人）：显示在窗口控制按钮左侧 */
  let collaborators: { name: string; color?: string }[] = []

  /**
   * 打开共享侧栏（右侧滑出：成员列表 + 邀请 + 权限档位，不用弹窗）。
   * 与文件列表同判定：仅管理员或节点所有者可管理授权。
   * 侧栏固定在视口右侧，不再依赖锚点定位（形参仅为满足标题栏回调签名）。
   */
  const openSharePanel = async (_anchor?: HTMLElement): Promise<void> => {
    try {
      const props = await filesApi.properties(path)
      if (!(auth.isAdmin() || props.ownerId === auth.user?.id)) {
        toast({ message: t('perm.manageDenied'), type: 'error' })
        return
      }
      showSharePanel({
        path,
        name: fileName,
        onCopyLink: () => void quickCopyShareLink(),
        onShareSettings: () => showShareCreateDialog({ path }),
      })
    } catch {
      toast({ message: t('perm.loadFailed'), type: 'error' })
    }
  }

  /** 快捷复制分享链接：已有分享直接复制；没有则以文件名为备注创建一个免密分享 */
  const quickCopyShareLink = async (): Promise<void> => {
    try {
      const list = await shareApi.list(1, 100, { keyword: fileName, status: 'active' })
      const existing = list.items.find((s) => s.nodePath === path)
      const url = existing?.url || (await shareApi.create({ path, remark: fileName })).url
      if (!url) throw new Error('share url missing')
      await copyText(url)
      toast({ message: t('share.linkCopied') })
    } catch {
      toast({ message: t('file.shareFailed'), type: 'error' })
    }
  }

  const syncWindowMeta = (): void => {
    if (!winId) return
    windowManager.setWindowMeta(winId, {
      title: fileName || t('desktop.editor'),
      icon: fileIconName,
      iconColor: fileIconColor,
      modeIcon: fileName ? (windowMode === 'edit' ? 'ri-edit-line' : 'ri-eye-line') : null,
      modeLabel: windowMode === 'edit' ? t('editor.modeEdit') : t('editor.modePreview'),
      collaborators,
      // 可编辑文件：显示独立共享控件；标题与控件都直接弹出共享面板
      //（用户 / 用户组列表 + 添加，不用弹窗）；其余文件点击标题同样打开面板
      titleClickable: !!fileName,
      titleHint: fileName ? t('share.manage') : '',
      onTitleClick: fileName ? (anchor) => void openSharePanel(anchor) : null,
      titleAction: null,
    })
  }

  /** 编辑器内部模式变化（编辑 / 预览）→ 同步窗口标题栏尾部标识 */
  const setWindowMode = (mode: 'edit' | 'preview'): void => {
    windowMode = mode
    syncWindowMeta()
  }

  // 页面挂载后确认所在窗口（编辑器默认在桌面窗口中打开）：
  // 窗口标题栏已表达 文件图标 + 文件名，页内顶栏去掉重复的返回/文件名，
  // 腾出空间把格式栏并入同一栏；不在窗口内（整页模式）时保留页内顶栏。
  let mountTries = 0
  const bindWindowMeta = (): void => {
    const winEl = container.closest('.scloud-window') as HTMLElement | null
    winId = winEl?.dataset.windowId ?? null
    if (!winId) {
      // 窗口内容异步渲染，可能尚未挂载：最多再等两帧
      if (!container.isConnected && mountTries++ < 2) requestAnimationFrame(bindWindowMeta)
      return
    }
    backBtn.remove()
    title.remove()
    // 注册窗口关闭守卫：窗口内编辑器有未保存修改时确认，避免点关闭静默丢内容
    windowManager.setCloseGuard(winId, () =>
      dirtyEditors.get(path)?.isDirty() ? t('editor.closeUnsaved') : null,
    )
    router.setCleanup(() => {
      if (winId) windowManager.setCloseGuard(winId, null)
    })
    syncWindowMeta()
  }
  requestAnimationFrame(bindWindowMeta)

  // 编辑器区域
  const editorArea = document.createElement('div')
  editorArea.style.cssText = 'flex:1;overflow:hidden;position:relative'
  container.appendChild(editorArea)

  const loading = createLoading()
  editorArea.appendChild(loading)

  /**
   * 晚于初始渲染的清理登记入口（为何不能直接 router.setCleanup，见 loadFile 形参注释）。
   *
   * winId 在 rAF 里才由 bindWindowMeta 确认，这里再从 DOM 兜底查一次，
   * 确保 loadFile 在异步挂载阶段（注册发生得更晚）也能定位到所属窗口；
   * 不在窗口内（整页模式）时退回路由清理。
   */
  const registerCleanup = (fn: () => void): void => {
    const id = winId ?? container.closest<HTMLElement>('.scloud-window')?.dataset.windowId ?? null
    if (id) windowManager.addWindowCleanup(id, fn)
    else router.setCleanup(fn)
  }

  // 加载文件内容
  loadFile(editorArea, path, saveBtn, downloadBtn, toolbar, setWindowMode, setDirty, (peers) => {
    collaborators = peers
    syncWindowMeta()
  }, registerCleanup)

  return container
}

/** 是否为 docx 文档（MIME 优先，扩展名兜底） */
function isDocxType(mime: string, ext: string): boolean {
  return mime === DOCX_MIME || ext === 'docx'
}

/** 是否为 pdf 文档（MIME 优先，扩展名兜底） */
function isPdfType(mime: string, ext: string): boolean {
  return mime === PDF_MIME || ext === 'pdf'
}

/** 是否为 SCloud 自研文档（.swd） */
function isSwdType(mime: string, ext: string): boolean {
  return mime === 'application/vnd.scloud.swd+json' || ext === 'swd'
}

/** 是否为 SCloud 自研表格（.sxl） */
function isSxlType(mime: string, ext: string): boolean {
  return mime === 'application/vnd.scloud.sxl+json' || ext === 'sxl'
}

/** 是否为 SCloud 自研演示（.spt） */
function isSptType(mime: string, ext: string): boolean {
  return mime === 'application/vnd.scloud.spt+json' || ext === 'spt'
}

/**
 * 未识别的自研格式（未来新增的 application/vnd.scloud.* MIME）：
 * 占位提示"即将支持"而非交给通用文本编辑器打开。
 * 注：原实现用 isOfficeSuiteExt(ext) 判断，而该函数只认 swd/sxl/spt——
 * 三者都已被上面的分支处理，条件恒为 false（死代码）。
 */
function isUnknownScloudType(mime: string, ext: string): boolean {
  return (
    mime.startsWith('application/vnd.scloud.') &&
    !isSwdType(mime, ext) &&
    !isSxlType(mime, ext) &&
    !isSptType(mime, ext)
  )
}

/** 是否为 Markdown 文件 */
function isMarkdownFile(mime: string, ext: string): boolean {
  return ext === 'md' || ext === 'markdown' || mime === 'text/markdown'
}

/** 渲染「仅支持下载」占位（超大文件 / 不支持类型共用） */
function renderDownloadOnly(container: HTMLElement, path: string, message: string): void {
  container.innerHTML = ''
  const preview = createEmptyState(message, 'edit_off')
  container.appendChild(preview)

  const downloadBtn = createButton('tonal', t('editor.downloadFile'), 'download')
  downloadBtn.style.marginTop = 'var(--scloud-space-4)'
  downloadBtn.addEventListener('click', () => {
    downloadManager.start(path)
    toast({ message: t('file.downloadStarted') })
  })
  container.querySelector('.empty-state')?.appendChild(downloadBtn)
}

async function loadFile(
  container: HTMLElement,
  path: string,
  saveBtn: HTMLElement,
  downloadBtn: HTMLElement,
  toolbar: HTMLElement,
  setWindowMode: (mode: 'edit' | 'preview') => void,
  setDirty: (check: () => boolean) => void,
  onCollaboratorsChange: (peers: { name: string; color?: string }[]) => void,
  /**
   * 登记本函数在异步挂载阶段产生的副作用清理。
   *
   * 不能直接用 router.setCleanup：本函数是 fire-and-forget 的异步调用，内部 await
   * 结束后 createEditorPage 早已同步返回（同步 renderer → 窗口作用域早已退栈），
   * 路由清理栈又只在路由切换时执行，而关闭窗口不切换路由 —— 编辑器永远不被销毁。
   */
  registerCleanup: (fn: () => void) => void,
): Promise<void> {
  const mime = getMimeByName(path)
  const ext = extname(path)

  try {
    // SCloud 文档（swd）：自研富文本编辑器（ProseMirror）
    if (isSwdType(mime, ext)) {
      setWindowMode('edit')
      container.innerHTML = ''
      const handle = await mountOfficeDocEditor({
        container,
        toolbar,
        path,
        saveBtn,
        onSaveStateChange: (dirty) => {
          if (dirty) saveBtn.removeAttribute('disabled')
          else saveBtn.setAttribute('disabled', '')
        },
        // 协作在线者 → 窗口标题栏实时编辑者头像（控制按钮左侧）
        onCollaboratorsChange,
      })
      // 脏检查：路由离开 / 刷新确认（复用编辑器页的全局守卫）
      setDirty(() => handle.isDirty())
      // 生命周期晚于初始渲染 → 必须显式挂到所属窗口作用域：
      // 直接用 router.setCleanup 会漏掉归属（关窗不触发路由切换），
      // 编辑器不被销毁 → 协作连接泄漏成重复协作者
      const disposeAutoFit = installToolbarAutoFit(toolbar)
      registerCleanup(() => {
        handle.destroy()
        disposeAutoFit()
      })
      return
    }

    // SCloud 表格（sxl）：自研网格编辑器
    if (isSxlType(mime, ext)) {
      setWindowMode('edit')
      container.innerHTML = ''
      const handle = await mountOfficeSheetEditor({
        container,
        toolbar,
        path,
        saveBtn,
        onSaveStateChange: (dirty) => {
          if (dirty) saveBtn.removeAttribute('disabled')
          else saveBtn.setAttribute('disabled', '')
        },
        // 协作在线者 → 窗口标题栏实时编辑者头像（控制按钮左侧）
        onCollaboratorsChange,
      })
      setDirty(() => handle.isDirty())
      // 生命周期晚于初始渲染 → 必须显式挂到所属窗口作用域：
      // 直接用 router.setCleanup 会漏掉归属（关窗不触发路由切换），
      // 编辑器不被销毁 → 协作连接泄漏成重复协作者
      const disposeAutoFit = installToolbarAutoFit(toolbar)
      registerCleanup(() => {
        handle.destroy()
        disposeAutoFit()
      })
      return
    }

    // SCloud 演示（spt）：播放/编辑器
    if (isSptType(mime, ext)) {
      setWindowMode('edit')
      container.innerHTML = ''
      const handle = await mountOfficeSlideEditor({
        container,
        toolbar,
        path,
        saveBtn,
        onSaveStateChange: (dirty) => {
          if (dirty) saveBtn.removeAttribute('disabled')
          else saveBtn.setAttribute('disabled', '')
        },
        // 协作在线者 → 窗口标题栏实时编辑者头像（控制按钮左侧）
        onCollaboratorsChange,
      })
      setDirty(() => handle.isDirty())
      // 生命周期晚于初始渲染 → 必须显式挂到所属窗口作用域：
      // 直接用 router.setCleanup 会漏掉归属（关窗不触发路由切换），
      // 编辑器不被销毁 → 协作连接泄漏成重复协作者
      const disposeAutoFit = installToolbarAutoFit(toolbar)
      registerCleanup(() => {
        handle.destroy()
        disposeAutoFit()
      })
      return
    }

    // 自研格式未识别类型：兜底占位
    if (isUnknownScloudType(mime, ext)) {
      setWindowMode('preview')
      container.innerHTML = ''
      renderDownloadOnly(container, path, t('office.soon'))
      return
    }

    // docx 文档：前端渲染预览（docx-preview）
    if (isDocxType(mime, ext)) {
      setWindowMode('preview')
      await renderDocxPreview(container, path, downloadBtn)
      return
    }

    // pdf 文档：交给浏览器内置 PDF 查看器（流式，无需整文件进内存）
    if (isPdfType(mime, ext)) {
      setWindowMode('preview')
      renderPdfPreview(container, path, downloadBtn)
      return
    }

    if (isText(mime) || EDITABLE_EXTS.includes(ext)) {
      // 先查大小：超过上限的文本文件不载入编辑器，避免大内容一次性进内存卡死页面
      let sizeBytes = 0
      try {
        const props = await filesApi.properties(path)
        sizeBytes = props.size
      } catch { /* 查询失败时按可编辑处理，由 getContent 自行兜底 */ }

      const maxEdit = limits.editTextBytes
      if (maxEdit > 0 && sizeBytes > maxEdit) {
        setWindowMode('preview')
        container.innerHTML = ''
        renderDownloadOnly(container, path, t('editor.fileTooLarge'))
        return
      }

      const result = await filesApi.getContent(path)
      container.innerHTML = ''
      await mountTextEditor(container, toolbar, path, mime, ext, result, saveBtn, setWindowMode, setDirty, registerCleanup)
      const disposeAutoFit = installToolbarAutoFit(toolbar)
      // 同 office 编辑器：这里是 await 之后的 late-bound 副作用，必须显式进窗口作用域
      registerCleanup(() => disposeAutoFit())
    } else {
      // 非文本文件：尝试预览
      setWindowMode('preview')
      renderDownloadOnly(container, path, t('editor.unsupportedType'))
    }
  } catch (err) {
    container.innerHTML = ''
    const msg = err instanceof Error ? err.message : t('common.failed')
    container.appendChild(createEmptyState(msg, 'error_outline'))
  }
}

/**
 * 挂载文本编辑器（CodeMirror 6）。
 * Markdown 文件额外提供 编辑 / 分屏 / 预览 三模式，预览为所见即所得渲染。
 */
async function mountTextEditor(
  container: HTMLElement,
  toolbar: HTMLElement,
  path: string,
  mime: string,
  ext: string,
  result: { content: string; updatedAt?: string },
  saveBtn: HTMLElement,
  setWindowMode: (mode: 'edit' | 'preview') => void,
  setDirty: (check: () => boolean) => void,
  /** 同上：本函数在 await 之后才注册清理，必须挂到所属窗口作用域 */
  registerCleanup: (fn: () => void) => void,
): Promise<void> {
  const isMd = isMarkdownFile(mime, ext)
  setWindowMode('edit')

  // 内容布局容器：md 时由 data-mode 控制 编辑/分屏/预览
  const contentWrap = document.createElement('div')
  contentWrap.className = 'scloud-editor-content'
  container.appendChild(contentWrap)

  const editorPane = document.createElement('div')
  editorPane.className = 'scloud-editor-pane'
  contentWrap.appendChild(editorPane)

  let previewPane: HTMLElement | null = null
  if (isMd) {
    previewPane = document.createElement('div')
    previewPane.className = 'scloud-editor-pane scloud-md-preview'
    contentWrap.appendChild(previewPane)
  }

  // ---- 状态 ----
  let modified = false
  let baseUpdatedAt: string | undefined = result.updatedAt
  // 编辑区自带实时渲染，默认直接进入编辑模式
  let mode: EditorMode = 'edit'
  let previewTimer = 0
  let destroyed = false
  let editor: CodeEditorHandle | null = null

  const markModified = (): void => {
    if (!modified) {
      modified = true
      saveBtn.removeAttribute('disabled')
    }
    setDirty(() => modified)
  }

  /** 立即渲染预览（保持滚动比例，内容更新不跳回顶部） */
  const renderPreviewNow = async (): Promise<void> => {
    if (!previewPane || !editor || destroyed) return
    const html = await renderMarkdown(editor.getValue())
    if (destroyed || !previewPane) return
    const el = previewPane
    const max = Math.max(1, el.scrollHeight - el.clientHeight)
    const ratio = el.scrollTop / max
    el.innerHTML = html
    el.scrollTop = ratio * Math.max(1, el.scrollHeight - el.clientHeight)
  }

  /** 防抖渲染预览（编辑模式 / 无预览时跳过） */
  const schedulePreview = (immediate = false): void => {
    if (!previewPane || mode === 'edit' || destroyed) return
    window.clearTimeout(previewTimer)
    if (immediate) {
      void renderPreviewNow()
      return
    }
    previewTimer = window.setTimeout(() => void renderPreviewNow(), 200)
  }

  // ---- 编辑器内核 ----
  editor = await createCodeEditor({
    parent: editorPane,
    doc: result.content,
    filename: basename(path),
    onChange: () => {
      markModified()
      schedulePreview()
    },
    onSave: () => {
      if (modified) saveBtn.click()
    },
  })

  // 关键功能：撤销 / 重做（左栏，保存圆之后；与 office 编辑器同构，折叠工具栏后仍保留）
  const keysHost = toolbarHost(toolbar, 'keys')
  const mkHistoryBtn = (icon: string, label: string, run: () => void): HTMLElement => {
    const btn = createCompactIconBtn(icon, label, 28, 16)
    // 阻止按下抢焦点，保住编辑器选区
    btn.addEventListener('mousedown', (e) => e.preventDefault())
    btn.addEventListener('click', () => {
      run()
      editor?.focus()
    })
    return btn
  }
  keysHost.appendChild(mkHistoryBtn('ri-arrow-go-back-line', t('office.undo'), () => editor?.undo()))
  keysHost.appendChild(mkHistoryBtn('ri-arrow-go-forward-line', t('office.redo'), () => editor?.redo()))

  registerCleanup(() => {
    destroyed = true
    window.clearTimeout(previewTimer)
    editor?.destroy()
  })

  // ---- Markdown：编辑 / 分屏 / 预览 模式切换 ----
  if (isMd && previewPane) {
    const set = document.createElement('md-outlined-segmented-button-set')
    // 只保留文字：图标位被组件选中勾（checkmark）占用，文字更清晰、宽度更小
    const modes: { mode: EditorMode; label: string }[] = [
      { mode: 'edit', label: t('editor.modeEdit') },
      { mode: 'split', label: t('editor.modeSplit') },
    ]
    for (const m of modes) {
      const sb = document.createElement('md-outlined-segmented-button')
      sb.dataset.mode = m.mode
      ;(sb as unknown as { noCheckmark: boolean }).noCheckmark = true
      sb.setAttribute('label', m.label)
      ;(sb as unknown as { selected: boolean }).selected = m.mode === mode
      sb.addEventListener('click', () => {
        mode = m.mode
        contentWrap.dataset.mode = mode
        for (const b of set.querySelectorAll<HTMLElement>('md-outlined-segmented-button')) {
          ;(b as unknown as { selected: boolean }).selected = b.dataset.mode === mode
        }
        editor?.focus()
        // 窗口标题栏尾部标识同步：编辑 / 预览（分屏含预览）
        setWindowMode(mode === 'edit' ? 'edit' : 'preview')
        // 编辑模式：编辑区自带实时渲染，无需渲染右侧预览
        if (mode !== 'edit') schedulePreview(true)
      })
      set.appendChild(sb)
    }
    // 插到操作区尾部（折叠按钮之前）；保存按钮在左栏关键功能区，不能再作锚点
    const modeActions = toolbarHost(toolbar, 'actions')
    const modeAnchor = modeActions.querySelector<HTMLElement>('.scloud-editor-toolbar-toggle')
    if (modeAnchor) modeActions.insertBefore(set, modeAnchor)
    else modeActions.appendChild(set)
    contentWrap.dataset.mode = mode
    schedulePreview(true)
  }

  // ---- Markdown 格式按钮：与顶栏合并为同一栏（文件图标/文件名已由窗口标题栏承担） ----
  if (isMd) {
    const mdBar = document.createElement('div')
    mdBar.className = 'scloud-editor-mdbar'
    MD_FORMAT_ITEMS.forEach((item, idx) => {
      // 分组：强调 / 标题 / 块级 / 插入
      if (idx === 4 || idx === 7 || idx === 10) {
        const sep = document.createElement('span')
        sep.className = 'scloud-editor-sep'
        mdBar.appendChild(sep)
      }
      const btn = createCompactIconBtn(item.icon, item.label(), 28, 16)
      // 强调 / 标题（idx 0-6）为主要格式（优先级 0）；块级 / 插入（idx≥7）次要（优先级 2）
      markToolbarPriority(btn, idx < 7 ? 0 : 2)
      // 阻止按下时的默认焦点转移，保住编辑器焦点与选区
      btn.addEventListener('mousedown', (e) => e.preventDefault())
      btn.addEventListener('click', () => editor?.format(item.kind))
      mdBar.appendChild(btn)
    })
    // 格式按钮进左栏格式区（宽度不足时组内换行）
    toolbarHost(toolbar, 'fmt').appendChild(mdBar)
  }

  // ---- 保存（乐观锁：回传基准 updatedAt，后端检测编辑期间被他人改过） ----
  saveBtn.addEventListener('click', async () => {
    if (!editor) return
    try {
      const saved = await filesApi.putContent(path, editor.getValue(), baseUpdatedAt)
      baseUpdatedAt = saved?.updatedAt || baseUpdatedAt
      modified = false
      saveBtn.setAttribute('disabled', '')
      // 保存反馈打在窗口标题栏中央（不走全局 toast）
      showTitlebarHint(container, t('editor.saveSuccess'), 'success')
    } catch (err) {
      if (err instanceof ApiError && err.code === ERR_CODE_FILE_CONFLICT) {
        showTitlebarHint(container, t('editor.saveConflict'), 'error')
      } else {
        showTitlebarHint(container, t('editor.saveFailed'), 'error')
      }
    }
  })
}

/**
 * docx 文档预览 — docx-preview 前端渲染。
 *
 * 取字节：与媒体预览同一套票据流（mediaTicket + /preview 流端点），
 * 响应为二进制，fetch 后转 arrayBuffer 交给渲染器。
 * 库懒加载：docx-preview 体积较大，仅在真正预览 docx 时才拉取 chunk。
 */
async function renderDocxPreview(container: HTMLElement, path: string, downloadBtn: HTMLElement): Promise<void> {
  try {
    // 大文件保护：解析需整文件进内存
    let sizeBytes = 0
    try {
      sizeBytes = (await filesApi.properties(path)).size || 0
    } catch { /* 查询失败按可预览处理，由 fetch 兜底 */ }
    const maxPreview = limits.previewDocBytes
    if (maxPreview > 0 && sizeBytes > maxPreview) {
      renderDownloadOnly(container, path, t('editor.fileTooLarge'))
      return
    }

    // docx 属"office 不支持预览"的 JSON 分支——原始字节走 /files/download
    const { blob } = await filesApi.download(path)
    const buffer = await blob.arrayBuffer()

    container.innerHTML = ''
    const scroll = document.createElement('div')
    scroll.className = 'scloud-docx-scroll'
    container.appendChild(scroll)

    const { renderAsync } = await import('docx-preview')
    await renderAsync(buffer, scroll, undefined, {
      className: 'docx',
      inWrapper: true,
      breakPages: true,
      ignoreLastRenderedPageBreak: true,
    })
    downloadBtn.style.display = ''
  } catch {
    // 渲染失败兜底：恢复「仅下载」占位（内含下载按钮），不阻塞用户
    renderDownloadOnly(container, path, t('editor.previewFailed'))
  }
}

/** pdf 文档预览 — 浏览器内置 PDF 查看器（iframe + 票据流地址） */
function renderPdfPreview(container: HTMLElement, path: string, downloadBtn: HTMLElement): void {
  filesApi
    .mediaTicket(path)
    .then(({ ticket }) => {
      container.innerHTML = ''
      const iframe = document.createElement('iframe')
      iframe.className = 'scloud-pdf-frame'
      iframe.title = basename(path)
      iframe.src = filesApi.previewStreamUrl(path, ticket)
      container.appendChild(iframe)
      downloadBtn.style.display = ''
    })
    .catch(() => {
      renderDownloadOnly(container, path, t('editor.previewFailed'))
    })
}
