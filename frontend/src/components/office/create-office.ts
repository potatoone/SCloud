/**
 * 新建空白自研文档（swd / sxl / spt）。
 *
 * 流程：空白内容 → 唯一文件名（重名自动加序号）→ 构建容器 →
 * 上传（走分片上传引擎）→ 返回新文件路径（调用方决定是否打开编辑器）。
 * 文件列表工具栏 / 空白右键 / 桌面右键共用。
 */
import { upload } from '@/stores/upload-store'
import { getMimeByName } from '@/lib/mime'
import { buildOfficeContainer, makeManifest } from '@/lib/office/container'
import { emptySxlDoc } from '@/lib/office/sheet-model'
import { emptySptDoc } from '@/lib/office/slide-model'
import type { OfficeKind } from '@/lib/office/types'
import { t } from '@/stores/i18n-store'
import { toast } from '@/components/ui'
import { availableFileName, joinPath } from '@/lib/file-names'
import { waitUploadDone } from '@/lib/upload/wait'

/** 空白文档内容 */
function emptyContent(kind: OfficeKind): Record<string, unknown> {
  if (kind === 'swd') {
    // 单个空段落（满足 doc content 'block+' 约束）
    return { type: 'doc', content: [{ type: 'paragraph', attrs: {}, content: [] }] }
  }
  if (kind === 'sxl') return emptySxlDoc() as unknown as Record<string, unknown>
  return emptySptDoc() as unknown as Record<string, unknown>
}

/** 空白文档默认名（不含扩展名） */
function defaultBaseName(): string {
  return t('office.newDocDefault')
}

/**
 * 在目录下新建空白自研文档。
 * @returns 新文件绝对路径；失败时 toast 并返回 null
 */
export async function createOfficeDocument(kind: OfficeKind, dir: string): Promise<string | null> {
  const base = defaultBaseName()
  try {
    // 默认名 + 重名自动加序号（与文件夹 / 文本文件共用的命名规则）
    const name = await availableFileName(dir, base, kind)
    const target = { name, path: joinPath(dir, name) }
    const manifest = makeManifest(kind, base, null) // 原生创建：createdFrom=null
    const blob = await buildOfficeContainer(manifest, emptyContent(kind))
    const mime = getMimeByName(target.name)
    const file = new File([blob], target.name, { type: mime, lastModified: Date.now() })
    // 新建空白文档：静默入队，只出角标不弹上传面板，成功也不 toast
    // （调用方会刷新并让新项就地进入改名，本身就是反馈）
    const [taskId] = upload.addTasks([
      { path: dir, name: target.name, size: file.size, mime, mtime: Math.floor(Date.now() / 1000), file },
    ], { silent: true })
    await waitUploadDone(taskId)
    return target.path
  } catch (err) {
    const msg = err instanceof Error ? err.message : t('common.failed')
    toast({ message: `${t('office.createFailed')}：${msg}`, type: 'error' })
    return null
  }
}
