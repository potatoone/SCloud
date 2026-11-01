/**
 * 上传入队辅助 — 把"文件集合 + 相对路径"转换成上传任务,并确保相对路径中的
 * 父目录已存在。
 *
 * 为什么不能把 "sub/dir/file.txt" 直接作为 name 传给上传接口:
 * 后端 Init 对 name 做 sanitizeName(取 basename、丢弃目录部分,防穿越),
 * "sub/dir/file.txt" 会被拍平成 "file.txt" 落在目标目录 —— 目录结构静默丢失,
 * 且不同子目录的同名文件会互相报"同名已存在"。
 * 因此父目录必须由前端先建好,任务以"目标子目录 + 纯文件名"入队。
 */
import { ApiError } from '@/types/api'
import { getMimeByName } from '@/lib/mime'
import { joinPath } from '@/lib/path'
import { upload, type AddTaskInput } from '@/stores/upload-store'
import { filesApi } from '@/lib/api/files'

/** 后端业务码:同名已存在(response/error.go ErrCodeAlreadyExists) */
const ERR_ALREADY_EXISTS = 3002

export interface UploadEnqueueInput {
  file: File
  /** 相对路径(含文件名);缺省时使用 file.name(即落在 targetDir 根部) */
  relPath?: string
}

/**
 * 按层级逐层创建相对目录(父目录必须先于子目录存在),层内并行。
 * 目录已存在(业务码 3002)视为成功;其余错误向上抛出 —— 由调用方整体提示,
 * 避免把注定失败的任务静默塞进队列。
 */
async function ensureDirs(targetDir: string, relDirs: string[]): Promise<void> {
  const byDepth = new Map<number, string[]>()
  for (const rel of relDirs) {
    const depth = rel.split('/').filter(Boolean).length
    const bucket = byDepth.get(depth)
    if (bucket) bucket.push(rel)
    else byDepth.set(depth, [rel])
  }

  const depths = [...byDepth.keys()].sort((a, b) => a - b)
  for (const depth of depths) {
    await Promise.all(
      (byDepth.get(depth) ?? []).map(async (rel) => {
        const abs = joinPath(targetDir, rel)
        try {
          // mkdir(path=父目录, name=目录名)
          const parent = abs.slice(0, abs.lastIndexOf('/')) || '/'
          await filesApi.mkdir(parent, abs.slice(abs.lastIndexOf('/') + 1))
        } catch (err) {
          if (err instanceof ApiError && err.code === ERR_ALREADY_EXISTS) return
          throw err
        }
      }),
    )
  }
}

/**
 * 入队一组上传任务。
 *
 * @param targetDir 上传目标目录(规范路径)
 * @param items 文件集合(可带相对路径)
 * @returns 实际入队的任务数
 * @throws 父目录创建失败(除"已存在"外)时抛出,调用方提示;不入队任何任务
 */
export async function enqueueUploads(
  targetDir: string,
  items: UploadEnqueueInput[],
): Promise<number> {
  if (items.length === 0) return 0

  const relDirs = new Set<string>()
  const inputs: AddTaskInput[] = items.map((it) => {
    // 反斜杠归一 + 去掉开头的 /:FileSystemEntry 的 fullPath 以 / 开头,
    // Windows 剪贴板等来源可能带反斜杠;目录段不允许为空。
    const norm = (it.relPath || it.file.name).replace(/\\/g, '/').replace(/^\/+/, '')
    const lastSlash = norm.lastIndexOf('/')
    const relDir = lastSlash > 0 ? norm.slice(0, lastSlash) : ''
    const name = lastSlash > 0 ? norm.slice(lastSlash + 1) : norm

    if (relDir) relDirs.add(relDir)
    return {
      path: relDir ? joinPath(targetDir, relDir) : targetDir,
      name,
      size: it.file.size,
      mime: getMimeByName(name),
      mtime: Math.floor(it.file.lastModified / 1000),
      file: it.file,
    }
  })

  await ensureDirs(targetDir, [...relDirs])
  upload.addTasks(inputs)
  return inputs.length
}
