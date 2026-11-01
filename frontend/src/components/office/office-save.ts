/**
 * doc / slide（及后续 sheet）编辑器共用的「资产缓存 + 容器保存」基础设施。
 *
 * 为什么抽到这里：doc-editor 与 slide-editor 各自内联实现了几乎逐字一致的
 * - 错误码常量（冲突 / 超限）
 * - 资产 objectURL 缓存（'assets/<名>' → objectURL）
 * - 单机保存编排（收集被引用资产 → 重建容器 → PUT /files/binary → 乐观锁冲突处理）
 * 抽成公共实现后，两端行为保持一致，且只在此处维护冲突 / 超限的错误码口径。
 *
 * 注意：三种格式的**协作保存**（Y.Doc/模型 → 打包 → 回写，含自动保存去抖与
 * 退避重试）是各编辑器自己的逻辑，未纳入本模块；它们复用本模块导出的错误码
 * 判定 `isStaleBaseError` 与基准刷新 `refreshWriteBase`（R8 P2-3：判定分散在三
 * 端各写一份，正是 4006 被整体漏掉的原因，故收敛到这里）。
 */
import { buildOfficeContainer } from '@/lib/office/container'
import { filesApi } from '@/lib/api/files'
import { t } from '@/stores/i18n-store'
import { showTitlebarHint } from '@/components/titlebar-hint'
import { ApiError } from '@/types/api'
import type { OfficeManifest } from '@/lib/office/types'

/** 与文本编辑器一致的保存冲突业务码（response.ErrCodeFileConflict） */
export const ERR_CODE_FILE_CONFLICT = 3005
/** 文件过大（response.ErrCodeFileTooLarge） */
export const ERR_CODE_FILE_TOO_LARGE = 4003
/**
 * 覆盖写缺少乐观锁基准（response.ErrCodeMissingWriteBase，HTTP 400）。
 *
 * 与 3005 的区别：3005 是"基准存在但已过期"（真冲突），4006 是"后端压根没拿到
 * 基准"（如 collab 启动时 properties 查询失败 → baseUpdatedAt 为 undefined）。
 * 前端此前全仓不认 4006，它会落进通用失败分支 → 4s/8s/…/30s 指数退避且
 * **永不重新取基准**，于是该文档本次会话永远保存不了（改动只留在内存）。
 */
export const ERR_CODE_MISSING_WRITE_BASE = 4006

/**
 * 判断错误是否属于"本地乐观锁基准已失效/缺失"。
 *
 * 两类错误的共同处置都是"刷新基准后再试"，放到一处判定可保证 doc / slide /
 * sheet 三端口径一致（此前三端各写一份 3005 判定，漏掉 4006 就是这么来的）。
 */
export function isStaleBaseError(err: unknown): boolean {
  if (!(err instanceof ApiError)) return false
  return err.code === ERR_CODE_FILE_CONFLICT || err.code === ERR_CODE_MISSING_WRITE_BASE
}

/**
 * 重新拉取文件元信息以刷新乐观锁基准。
 *
 * `updatedAt` 为空时判定为失败：此时重试必然再撞 4006，若按"刷新成功"处理会
 * 变成 800ms 一轮的空转重试循环。
 *
 * @param apply 把新基准写回调用方状态（编辑器里的 baseUpdatedAt）
 * @returns 是否拿到了可用的新基准
 */
export async function refreshWriteBase(
  path: string,
  apply: (updatedAt: string | undefined) => void,
): Promise<boolean> {
  try {
    const props = await filesApi.properties(path)
    if (!props.updatedAt) return false
    apply(props.updatedAt)
    return true
  } catch {
    return false
  }
}

// ============================================================
// 资产 objectURL 缓存（doc / slide 共用口径）
// ============================================================

export interface AssetURLResolver {
  /** 把 'assets/<名>' 解析为 objectURL（带缓存）；外部 URL / data URI 原样返回；空串返回 null */
  resolve(src: string): string | null
  /** 使某资产缓存失效（协作资产变更、或某图片被替换时调用），回收其 objectURL */
  release(name: string): void
  /** 卸载时回收所有已生成的 objectURL */
  dispose(): void
}

/**
 * 资产解析器工厂：调用方只提供「资产名 → Blob」的获取方式（两种运行模式差异的
 * 唯一收敛点），其余缓存 / objectURL 生命周期由本工厂统一托管。
 *
 * @param getBlob 按资产名取二进制；返回 null 表示资产缺失（解析为 null）
 */
export function createAssetURLResolver(getBlob: (name: string) => Blob | null): AssetURLResolver {
  const cache = new Map<string, string>()

  const resolve = (src: string): string | null => {
    if (!src) return null
    if (!src.startsWith('assets/')) return src // 外部 URL / data URI 原样
    const name = src.slice('assets/'.length)
    const cached = cache.get(name)
    if (cached) return cached
    const blob = getBlob(name)
    if (!blob) return null
    const url = URL.createObjectURL(blob)
    cache.set(name, url)
    return url
  }

  const release = (name: string): void => {
    const url = cache.get(name)
    if (url) {
      URL.revokeObjectURL(url)
      cache.delete(name)
    }
  }

  const dispose = (): void => {
    for (const url of cache.values()) URL.revokeObjectURL(url)
    cache.clear()
  }

  return { resolve, release, dispose }
}

// ============================================================
// 单机保存编排（doc / slide 共用口径）
// ============================================================

export interface SaveOfficeOptions {
  /** 文件路径 */
  path: string
  /** 容器 manifest（重建时回写） */
  manifest: OfficeManifest
  /** 文档正文（重建容器时序列化） */
  content: Record<string, unknown>
  /** 收集文档实际引用的资产（删除即清理），由调用方按自身模型遍历 */
  collectUsedAssets: (used: Map<string, Blob>) => void
  /** 乐观锁基准（加载内容时拿到的 updatedAt） */
  baseUpdatedAt?: string
  /** 保存成功（含冲突已自动刷新基准）后调用，由编辑器更新本地状态 / UI */
  onSuccess: (updatedAt: string | undefined) => void
  /**
   * 提示锚点：传编辑器内的任意元素，保存反馈会打在**所属窗口标题栏中央**；
   * 不传（或不在窗口内）退化为全局 toast
   */
  hintAnchor?: HTMLElement
}

/**
 * 重建容器并 PUT /files/binary（乐观锁），统一处理冲突 / 缺基准 / 失败：
 * - 冲突（3005）：刷新乐观锁基准（与编辑器成功同口径），提示「稍后重试」或「冲突」
 *   （刷新基准失败才提示后者），返回 false；编辑器据此保留脏状态、下次保存不再冲突。
 *   不自动重试：冲突意味着另一端刚写入过内容，直接覆盖会吞掉对方的改动。
 * - 缺基准（4006）：刷新基准后**立即重试一次**再返回。单机保存由用户显式触发
 *   （Ctrl+S / 保存按钮），若沿用 3005 的"提示后等用户再按一次"，用户会以为
 *   内容已落盘（实际没有）；刷新不成功才退回提示 + 保留脏状态。
 * - 其它错误：提示「保存失败」，返回 false。
 * 调用方负责 `saving / modified / saveBtn` 等外层状态机，本函数只管核心写回与错误提示。
 */
export async function saveOfficeContent(opts: SaveOfficeOptions): Promise<boolean> {
  // 基准在"缺基准重试"时会被刷新，故用可变量而非每次回读 opts.baseUpdatedAt
  let base = opts.baseUpdatedAt
  const put = async (): Promise<boolean> => {
    const used = new Map<string, Blob>()
    opts.collectUsedAssets(used)
    const blob = await buildOfficeContainer(opts.manifest, opts.content, used)
    const result = await filesApi.putBinary(opts.path, blob, base)
    opts.onSuccess(result.updatedAt || base)
    return true
  }

  try {
    return await put()
  } catch (err) {
    if (err instanceof ApiError && err.code === ERR_CODE_MISSING_WRITE_BASE) {
      const applyBase = (updatedAt: string | undefined): void => {
        base = updatedAt
        opts.onSuccess(updatedAt)
      }
      if (await refreshWriteBase(opts.path, applyBase)) {
        try {
          return await put()
        } catch {
          /* 重试仍失败 → 落到下面的统一提示 */
        }
      }
    } else if (err instanceof ApiError && err.code === ERR_CODE_FILE_CONFLICT) {
      // 冲突后必须刷新乐观锁基准：否则 baseUpdatedAt 永远是旧值，
      // 之后每次保存都会再次冲突，用户永久卡死无法保存（与 doc / sheet 编辑器同口径）
      const refreshed = await refreshWriteBase(opts.path, opts.onSuccess)
      showTitlebarHint(
        opts.hintAnchor,
        t(refreshed ? 'editor.saveConflictRetry' : 'editor.saveConflict'),
        'error',
      )
      return false
    }
    showTitlebarHint(opts.hintAnchor, t('editor.saveFailed'), 'error')
    return false
  }
}
