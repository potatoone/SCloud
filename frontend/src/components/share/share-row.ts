/**
 * 分享行 — “我的分享”(/shared-by-me) 共用的分享记录行。
 *
 * 两个页面此前各自复制了一份 createShareRow（逐行重复）。此处抽取公共实现，
 * 仅把差异化的文案与副标题片段作为配置项由调用方传入。
 */
import '@/components/md'
import { createCompactIconBtn } from '@/components/md'
import { shareApi } from '@/lib/api/share'
import { toast, confirmDialog, inputDialog } from '@/components/ui'
import { copyText } from '@/lib/clipboard'
import { createFileRow } from '@/components/file/file-row'
import type { Share } from '@/types/share'
import { t } from '@/stores/i18n-store'

export interface ShareRowConfig {
  /** 复制链接按钮文案 */
  copyLabel: string
  /** 取消分享按钮文案 */
  cancelLabel: string
  /** 取消确认对话框标题 */
  cancelTitle: string
  /** 取消确认对话框内容 */
  confirmCancel: string
  /** 取消成功提示 */
  canceled: string
  /** 副标题片段（含顺序与文案差异），由调用方决定 */
  subtitleParts: (share: Share) => string[]
  /**
   * 编辑备注按钮文案。不传则不渲染该按钮 ——
   * "共享空间"页展示的是他人或映射关系，不应提供改备注的入口。
   */
  editLabel?: string
  /** 备注保存成功后的回调（通常传页面的 reload，以便重绘副标题） */
  onRemarkUpdated?: () => void
  /** 按钮点击时是否阻止冒泡（宿主行本身可点击时使用） */
  stopPropagation?: boolean
}

/** 创建统一分享行 */
export function createShareRow(share: Share, config: ShareRowConfig): HTMLElement {
  const stop = config.stopPropagation ?? false

  // 编辑备注：备注是必填项且承担"辨识链接用途"的全部责任，写错时若只能删掉重建，
  // 会顺带让已发出的链接失效（token 变了）—— 对正在使用该链接的人是不可见的破坏。
  const remarkBtn = config.editLabel
    ? createCompactIconBtn('edit_note', config.editLabel, 28, 14)
    : null
  remarkBtn?.addEventListener('click', async (e) => {
    if (stop) e.stopPropagation()
    const next = await inputDialog({
      title: config.editLabel,
      label: t('shared.remarkLabelShort'),
      value: share.remark,
      placeholder: t('share.remarkPlaceholder'),
    })
    if (next === null) return // 用户取消

    const remark = next.trim()
    if (!remark) {
      toast({ message: t('share.remarkRequired'), type: 'error' })
      return
    }
    if (Array.from(remark).length > 100) {
      toast({ message: t('share.remarkTooLong'), type: 'error' })
      return
    }
    if (remark === share.remark) return // 无改动，不发请求

    try {
      await shareApi.update(share.id, { remark })
      share.remark = remark
      toast({ message: t('shared.remarkUpdated') })
      config.onRemarkUpdated?.()
    } catch {
      toast({ message: t('shared.remarkUpdateFailed'), type: 'error' })
    }
  })

  const copyBtn = createCompactIconBtn('content_copy', config.copyLabel, 28, 14)
  copyBtn.addEventListener('click', (e) => {
    if (stop) e.stopPropagation()
    const url = `${window.location.origin}/share/${share.token}`
    void copyText(url).then(() => toast({ message: t('shared.linkCopied') }))
  })

  const cancelBtn = createCompactIconBtn('cancel', config.cancelLabel, 28, 14)
  cancelBtn.style.color = 'var(--md-sys-color-error)'
  cancelBtn.addEventListener('click', async (e) => {
    if (stop) e.stopPropagation()
    const ok = await confirmDialog({ title: config.cancelTitle, content: config.confirmCancel })
    if (!ok) return
    try {
      await shareApi.delete(share.id)
      toast({ message: config.canceled })
      cancelBtn.closest('.file-row')?.remove()
    } catch {
      toast({ message: t('trash.operationFailed'), type: 'error' })
    }
  })

  // 标题旁的密码锁
  let leading: HTMLElement | undefined
  if (share.hasPassword) {
    leading = document.createElement('i')
    leading.className = 'scloud-icon ri-lock-line'
    leading.title = t('share.passwordProtected')
  }

  const actions: HTMLElement[] = []
  if (remarkBtn) actions.push(remarkBtn)
  actions.push(copyBtn, cancelBtn)

  return createFileRow({
    node: { name: share.nodeName, isDir: share.isDir },
    title: share.nodeName,
    subtitle: config.subtitleParts(share).join(' · '),
    leading,
    actions,
  })
}
