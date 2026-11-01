/**
 * 文件属性对话框 — Windows / macOS 资源管理器风格
 *
 * 模仿 Windows「属性」对话框和 macOS「显示简介」面板:
 * - 单文件: 图标、名称、类型、大小、位置、创建/修改时间、属主、存储位置、SHA256
 * - 多选: 统计摘要 + 文件列表预览
 *
 * 本对话框是**只读**的:权限行只显示当前用户的有效权限位(八进制),
 * 不做授权编辑。授权管理在独立的 file-permission-dialog.ts(可写,仅 admin / 节点 owner)。
 *
 * 使用 MD3 Expressive 实体卡片样式，无毛玻璃。
 */
import '@/components/md'
import { createIcon, createCompactIconBtn } from '@/components/md'
import { filesApi } from '@/lib/api/files'
import { formatSize, formatRelativeTime } from '@/lib/utils'
import { createFileIcon } from '@/components/file/file-icon'
import type { FileNode } from '@/types/file'
import { t } from '@/stores/i18n-store'
import { trapFocus } from '@/lib/focus-trap'
import { toast } from '@/components/ui'

// ============================================================
// 类型定义
// ============================================================

export interface PropertiesDialogOptions {
  /** 单个文件节点 */
  node?: FileNode | null
  /** 多个文件节点（多选模式） */
  nodes?: FileNode[]
  /** 关闭回调 */
  onClose?: () => void
}

// ============================================================
// 主函数
// ============================================================

/**
 * 显示文件属性对话框。
 * 返回对话框元素（已添加到 DOM），调用方负责移除。
 */
export function showFilePropertiesDialog(opts: PropertiesDialogOptions): HTMLElement {
  // 遮罩层
  const overlay = document.createElement('div')
  overlay.className = 'props-dialog-overlay'

  // 对话框
  const dialog = document.createElement('div')
  dialog.className = 'props-dialog'

  // 标题栏
  const titleBar = document.createElement('div')
  titleBar.className = 'props-dialog-titlebar'

  const titleIcon = createIcon('info')
  titleIcon.style.fontSize = 'var(--scloud-icon-lg)'
  const titleText = document.createElement('span')
  titleText.textContent = opts.nodes && opts.nodes.length > 1
    ? t('props.titleMulti', { n: String(opts.nodes.length) })
    : (opts.node ? t('props.titleSingle', { name: opts.node.name }) : t('props.fileProperties'))

  titleBar.appendChild(titleIcon)
  titleBar.appendChild(titleText)

  // 关闭按钮 — 紧凑自绘，与工具栏图标按钮同一节奏
  const closeBtn = createCompactIconBtn('close', t('common.close'), 28, 14)
  closeBtn.addEventListener('click', () => cleanup())
  titleBar.appendChild(closeBtn)

  dialog.appendChild(titleBar)

  // 内容区
  const content = document.createElement('div')
  content.className = 'props-dialog-content'

  if (opts.nodes && opts.nodes.length > 1) {
    renderMultiSelect(content, opts.nodes)
  } else if (opts.node) {
    renderSingleFile(content, opts.node)
  }

  dialog.appendChild(content)

  // 底部按钮区
  const footer = document.createElement('div')
  footer.className = 'props-dialog-footer'

  const okBtn = document.createElement('button')
  okBtn.className = 'x-btn-primary'
  okBtn.type = 'button'
  okBtn.textContent = t('common.confirm')
  okBtn.addEventListener('click', () => cleanup())
  footer.appendChild(okBtn)

  dialog.appendChild(footer)

  // 组装
  overlay.appendChild(dialog)

  // 点击遮罩关闭
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) cleanup()
  })

  // ESC 关闭
  const handleEsc = (e: KeyboardEvent) => {
    if (e.key === 'Escape') cleanup()
  }
  document.addEventListener('keydown', handleEsc)

  // 入场动画
  requestAnimationFrame(() => {
    overlay.classList.add('visible')
    dialog.classList.add('visible')
  })

  // 焦点陷阱：打开时聚焦关闭按钮，Tab 循环限制在对话框内；关闭时释放并恢复原焦点
  let releaseTrap: (() => void) | null = null

  const cleanup = () => {
    overlay.classList.remove('visible')
    dialog.classList.remove('visible')
    setTimeout(() => {
      overlay.remove()
      document.removeEventListener('keydown', handleEsc)
      releaseTrap?.()
      releaseTrap = null
      opts.onClose?.()
    }, 200)
  }

  document.body.appendChild(overlay)
  releaseTrap = trapFocus(overlay, { initialFocus: closeBtn })
  return overlay
}

// ============================================================
// 单文件渲染
// ============================================================

async function renderSingleFile(container: HTMLElement, node: FileNode): Promise<void> {
  // ---- 头部：大图标 + 名称 ----
  const header = document.createElement('div')
  header.className = 'props-header'

  const iconWrapper = document.createElement('div')
  iconWrapper.className = 'props-header-icon'
  iconWrapper.appendChild(createFileIcon(node, 64))
  header.appendChild(iconWrapper)

  const info = document.createElement('div')
  info.className = 'props-header-info'

  const nameRow = document.createElement('div')
  nameRow.className = 'props-header-name-row'

  const nameInput = document.createElement('md-outlined-text-field')
  nameInput.setAttribute('value', node.name)
  // 只读展示：属性对话框不提供重命名保存（请在文件列表中重命名），
  // 避免"看似可编辑但不保存"的误导。
  nameInput.setAttribute('readonly', '')
  nameInput.style.cssText = '--md-outlined-text-field-container-height:36px;font-size:14px;width:100%'
  nameRow.appendChild(nameInput)
  info.appendChild(nameRow)

  const typeLabel = document.createElement('div')
  typeLabel.className = 'props-header-type'
  typeLabel.textContent = node.type === 'dir' ? t('fileList.folder') : (node.mime || t('fileList.fileWithType', { ext: node.ext.toUpperCase() }))
  info.appendChild(typeLabel)

  header.appendChild(info)
  container.appendChild(header)

  // ---- 属性表格 ----
  const table = document.createElement('div')
  table.className = 'props-table'

  // 基础属性（同步）
  addPropRow(table, t('props.type'), node.type === 'dir' ? t('fileList.folder') : getFileTypeLabel(node))
  if (node.type === 'file') {
    addPropRow(table, t('props.size'), formatSize(node.size))
  }
  addPropRow(table, t('props.location'), node.parentPath || '/')
  addPropRow(table, t('props.modified'), formatRelativeTime(node.updatedAt))

  container.appendChild(table)

  // 异步加载详细属性
  try {
    const props = await filesApi.properties(node.path)
    if (props) {
      // 补充详细属性
      if (props.childCount !== undefined) {
        addPropRow(table, t('props.contains'), t('props.containsItems', { n: String(props.childCount) }))
      }
      if (props.totalSize !== undefined && props.totalSize > 0) {
        addPropRow(table, t('props.totalSize'), formatSize(props.totalSize))
        addPropRow(table, t('props.diskUsage'), formatSize(props.totalSize))
      }
      addPropRow(table, t('props.created'), formatRelativeTime(props.createdAt))
      if (props.ownerName) {
        addPropRow(table, t('props.owner'), props.ownerName)
      }
      if (props.storageType) {
        addPropRow(table, t('props.storageLocation'), props.storageType)
      }
      if (props.sha256) {
        addPropRow(table, t('props.sha256'), props.sha256, true)
      }
      if (props.perms !== undefined) {
        addPropRow(table, t('props.permissions'), `0${props.perms.toString(8).padStart(4, '0')}`, true)
      }
    }
  } catch {
    // 详细属性加载失败不影响基础展示
  }

  // 历史版本（P1-3：文件可查看 / 恢复历史版本）
  if (node.type === 'file') {
    void renderVersionHistory(container, node)
  }
}

// 渲染历史版本区块：列出文件的历史版本并提供"恢复"操作。
async function renderVersionHistory(container: HTMLElement, node: FileNode): Promise<void> {
  const section = document.createElement('div')
  section.style.cssText = 'margin-top:12px;border-top:1px solid var(--md-sys-color-outline-variant);padding-top:8px'

  const heading = document.createElement('div')
  heading.style.cssText = 'font-size:13px;font-weight:600;margin-bottom:6px;color:var(--md-sys-color-on-surface)'
  heading.textContent = t('file.versionHistory')
  section.appendChild(heading)

  const list = document.createElement('div')
  list.style.cssText = 'display:flex;flex-direction:column;gap:6px'
  list.textContent = t('common.loading')
  section.appendChild(list)

  container.appendChild(section)

  try {
    const versions = await filesApi.listVersions(Number(node.id))
    if (!versions || versions.length === 0) {
      list.textContent = t('file.versionEmpty')
      return
    }
    list.textContent = ''
    for (const v of versions) {
      const item = document.createElement('div')
      item.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 8px;background:var(--md-sys-color-surface-container-high);border-radius:8px'

      const meta = document.createElement('div')
      meta.style.cssText = 'font-size:12px;color:var(--md-sys-color-on-surface-variant);overflow:hidden;text-overflow:ellipsis;white-space:nowrap'
      const size = v.sizeBytes ? formatSize(v.sizeBytes) : ''
      meta.textContent = `${formatRelativeTime(v.createdAt)}${size ? ' · ' + size : ''}`
      item.appendChild(meta)

      const restoreBtn = document.createElement('md-filled-button') as HTMLElement
      restoreBtn.textContent = t('file.versionRestore')
      restoreBtn.setAttribute('style', '--md-filled-button-container-height:28px;font-size:12px')
      restoreBtn.addEventListener('click', async () => {
        restoreBtn.setAttribute('disabled', '')
        restoreBtn.textContent = t('file.versionRestoring')
        try {
          await filesApi.restoreVersion(v.id)
          toast(t('file.versionRestored'))
          // 通知文件列表刷新（内容已变）
          document.dispatchEvent(new CustomEvent('scloud:files-changed', { detail: { path: node.path } }))
        } catch {
          toast(t('file.versionRestoreFailed'))
          restoreBtn.removeAttribute('disabled')
          restoreBtn.textContent = t('file.versionRestore')
        }
      })
      item.appendChild(restoreBtn)

      list.appendChild(item)
    }
  } catch {
    list.textContent = t('file.versionLoadFailed')
  }
}

// ============================================================
// 多选渲染
// ============================================================

function renderMultiSelect(container: HTMLElement, nodes: FileNode[]): void {
  const header = document.createElement('div')
  header.className = 'props-header props-multi-header'

  const iconWrapper = document.createElement('div')
  iconWrapper.className = 'props-header-icon'
  const multiIcon = createIcon('select_all')
  multiIcon.style.fontSize = 'var(--scloud-icon-3xl)'
  multiIcon.style.color = 'var(--md-sys-color-primary)'
  iconWrapper.appendChild(multiIcon)
  header.appendChild(iconWrapper)

  const info = document.createElement('div')
  info.className = 'props-header-info'

  const title = document.createElement('div')
  title.className = 'props-multi-title'
  title.textContent = t('props.selectedItems', { n: String(nodes.length) })
  info.appendChild(title)

  header.appendChild(info)
  container.appendChild(header)

  // 统计信息
  const table = document.createElement('div')
  table.className = 'props-table'

  const fileCount = nodes.filter((n) => n.type === 'file').length
  const dirCount = nodes.filter((n) => n.type === 'dir').length
  const totalSize = nodes.reduce((sum, n) => sum + (n.type === 'file' ? n.size : 0), 0)

  addPropRow(table, t('props.type'), t('props.containsItems', { n: String(nodes.length) }))
  if (dirCount > 0) addPropRow(table, t('fileList.folder'), t('admin.itemCount', { n: String(dirCount) }))
  if (fileCount > 0) addPropRow(table, t('fileList.file'), t('admin.itemCount', { n: String(fileCount) }))
  if (totalSize > 0) addPropRow(table, t('props.totalSize'), formatSize(totalSize))

  container.appendChild(table)

  // 列表预览
  const listSection = document.createElement('div')
  listSection.className = 'props-list-section'

  const listTitle = document.createElement('div')
  listTitle.className = 'props-section-title'
  listTitle.textContent = t('file.selectedItems')
  listSection.appendChild(listTitle)

  const list = document.createElement('div')
  list.className = 'props-file-list'

  for (const n of nodes.slice(0, 20)) {
    const item = document.createElement('div')
    item.className = 'props-file-item'

    item.appendChild(createFileIcon(n, 24))

    const nameSpan = document.createElement('span')
    nameSpan.className = 'props-file-name'
    nameSpan.textContent = n.name
    nameSpan.title = n.path
    item.appendChild(nameSpan)

    const sizeSpan = document.createElement('span')
    sizeSpan.className = 'props-file-size'
    sizeSpan.textContent = n.type === 'file' ? formatSize(n.size) : '—'
    item.appendChild(sizeSpan)

    list.appendChild(item)
  }

  if (nodes.length > 20) {
    const more = document.createElement('div')
    more.className = 'props-more-hint'
    more.textContent = t('props.containsItems', { n: String(nodes.length - 20) })
    list.appendChild(more)
  }

  listSection.appendChild(list)
  container.appendChild(listSection)
}

// ============================================================
// 辅助函数
// ============================================================

function addPropRow(container: HTMLElement, label: string, value: string, mono = false): void {
  const row = document.createElement('div')
  row.className = 'props-prop-row'

  const k = document.createElement('span')
  k.className = 'props-prop-key'
  k.textContent = label
  row.appendChild(k)

  const v = document.createElement('span')
  v.className = 'props-prop-value'
  if (mono) v.classList.add('mono')
  v.textContent = value
  row.appendChild(v)

  container.appendChild(row)
}

function getFileTypeLabel(node: FileNode): string {
  if (node.mime) {
    // 将 MIME 类型映射到 i18n key（未收录的类型回退显示原始 MIME）
    const mimeKeyMap: Record<string, string> = {
      'text/plain': 'fileType.text',
      'text/html': 'fileType.html',
      'application/pdf': 'fileType.pdf',
      'image/jpeg': 'fileType.jpeg',
      'image/png': 'fileType.png',
      'image/gif': 'fileType.gif',
      'image/webp': 'fileType.webp',
      'video/mp4': 'fileType.mp4',
      'audio/mpeg': 'fileType.mp3',
      'application/zip': 'fileType.zip',
      'application/x-rar-compressed': 'fileType.rar',
      'application/x-7z-compressed': 'fileType.7z',
      'application/json': 'fileType.json',
      'text/markdown': 'fileType.markdown',
      'application/vnd.ms-excel': 'fileType.excel',
      'application/msword': 'fileType.word',
    }
    const key = mimeKeyMap[node.mime]
    return key ? t(key) : node.mime
  }
  if (node.ext) {
    return t('fileType.ext', { ext: node.ext.toUpperCase() })
  }
  return t('fileType.file')
}
