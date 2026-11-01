/**
 * 转换弹窗 — 原生 office 文件 → 自研格式。
 *
 * 支持：.docx → .swd（文档）；.xlsx → .sxl（表格，SheetJS 懒加载）；
 * .pptx → .spt（演示，M4）。
 * 流程：能力扫描（丢失清单）→ 用户确认（保留原始文件 / 转换后打开）
 *      → 导入 + 构建容器 → 上传新文件（走分片上传引擎）
 *      →（可选）删除原文件（进回收站）→（可选）打开编辑器。
 * 决策依据：docs/features/office-suite.md（产物为新文件，重名自动加序号）。
 */
import type { FileNode } from '@/types/file'
import { createIcon } from '@/components/md'
import { filesApi } from '@/lib/api/files'
import { upload, uploadStore } from '@/stores/upload-store'
import { importDocx, scanDocx } from '@/lib/office/docx-import'
import { buildOfficeContainer, makeManifest } from '@/lib/office/container'
import { getMimeByName } from '@/lib/mime'
import { router } from '@/core/router'
import { ROUTES } from '@/lib/constants'
import { encodePath } from '@/lib/path'
import { t } from '@/stores/i18n-store'
import { toast } from '@/components/ui'

/** 目录路径拼接（dir 为根目录时安全） */
function joinPath(dir: string, name: string): string {
  return dir.endsWith('/') ? `${dir}${name}` : `${dir}/${name}`
}

/** 等待上传任务完成（done → resolve；failed / 任务被移除 → reject） */
function waitUploadDone(taskId: string): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false
    const check = (): void => {
      if (settled) return
      const task = upload.tasks.find((t) => t.id === taskId)
      if (!task) {
        settled = true
        un()
        reject(new Error('upload task removed'))
        return
      }
      if (task.status === 'done') {
        settled = true
        un()
        resolve()
      } else if (task.status === 'failed') {
        settled = true
        un()
        reject(new Error(task.error || 'upload failed'))
      }
    }
    const un = uploadStore.subscribe(check)
    check()
  })
}

/** 下载文件字节（/files/download 原样流；/preview 对 office 类返回 JSON 不可用） */
async function fetchBytes(path: string): Promise<ArrayBuffer> {
  const { blob } = await filesApi.download(path)
  return blob.arrayBuffer()
}

/**
 * 打开转换弹窗。按扩展名分派：.docx → .swd；.xlsx → .sxl。
 */
export function openConvertDialog(node: FileNode): void {
  const isDocx = /\.docx$/i.test(node.name)
  const isXlsx = /\.xlsx$/i.test(node.name)
  const isPptx = /\.pptx$/i.test(node.name)
  if (!isDocx && !isXlsx && !isPptx) {
    toast({ message: t('office.convertUnsupported'), type: 'error' })
    return
  }
  const targetKind: 'swd' | 'sxl' | 'spt' = isDocx ? 'swd' : isXlsx ? 'sxl' : 'spt'

  const dialog = document.createElement('md-dialog')
  dialog.style.maxWidth = 'var(--scloud-dialog-max-width)'

  const headline = document.createElement('div')
  headline.slot = 'headline'
  headline.textContent = t('office.convertTitle')
  dialog.appendChild(headline)

  const content = document.createElement('div')
  content.slot = 'content'
  content.style.cssText =
    'padding:var(--scloud-space-4);display:flex;flex-direction:column;gap:var(--scloud-space-3);min-width:320px'
  dialog.appendChild(content)

  const targetRow = document.createElement('div')
  targetRow.style.cssText = 'display:flex;align-items:center;gap:var(--scloud-space-2)'
  targetRow.appendChild(createIcon(isDocx ? 'description' : isXlsx ? 'table_view' : 'slideshow'))
  const targetText = document.createElement('span')
  targetText.style.fontSize = 'var(--scloud-text-sm)'
  targetText.textContent = t('office.targetFormat', {
    name: node.name.replace(/\.[^.]+$/, ''),
    kind: t(`office.kind.${targetKind}`),
    ext: targetKind,
  })
  targetRow.appendChild(targetText)
  content.appendChild(targetRow)

  const lostBox = document.createElement('div')
  lostBox.style.cssText =
    'font-size:var(--scloud-text-sm);color:var(--md-sys-color-on-surface-variant)'
  lostBox.textContent = t('office.scanning')
  content.appendChild(lostBox)

  const lostList = document.createElement('ul')
  lostList.style.cssText = 'margin:4px 0 0;padding-left:18px'

  void (async () => {
    try {
      const bytes = await fetchBytes(node.path)
      const lost = isDocx
        ? await scanDocx(bytes)
        : isXlsx
          ? await (await import('@/lib/office/xlsx-import')).scanXlsx(bytes)
          : await (await import('@/lib/office/pptx-import')).scanPptx(bytes)
      lostBox.textContent = t('office.lostHint')
      if (lost.length > 0) {
        lostList.innerHTML = ''
        for (const item of lost) {
          const li = document.createElement('li')
          li.textContent = `${t(item.key)} × ${item.count}`
          lostList.appendChild(li)
        }
        lostBox.appendChild(lostList)
      } else {
        const ok = document.createElement('div')
        ok.textContent = t('office.noLoss')
        lostBox.appendChild(ok)
      }
    } catch {
      lostBox.textContent = t('office.scanFailed')
      lostBox.style.color = 'var(--md-sys-color-error)'
    }
  })()

  // ---- 选项：保留原始文件（默认勾选）/ 转换后打开 ----
  const keepRow = document.createElement('div')
  keepRow.style.cssText = 'display:flex;align-items:center;gap:var(--scloud-space-2)'
  const keepSwitch = document.createElement('md-switch') as HTMLElement & { selected: boolean }
  keepSwitch.selected = true
  keepRow.appendChild(keepSwitch)
  const keepLabel = document.createElement('span')
  keepLabel.style.fontSize = 'var(--scloud-text-sm)'
  keepLabel.textContent = t('office.keepOriginal')
  keepRow.appendChild(keepLabel)
  content.appendChild(keepRow)

  const openRow = document.createElement('div')
  openRow.style.cssText = 'display:flex;align-items:center;gap:var(--scloud-space-2)'
  const openCheck = document.createElement('md-checkbox') as HTMLElement & { checked: boolean }
  openCheck.checked = true
  openRow.appendChild(openCheck)
  const openLabel = document.createElement('span')
  openLabel.style.fontSize = 'var(--scloud-text-sm)'
  openLabel.textContent = t('office.openAfter')
  openRow.appendChild(openLabel)
  content.appendChild(openRow)

  const actions = document.createElement('div')
  actions.slot = 'actions'
  const cancelBtn = document.createElement('md-text-button')
  cancelBtn.textContent = t('common.cancel')
  cancelBtn.addEventListener('click', () => dialog.close('cancel'))
  const convertBtn = document.createElement('md-filled-button')
  convertBtn.textContent = t('office.convertGo')
  actions.appendChild(cancelBtn)
  actions.appendChild(convertBtn)
  dialog.appendChild(actions)

  // ---- 确认转换 ----
  convertBtn.addEventListener('click', () => {
    const keepOriginal = keepSwitch.selected
    const openAfter = openCheck.checked
    convertBtn.setAttribute('disabled', '')
    cancelBtn.setAttribute('disabled', '')
    lostBox.textContent = t('office.converting')

    void (async () => {
      try {
        // 1. 下载原文件 + 导入为自研模型（swd/spt 含图片资产；sxl 为 SheetJSON）
        const bytes = await fetchBytes(node.path)
        let content: Record<string, unknown>
        let assets = new Map<string, Blob>()
        if (isDocx) {
          const r = await importDocx(bytes)
          content = r.content as unknown as Record<string, unknown>
          assets = r.assets
        } else if (isXlsx) {
          const r = await (await import('@/lib/office/xlsx-import')).importXlsx(bytes)
          content = r.doc as unknown as Record<string, unknown>
        } else {
          const r = await (await import('@/lib/office/pptx-import')).importPptx(bytes)
          content = r.doc as unknown as Record<string, unknown>
          assets = r.assets
        }

        // 2. 目标文件名（重名自动加序号）
        const dir = node.path.slice(0, node.path.lastIndexOf('/')) || '/'
        const base = node.name.replace(/\.[^.]+$/, '')
        const candidate = (n: number): { name: string; path: string } => {
          const name = n === 1 ? `${base}.${targetKind}` : `${base} (${n}).${targetKind}`
          return { name, path: joinPath(dir, name) }
        }
        let target = candidate(1)
        for (let n = 2; ; n++) {
          try {
            await filesApi.properties(target.path)
            target = candidate(n) // 已存在 → 尝试下一个序号
          } catch {
            break // 不存在 → 使用当前候选
          }
        }

        // 3. 构建容器并上传（走分片上传引擎，秒传/断点能力复用）
        const manifest = makeManifest(targetKind, base, node.path)
        const blob = await buildOfficeContainer(manifest, content, assets)
        const mime = getMimeByName(target.name)
        const file = new File([blob], target.name, { type: mime, lastModified: Date.now() })
        const [taskId] = upload.addTasks([
          { path: dir, name: target.name, size: file.size, mime, mtime: Math.floor(Date.now() / 1000), file },
        ])
        await waitUploadDone(taskId)

        // 4. 可选：删除原始文件（进回收站，可恢复）
        if (!keepOriginal) await filesApi.delete([node.path])

        toast({ message: t('office.converted', { name: target.name }) })
        document.dispatchEvent(new CustomEvent('scloud:files-changed', { detail: { path: dir } }))
        if (openAfter) router.navigate(`${ROUTES.editor}${encodePath(target.path)}`)
      } catch (err) {
        const msg = err instanceof Error ? err.message : t('common.failed')
        toast({ message: `${t('office.convertFailed')}：${msg}`, type: 'error' })
        lostBox.textContent = t('office.convertFailed')
      } finally {
        convertBtn.removeAttribute('disabled')
        cancelBtn.removeAttribute('disabled')
      }
    })()
  })

  document.body.appendChild(dialog)
  dialog.show()
  dialog.addEventListener('closed', () => dialog.remove())
}
