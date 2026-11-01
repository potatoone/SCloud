/** 节点类型 */
export type NodeType = 'file' | 'dir'

/** 文件/目录节点 */
export interface FileNode {
  id: string
  name: string
  path: string
  parentPath: string
  type: NodeType
  size: number
  mime: string
  ext: string
  ownerId: string
  ownerName: string
  storageId: string
  sha256?: string
  createdAt: string
  updatedAt: string
  perms: number
  hasThumb: boolean
}

/** 列目录响应 */
export interface FileListResult {
  items: FileNode[]
  total: number
}
