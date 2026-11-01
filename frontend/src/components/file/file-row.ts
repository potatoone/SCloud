/**
 * 通用文件行 — 回收站 / 收藏 / 最近访问 / 搜索 / 共享等页面的统一行组件。
 *
 * 与主文件列表同一视觉语言：分类配色图标（支持缩略图）、标题 + 副标题、
 * 右侧操作区、悬浮高亮。替代各页面手写的内联样式行。
 */
import '@/components/md'
import { createIcon } from '@/components/md'
import type { FileNode } from '@/types/file'
import { createFileIcon } from '@/components/file/file-icon'

export interface FileRowNode {
  name: string
  isDir?: boolean
  type?: 'file' | 'dir'
  mime?: string
  path?: string
  size?: number
}

export interface FileRowOptions {
  /** 文件节点 — 提供时按类型渲染配色图标/缩略图 */
  node?: FileRowNode
  /** 无节点时的 Material 图标名（如 share / folder_shared） */
  iconName?: string
  title: string
  subtitle?: string
  /** 标题前的附加元素（如密码锁图标） */
  leading?: HTMLElement
  /** 右侧操作按钮 */
  actions?: HTMLElement[]
  /** 整行点击 */
  onClick?: (e: MouseEvent) => void
}

/** 由部分字段构造可用于图标渲染的伪 FileNode */
export function toPseudoNode(p: FileRowNode): FileNode {
  const ext = p.name.includes('.') ? p.name.split('.').pop() || '' : ''
  const isDir = p.isDir ?? p.type === 'dir'
  return {
    id: '',
    name: p.name,
    path: p.path || '',
    parentPath: '',
    type: isDir ? 'dir' : 'file',
    size: p.size || 0,
    mime: p.mime || '',
    ext,
    ownerId: '',
    ownerName: '',
    storageId: '',
    createdAt: '',
    updatedAt: '',
    perms: 0,
    hasThumb: false,
  }
}

/** 创建文件行列表容器 */
export function createFileRowList(): HTMLElement {
  const list = document.createElement('div')
  list.className = 'file-row-list'
  return list
}

/** 创建统一文件行 */
export function createFileRow(opts: FileRowOptions): HTMLElement {
  const row = document.createElement('div')
  row.className = 'file-row'
  if (!opts.onClick) row.classList.add('static')

  // 图标
  const iconArea = document.createElement('span')
  iconArea.className = 'file-row-icon'
  if (opts.node) {
    iconArea.appendChild(createFileIcon(toPseudoNode(opts.node), 26))
  } else if (opts.iconName) {
    iconArea.appendChild(createIcon(opts.iconName))
  }
  row.appendChild(iconArea)

  // 标题 + 副标题
  const info = document.createElement('div')
  info.className = 'file-row-info'

  const titleLine = document.createElement('div')
  titleLine.className = 'file-row-title-line'
  const title = document.createElement('span')
  title.className = 'file-row-title'
  title.textContent = opts.title
  title.title = opts.title
  titleLine.appendChild(title)
  if (opts.leading) titleLine.appendChild(opts.leading)
  info.appendChild(titleLine)

  if (opts.subtitle) {
    const sub = document.createElement('div')
    sub.className = 'file-row-sub'
    sub.textContent = opts.subtitle
    info.appendChild(sub)
  }
  row.appendChild(info)

  // 操作区
  if (opts.actions && opts.actions.length > 0) {
    const actions = document.createElement('div')
    actions.className = 'file-row-actions'
    for (const a of opts.actions) actions.appendChild(a)
    row.appendChild(actions)
  }

  if (opts.onClick) row.addEventListener('click', opts.onClick)
  return row
}
