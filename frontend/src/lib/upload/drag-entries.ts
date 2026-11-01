/**
 * 拖拽项收集 — 从 DataTransfer 读取散文件与整棵目录树。
 *
 * 关键约束:DataTransferItem.webkitGetAsEntry() 必须在 drop 事件的**同步阶段**
 * 调用 —— 事件循环一转,items 列表即失效(全部返回 null)。因此本函数在首个
 * await 之前同步抓取全部 entry,之后的异步递归只操作 entry 对象
 * (FileSystemEntry 不受事件生命周期限制,可安全延后读取)。
 *
 * 资源保护:单次拖入的文件数与目录深度有上限(超大目录树如 node_modules
 * 不至于卡死页面);达到上限后剩余条目被跳过,返回值以 truncated 标记,
 * 由调用方决定如何提示。
 */

export interface DroppedItem {
  file: File
  /** 相对路径(含文件名),如 "docs/sub/a.txt";散文件拖入时为纯文件名 */
  relPath: string
}

export interface DroppedCollection {
  items: DroppedItem[]
  /** 是否因超出数量上限被截断 */
  truncated: boolean
}

/** 单次拖入的文件数上限 */
const MAX_FILES = 5000
/** 目录遍历深度上限 */
const MAX_DEPTH = 32

/** FileSystemFileEntry.file 的 Promise 封装 */
function readEntryFile(entry: FileSystemFileEntry): Promise<File> {
  return new Promise((resolve, reject) => entry.file(resolve, reject))
}

/**
 * 读全目录条目。
 * readEntries 每次最多返回 ~100 条(浏览器实现相关),只调一次会静默丢掉
 * 大目录的剩余条目 —— 必须循环读到空批。
 */
function readAllDirEntries(dir: FileSystemDirectoryEntry): Promise<FileSystemEntry[]> {
  return new Promise((resolve, reject) => {
    const reader = dir.createReader()
    const all: FileSystemEntry[] = []
    const readBatch = (): void => {
      reader.readEntries(
        (batch) => {
          if (batch.length === 0) {
            resolve(all)
            return
          }
          all.push(...batch)
          readBatch()
        },
        (err) => reject(err),
      )
    }
    readBatch()
  })
}

/**
 * 收集拖入的文件与目录树。
 * 必须在 drop 事件处理器中**同步调用**(见文件头注释)。
 * 浏览器不支持 entry API 时退回纯文件列表(旧行为)。
 */
export async function collectDroppedFiles(dt: DataTransfer): Promise<DroppedCollection> {
  // ---- 同步阶段:抓取全部 entry(首个 await 之前) ----
  const entries: FileSystemEntry[] = []
  for (const item of Array.from(dt.items)) {
    if (item.kind !== 'file') continue
    const entry = item.webkitGetAsEntry?.() ?? null
    if (entry) entries.push(entry)
  }

  // ---- 浏览器不支持 entry API → 退回 dt.files(旧行为) ----
  if (entries.length === 0) {
    return {
      items: Array.from(dt.files).map((f) => ({ file: f, relPath: f.name })),
      truncated: false,
    }
  }

  // ---- 全部为散文件(无目录)→ 保持旧行为:不加拖入项名称前缀 ----
  if (!entries.some((en) => en.isDirectory)) {
    const items: DroppedItem[] = []
    for (const en of entries) {
      if (!en.isFile) continue
      items.push({
        file: await readEntryFile(en as FileSystemFileEntry),
        relPath: en.name,
      })
    }
    return { items, truncated: false }
  }

  // ---- 含目录 → 递归展开;目录自身名称作为相对路径的根前缀 ----
  const items: DroppedItem[] = []
  let truncated = false

  const walk = async (entry: FileSystemEntry, prefix: string, depth: number): Promise<void> => {
    if (items.length >= MAX_FILES) {
      truncated = true
      return
    }
    if (depth > MAX_DEPTH) {
      truncated = true
      return
    }
    if (entry.isFile) {
      const file = await readEntryFile(entry as FileSystemFileEntry)
      items.push({ file, relPath: prefix + entry.name })
      return
    }
    if (entry.isDirectory) {
      const children = await readAllDirEntries(entry as FileSystemDirectoryEntry)
      for (const child of children) {
        await walk(child, `${prefix}${entry.name}/`, depth + 1)
        if (items.length >= MAX_FILES) {
          truncated = true
          return
        }
      }
    }
  }

  for (const en of entries) {
    await walk(en, '', 1)
  }
  return { items, truncated }
}
