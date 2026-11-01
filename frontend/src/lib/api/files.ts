/**
 * 文件相关 API — 列目录、目录树、mkdir、rename、copy、move、delete、zip、unzip、download、properties、content、thumbnail、ACL。
 *
 * @see docs/api/README.md
 *
 * 所有方法基于 lib/api/client.ts 封装，自动处理 token 刷新与错误解包。
 */
import { client, del, putBinary, requestBlob, requestChunkedBlob, LONG_TIMEOUT_MS } from '@/lib/api/client'
import { clientApiBase } from '@/lib/env'
import type { FileListResult, NodeType } from '@/types/file'

// ============================================================
// 本地类型定义（不在冻结契约 types/*.ts 中，按需在此定义）
// ============================================================

/** 历史版本（GET /files/versions 返回项，对应后端 sc_node_versions） */
export interface FileVersion {
  id: number
  nodeId: number
  sha256: string
  storagePath: string
  sizeBytes?: number | null
  mime?: string | null
  ext?: string | null
  createdBy?: number | null
  createdAt: string
}

/** 目录树节点（GET /files/tree 返回的子目录列表项） */
export interface TreeNode {
  id: string
  name: string
  path: string
  type: NodeType
  hasChildren: boolean
}

/** 文本文件内容（GET /files/content 返回） */
export interface TextContent {
  path: string
  content: string
  language?: string
  updatedAt: string
  size: number
  mime: string
}

/** 保存文本内容响应（PUT /files/content 返回） */
export interface PutContentResult {
  /** 保存后的更新时间（RFC3339），作为下一次保存的乐观锁基准 */
  updatedAt: string
  size: number
  sha256?: string
}

/** 协作会话建立响应（POST /files/collab-session 返回） */
export interface CollabSessionResult {
  /** 协作票据（HMAC，绑定路径与过期时间），直连 office 服务时携带 */
  ticket: string
  /** office 服务地址（ws://…，来自后端 office.base_url 配置） */
  wsUrl: string
  /** 会话角色：editor 可编辑；viewer 只读（服务端按票据强制执行） */
  role: 'editor' | 'viewer'
  /** 编辑席位上限（office 服务执行） */
  maxEditors: number
  /** 票据有效期（秒） */
  expiresIn: number
}

/** 回收站列表项 */
export interface TrashItem {
  id: string
  path: string
  name: string
  isDir: boolean
  size: number
  deletedAt: string
  expireAt?: string
}

/** 回收站列表响应 */
export interface TrashListResult {
  items: TrashItem[]
  total: number
}

/** 文件详细属性（GET /files/properties） */
export interface FileProperties {
  path: string
  name: string
  type: NodeType
  size: number
  mime: string
  ext: string
  createdAt: string
  updatedAt: string
  sha256?: string
  perms: number
  storageId: string
  storageType: string
  ownerId: string
  ownerName: string
  /** 目录子项数量 */
  childCount?: number
  /** 目录子项合计大小 */
  totalSize?: number
}

/**
 * ACL 条目 — 对应后端 service.NodeACLEntry。
 *
 * id 为十进制字符串：后端主键是 Snowflake，当前量级约 9e16，超出 JS Number 的
 * 安全整数上限 2^53≈9e15。若作为数字接收会在 JSON.parse 阶段丢精度，
 * 拿到一个"看着像 ID 但不存在"的值，撤销授权时会静默失败或误伤同类主体。
 */
export interface AclEntry {
  /** 主体 ID（用户 ID 或组 ID，十进制字符串） */
  id: string
  /** 用户名 / 组名（主体已被删除时为空串） */
  name: string
  /** true = 组级 ACL，false = 用户级 */
  isGroup: boolean
  /** 权限位掩码：1 读 / 2 写 / 4 删 / 8 分享 / 16 上传 / 32 下载，按位或组合 */
  perm: number
  /** 主体是否仍存在（false = 用户或组已被删除，条目为残留） */
  exists: boolean
}

/** 节点 ACL 列表 — 对应后端 service.NodeACLResult */
export interface NodeAclResult {
  /** 规范化后的节点路径 */
  path: string
  nodeId: string
  ownerId: string
  /** 请求者对该节点的有效权限位（admin / owner 为全权限） */
  effective: number
  /** ACL 条目（用户级在前，组级在后） */
  entries: AclEntry[]
}

/** 可授权主体（用户 / 组）最小标识 — 对应后端 service.NodeACLSubject */
export interface AclPrincipal {
  id: string
  name: string
  /** 昵称（仅用户级） */
  nickname?: string
}

/** "共享给我"条目 — 对应后端 service.GrantedRoot */
export interface GrantedRoot {
  /** 节点虚拟路径 */
  path: string
  /** 节点名 */
  name: string
  /** 是否目录 */
  isDir: boolean
  /** 我对该节点的有效权限位（保证包含 Read） */
  perm: number
  /** 属主 ID（十进制字符串，防 Snowflake 精度丢失） */
  ownerId: string
  /** 属主用户名（解析失败时为空串） */
  ownerName: string
}

/** "共享给我"列表 — 对应后端 service.GrantedRootsResult */
export interface GrantedRootsResult {
  items: GrantedRoot[]
  /** 是否因超过 200 条被截断 */
  truncated: boolean
}

/** 列目录请求参数 */
export interface ListParams {
  path: string
  page?: number
  pageSize?: number
  sort?: string
  dir?: 'asc' | 'desc'
  showHidden?: boolean
}

// ============================================================
// API 方法
// ============================================================

export const filesApi = {
  /** 列目录 */
  list: (p: ListParams) =>
    client.get<FileListResult>('/files', {
      search: {
        path: p.path,
        page: p.page,
        pageSize: p.pageSize,
        sort: p.sort,
        dir: p.dir,
        showHidden: p.showHidden,
      },
    }),

  /** 获取目录树子节点（仅目录） */
  tree: (path: string) =>
    client.get<{ items: TreeNode[] }>('/files/tree', { search: { path } }).then(r => r.items ?? []),

  /** 创建文件夹 */
  mkdir: (path: string, name: string) =>
    client.post<void>('/files/mkdir', { path, name }),

  /** 重命名 */
  rename: (path: string, name: string) =>
    client.post<void>('/files/rename', { path, name }),

  /** 复制 */
  copy: (paths: string[], dest: string) =>
    client.post<void>('/files/copy', { srcPaths: paths, dstPath: dest }),

  /** 移动 */
  move: (paths: string[], dest: string) =>
    client.post<void>('/files/move', { srcPaths: paths, dstPath: dest }),

  /** 删除（进回收站） */
  delete: (paths: string[]) =>
    client.post<void>('/files/delete', { paths }),

  /** 压缩（长任务：服务端子进程打包，前端用长超时避免被 30s 误杀） */
  zip: (paths: string[], name: string) =>
    client.post<void>('/files/zip', { paths, dstName: name }, { timeout: LONG_TIMEOUT_MS }),

  /** 解压（长任务：服务端子进程解包，前端用长超时避免被 30s 误杀） */
  unzip: (path: string) =>
    client.post<void>('/files/unzip', { path }, { timeout: LONG_TIMEOUT_MS }),

  /** 列出某文件的历史版本(P1-3 版本控制) */
  listVersions: (nodeId: number) =>
    client.get<FileVersion[]>('/files/versions', { search: { nodeId } }),

  /** 回滚到指定历史版本(P1-3 版本控制) */
  restoreVersion: (versionId: number) =>
    client.post<unknown>('/files/versions/restore', { versionId }),

  /** 获取文件详细属性 */
  properties: (path: string) =>
    client.get<FileProperties>('/files/properties', { search: { path } }),

  /** 获取文本文件内容 */
  getContent: (path: string) =>
    client.get<TextContent>('/files/content', { search: { path } }),

  /**
   * 保存文本文件内容。
   *
   * baseUpdatedAt 为加载内容时拿到的 updatedAt，回传后端做乐观锁冲突检测：
   * 与库中当前 updated_at 不一致时返回 409（业务码 3005），避免"后写静默覆盖先写"。
   * 缺省时不传该字段，后端跳过冲突检测（保持旧行为可用）。
   */
  putContent: (path: string, content: string, baseUpdatedAt?: string) =>
    client.put<PutContentResult>('/files/content', {
      path,
      content,
      ...(baseUpdatedAt ? { baseUpdatedAt } : {}),
    }),

  /**
   * 覆盖保存二进制文件内容（自研文档格式 swd/sxl/spt 的编辑器保存）。
   * body 为容器 zip 原始字节；baseUpdatedAt 语义同 putContent（乐观锁）。
   */
  putBinary: (path: string, data: Blob, baseUpdatedAt?: string) =>
    putBinary<PutContentResult>('/files/binary', data, {
      path,
      ...(baseUpdatedAt ? { baseUpdatedAt } : {}),
    }),

  /**
   * 建立文档协作会话（swd）：主后端校验写权限后签发协作票据，
   * 前端凭票据直连 office 服务 WS（y-websocket 协议）。
   * 协作服务未部署时返回 503（调用方应回退单机编辑）。
   */
  collabSession: (path: string) =>
    client.post<CollabSessionResult>('/files/collab-session', { path }),

  /**
   * 下载文件（返回 Blob + 响应头）；大文件分片拉取，避免单次响应体过大被中断。
   * opts.signal 用于取消；opts.onProgress 上报分片进度。
   */
  download: (
    path: string,
    opts?: { signal?: AbortSignal; onProgress?: (loaded: number, total: number) => void },
  ) =>
    requestChunkedBlob(`/files/download?path=${encodeURIComponent(path)}`, {
      signal: opts?.signal,
      onProgress: opts?.onProgress,
    }),

  /** 获取缩略图 Blob */
  thumbnail: async (path: string, size: number): Promise<Blob> => {
    const { blob } = await requestBlob(
      `/thumbnail?path=${encodeURIComponent(path)}&size=${size}`,
    )
    return blob
  },

  /**
   * 取媒体访问票据（/preview 的 URL 凭证）。
   *
   * <audio>/<video>/<img> 由浏览器直接发起请求，无法携带 Authorization 头，
   * 因此先取一张绑定该 path 的票据，放进 URL 交给原生元素流式播放。
   */
  mediaTicket: (path: string, signal?: AbortSignal) =>
    client.get<{ ticket: string; expiresAt: number }>('/files/media-ticket', {
      search: { path },
      signal,
    }),

  /**
   * 预览流地址：把票据放进 URL，交给浏览器原生媒体栈。
   *
   * 浏览器会自行发起 Range 请求、边下边播、按需 seek，无需把整文件读进 JS 内存。
   */
  previewStreamUrl: (path: string, ticket: string) =>
    `${clientApiBase.replace(/\/$/, '')}/preview?path=${encodeURIComponent(path)}&ticket=${encodeURIComponent(ticket)}`,

  /** 收藏操作 */
  favorites: {
    list: (signal?: AbortSignal) =>
      client.get<FileListResult>('/favorites', { signal }),
    add: (path: string) =>
      client.post<void>('/favorites', { path }),
    remove: (path: string) =>
      del<void>(`/favorites?path=${encodeURIComponent(path)}`),
  },

  /** 最近访问 */
  recent: (signal?: AbortSignal) =>
    client.get<FileListResult>('/files/recent', { signal }),

  /**
   * 回收站列表（服务端分页；后端默认 pageSize=50、上限 500）。
   *
   * 必须分页调取而非一次拉全量:回收站积压数万条时,"默认 50 条"会静默
   * 截断 —— 用户以为已经清空/还原了全部,实际还有大量条目留在服务端。
   */
  trashList: (
    p?: { page?: number; pageSize?: number; sort?: string },
    signal?: AbortSignal,
  ) => client.get<TrashListResult>('/trash', { search: { ...p }, signal }),

  /**
   * 清空回收站。
   *
   * 三类计数要分开看:实际清理 / 因非属主被跳过 / 处置失败。以前声明为 void,
   * 服务端返回 count=0(全部被跳过)也照样弹"回收站已清空",用户只看到"点了
   * 没反应、列表还在",完全无从判断卡在哪一步。
   */
  emptyTrash: () =>
    client.post<{ count: number; purged: number; skipped: number; failed: number }>(
      '/trash/empty',
    ),

  /** 从回收站恢复（IDs 保持 string，避免 Snowflake ID 精度丢失） */
  restore: (ids: string[]) =>
    client.post<void>('/trash/restore', { ids }),

  /** 搜索文件（服务端分页；后端默认 pageSize=50） */
  search: (
    q: string,
    p?: { page?: number; pageSize?: number },
    signal?: AbortSignal,
  ) => client.get<FileListResult>('/search', { search: { q, ...p }, signal }),

  /**
   * ACL 目录权限管理。
   *
   * 后端判定：admin 或该节点 owner 才能读写。
   * 权限按"就近 ACL 祖先"继承 —— 授予一个目录等于授予其整棵子树。
   */
  acl: {
    /** 列出路径上的 ACL 条目与自己的有效权限 */
    list: (path: string) =>
      client.get<NodeAclResult>('/files/acl', { search: { path } }),

    /** 授予 / 更新用户权限（upsert；perm = 0 表示显式无权限） */
    setUser: (path: string, userId: string, perm: number) =>
      client.put<void>('/files/acl/user', { path, userId, perm }),

    /** 撤销用户权限 */
    removeUser: (path: string, userId: string) =>
      del<void>(`/files/acl/user?path=${encodeURIComponent(path)}&userId=${encodeURIComponent(userId)}`),

    /** 授予 / 更新用户组权限（upsert） */
    setGroup: (path: string, groupId: string, perm: number) =>
      client.put<void>('/files/acl/group', { path, groupId, perm }),

    /** 撤销用户组权限 */
    removeGroup: (path: string, groupId: string) =>
      del<void>(`/files/acl/group?path=${encodeURIComponent(path)}&groupId=${encodeURIComponent(groupId)}`),

    /** 检索可授权的用户（关键字至少 2 个字符，短于此后端返回空集） */
    searchUsers: (q: string, limit = 20) =>
      client
        .get<{ users: AclPrincipal[] }>('/principals', { search: { type: 'user', q, limit } })
        .then((r) => r.users ?? []),

    /** 列出全部可授权的用户组 */
    listGroups: () =>
      client
        .get<{ groups: AclPrincipal[] }>('/principals', { search: { type: 'group' } })
        .then((r) => r.groups ?? []),
  },

  /** 共享给我：别人显式授予我读权限的节点（使用视角；与 acl 的管理视角互补） */
  granted: () => client.get<GrantedRootsResult>('/files/granted'),
}

/**
 * 从 Content-Disposition 解析文件名。
 * 优先 RFC 5987 的 `filename*=UTF-8''<pct-encoded>`，其次 `filename="..."`，
 * 都取不到时回退为路径末段。
 */
export function filenameFromDisposition(disposition: string | null, path: string): string {
  const fallback = sanitizeFileName(path.split('/').pop() || '', 'download')
  if (!disposition) return fallback

  const utf8Match = disposition.match(/filename\*=UTF-8''([^;]+)/i)
  if (utf8Match?.[1]) {
    try {
      return sanitizeFileName(decodeURIComponent(utf8Match[1]), fallback)
    } catch {
      // 百分号序列非法 → 继续走下面的回退分支
    }
  }

  const match = disposition.match(/filename[^;=\n]*=((['"]).*?\2|[^;\n]*)/i)
  if (match?.[1]) {
    return sanitizeFileName(match[1].replace(/['"]/g, ''), fallback)
  }
  return fallback
}

/**
 * 净化用于 `a.download` 的文件名。
 *
 * 响应头来自服务端且可能夹带对方可控内容：路径分隔符会让部分下载管理器
 * 写穿预期目录，控制字符/NUL 会截断或污染文件名。这里统一替换分隔符并
 * 剔除控制字符，空结果回退到 fallback。
 */
function sanitizeFileName(name: string, fallback: string): string {
  // 逐码点过滤：控制字符（含 NUL）会截断/污染文件名，分隔符替换成下划线
  let out = ''
  for (const ch of name) {
    const code = ch.codePointAt(0) ?? 0
    if (code < 0x20 || code === 0x7f) continue
    out += ch === '/' || ch === '\\' ? '_' : ch
  }
  const cleaned = out.trim()
  return cleaned || fallback
}

/**
 * 触发浏览器保存 Blob。
 *
 * 注意:objectURL 必须**延迟**释放。若在 a.click() 后同步 revoke，
 * 下载可能在开始读取前失效（Chrome 表现为"失败 - 网络错误"），
 * 大文件尤其明显。
 */
export function saveBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.style.display = 'none'
  document.body.appendChild(a)
  a.click()
  document.body.removeChild(a)
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
}

/**
 * 触发浏览器下载文件。
 * 从响应头 Content-Disposition 解析文件名，回退到路径末尾段。
 * opts.signal 可取消；opts.onProgress 上报进度（透传给底层分片拉取）。
 */
export async function downloadFile(
  path: string,
  opts?: { signal?: AbortSignal; onProgress?: (loaded: number, total: number) => void },
): Promise<void> {
  const { blob, headers } = await filesApi.download(path, opts)
  saveBlob(blob, filenameFromDisposition(headers.get('Content-Disposition'), path))
}
