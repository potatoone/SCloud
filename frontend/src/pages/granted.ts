/**
 * 共享给我页 — /granted
 *
 * 列出"别人显式授予我 ACL"的目录/文件(后端 GET /files/granted):
 * 仅含有效权限包含读取的节点,属主是自己的不出现,祖先与后代同时命中时只保留祖先。
 * 与 /shared-by-me(我的分享,发出视角)互为反向。
 *
 * 点击行为与收藏页一致:目录导航到 /files<path>,文件按类型分发(图片/音视频浮层预览、
 * 文本进编辑器)。不提供"打开所在目录"——被授权节点的父目录可能不可读,直接依赖
 * 深链进入该节点本身。
 */
import '@/components/md'
import { filesApi, type GrantedRoot } from '@/lib/api/files'
import { createPage, createEmptyState, createLoading } from '@/components/ui'
import { createFileRow, createFileRowList, toPseudoNode } from '@/components/file/file-row'
import { handleFileOpen } from '@/components/file/file-list-types'
import { Perm, type PermKey } from '@/types/permission'
import { t } from '@/stores/i18n-store'

/** 权限位与 i18n 标签(顺序即展示顺序,与权限对话框一致)。 */
const PERM_ITEMS: { key: PermKey; labelKey: string }[] = [
  { key: 'Read', labelKey: 'perm.read' },
  { key: 'Write', labelKey: 'perm.write' },
  { key: 'Delete', labelKey: 'perm.delete' },
  { key: 'Share', labelKey: 'perm.share' },
  { key: 'Upload', labelKey: 'perm.upload' },
  { key: 'Download', labelKey: 'perm.download' },
]

/** 权限掩码 → 可读文本(如 "读取 / 下载";未知位以 ?N 标注,避免误判为全权限)。 */
function describePerms(perm: number): string {
  if (perm === 0) return t('perm.none')
  const parts = PERM_ITEMS.filter((item) => (perm & Perm[item.key]) !== 0).map((item) => t(item.labelKey))
  const known = PERM_ITEMS.reduce((acc, item) => acc | Perm[item.key], 0)
  if ((perm & ~known) !== 0) parts.push(`?${perm & ~known}`)
  return parts.join(' / ')
}

export function createGrantedPage(): HTMLElement {
  // 纯页（与最近访问/搜索一致）：不带文件管理侧栏，独立开窗不再多出侧栏
  const { container, content } = createPage(t('granted.title'), t('granted.subtitle'))

  content.appendChild(createLoading())
  void loadGranted(content)

  return container
}

async function loadGranted(container: HTMLElement): Promise<void> {
  try {
    const result = await filesApi.granted()
    container.innerHTML = ''

    if (result.items.length === 0) {
      container.appendChild(createEmptyState(t('granted.empty'), 'folder_shared'))
      return
    }

    if (result.truncated) {
      const hint = document.createElement('div')
      hint.className = 'file-list-count'
      hint.style.cssText =
        'font-size:var(--scloud-text-sm);color:var(--md-sys-color-on-surface-variant);margin-bottom:var(--scloud-space-2)'
      hint.textContent = t('granted.truncated', { n: String(result.items.length) })
      container.appendChild(hint)
    }

    const list = createFileRowList()
    for (const item of result.items) {
      list.appendChild(createGrantedRow(item))
    }
    container.appendChild(list)
  } catch (err) {
    container.innerHTML = ''
    const msg = err instanceof Error ? err.message : t('common.failed')
    container.appendChild(createEmptyState(msg, 'error_outline'))
  }
}

function createGrantedRow(item: GrantedRoot): HTMLElement {
  const owner = item.ownerName || item.ownerId
  // 伪节点仅用于图标渲染;真正打开时按 path/name 分发。
  const pseudo = toPseudoNode({ name: item.name, isDir: item.isDir, path: item.path })

  return createFileRow({
    node: pseudo,
    title: item.name,
    subtitle: [item.path, t('granted.from', { name: owner }), describePerms(item.perm)].join(' · '),
    onClick: () => {
      if (item.isDir) {
        import('@/core/router').then(({ router }) =>
          import('@/lib/path').then(({ encodePath }) =>
            router.navigate(`/files${encodePath(item.path)}`),
          ),
        )
      } else {
        handleFileOpen(pseudo)
      }
    },
  })
}
