/**
 * 详情面板 — Explorer 风格右侧面板
 *
 * 选中单个文件时显示完整属性，未选中时显示当前文件夹信息。
 */
import '@/components/md'
import { createIcon } from '@/components/md'
import { filesApi } from '@/lib/api/files'
import { formatSize, formatDate } from '@/lib/utils'
import { t } from '@/stores/i18n-store'
import { createFileIcon } from '@/components/file/file-icon'
import type { FileNode } from '@/types/file'

/** 创建详情面板 */
export function createInfoPanel(): HTMLElement {
  const panel = document.createElement('div')
  panel.className = 'explorer-details-panel'
  return panel
}

/**
 * 每个面板一个请求代数(WeakMap,不挂 DOM)。
 * 异步 properties 请求返回时与当前代数比对,过期响应直接丢弃,
 * 避免快速切换选中项时旧请求晚到把上一文件的属性追加到当前面板。
 */
const panelGenerations = new WeakMap<HTMLElement, number>()

/** 更新详情面板内容 */
export async function updateInfoPanel(panel: HTMLElement, node: FileNode | null): Promise<void> {
  const generation = (panelGenerations.get(panel) ?? 0) + 1
  panelGenerations.set(panel, generation)

  if (!node) {
    panel.innerHTML = ''
    panel.appendChild(createEmptyDetails())
    return
  }

  panel.innerHTML = ''

  // 头部
  const header = document.createElement('div')
  header.className = 'details-header'

  const iconWrapper = document.createElement('div')
  iconWrapper.className = 'details-header-icon'
  iconWrapper.appendChild(createFileIcon(node, 40))
  header.appendChild(iconWrapper)

  const info = document.createElement('div')
  info.className = 'details-header-info'

  const name = document.createElement('div')
  name.className = 'details-header-name'
  name.textContent = node.name
  name.title = node.name
  info.appendChild(name)

  const typeLabel = document.createElement('div')
  typeLabel.className = 'details-header-type'
  typeLabel.textContent = node.type === 'dir' ? t('fileList.folder') : (node.ext ? t('fileList.fileWithType', { ext: node.ext.toUpperCase() }) : t('fileList.file'))
  info.appendChild(typeLabel)

  header.appendChild(info)
  panel.appendChild(header)

  // 属性表
  const table = document.createElement('div')
  table.className = 'details-table'

  addPropRow(table, t('props.size'), node.type === 'dir' ? '--' : formatSize(node.size))
  addPropRow(table, t('props.modified'), formatDate(node.updatedAt))
  addPropRow(table, t('props.location'), node.parentPath || '/')

  panel.appendChild(table)

  // 行内新建/重命名尚未提交时,列表里的行是乐观插入的临时节点,后端并不存在:
  // 此时请求 /files/properties 必然 404(控制台噪声 + 无意义请求),等提交后再拉。
  if (document.querySelector('.file-inline-rename')) return

  // 异步详细属性(带代数校验,过期响应丢弃)
  try {
    const props = await filesApi.properties(node.path)
    if (panelGenerations.get(panel) !== generation) return
    if (props) {
      if (props.childCount !== undefined && node.type === 'dir') {
        addPropRow(table, t('props.contains'), t('props.containsItems', { n: String(props.childCount) }))
      }
      if (props.totalSize !== undefined && props.totalSize > 0) {
        addPropRow(table, t('props.totalSize'), formatSize(props.totalSize))
      }
      addPropRow(table, t('props.created'), formatDate(props.createdAt))
      if (props.ownerName) addPropRow(table, t('props.owner'), props.ownerName)
      if (props.storageType) addPropRow(table, t('props.storage'), props.storageType)
      if (props.sha256) addPropRow(table, 'SHA-256', props.sha256.substring(0, 16) + '...', true)
    }
  } catch { /* ignore */ }
}

/** 空状态 */
function createEmptyDetails(): HTMLElement {
  const empty = document.createElement('div')
  empty.className = 'details-empty'

  const icon = createIcon('description')
  icon.style.fontSize = 'var(--scloud-icon-2xl)'
  icon.style.opacity = '0.5'
  empty.appendChild(icon)

  const text = document.createElement('p')
  text.textContent = t('file.selectToView')
  empty.appendChild(text)

  return empty
}

function addPropRow(container: HTMLElement, label: string, value: string, mono = false): void {
  const row = document.createElement('div')
  row.className = 'details-prop-row'

  const k = document.createElement('span')
  k.className = 'details-prop-key'
  k.textContent = label
  row.appendChild(k)

  const v = document.createElement('span')
  v.className = 'details-prop-value'
  if (mono) v.classList.add('mono')
  v.textContent = value
  v.title = value
  row.appendChild(v)

  container.appendChild(row)
}
