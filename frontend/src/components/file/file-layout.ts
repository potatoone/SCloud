/**
 * 文件管理布局 — 持久化侧栏 + 右侧内容区。
 *
 * 回收站、收藏、分享等页面共用此布局，
 * 确保左侧目录树始终可见，点击侧栏链接时只切换右侧内容。
 */
import { createFolderTree } from '@/components/file/folder-tree'

/**
 * 创建文件管理布局。
 * @returns container 整体容器, contentArea 右侧内容挂载点
 */
export function createFileManagerLayout(): { container: HTMLElement; contentArea: HTMLElement } {
  const container = document.createElement('div')
  container.style.cssText = 'height:100%;display:flex;overflow:hidden'

  // 左侧目录树面板
  const treePanel = createFolderTree()
  container.appendChild(treePanel)

  // 右侧内容区（加 class 标记，供文件管理壳提取内容用）
  const contentArea = document.createElement('div')
  contentArea.className = 'file-manager-content'
  contentArea.style.cssText = 'flex:1;display:flex;flex-direction:column;overflow:hidden;min-width:0'
  container.appendChild(contentArea)

  return { container, contentArea }
}
