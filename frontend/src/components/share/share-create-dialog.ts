/**
 * 分享创建对话框 — 密码 / 有效期 / 下载次数上限。
 *
 * 背景：后端 POST /shares 一直支持 password/expireAt/maxDownloads，但前端此前
 * 只传 path（没有任何设置入口），"分享选项"实际缺失。此处补齐，三个选项都可
 * 留空（= 免密 / 永久 / 不限）；创建成功后自动复制链接。
 */
import '@/components/md'
import { createButton } from '@/components/md'
import { shareApi } from '@/lib/api/share'
import { toast } from '@/components/ui'
import { copyText } from '@/lib/clipboard'
import { t } from '@/stores/i18n-store'
import type { ShareCreateReq } from '@/types/share'

/** 有效期快捷选项（days = 0 表示永久） */
const EXPIRE_CHOICES: Array<{ days: number; labelKey: string }> = [
  { days: 0, labelKey: 'share.neverExpire' },
  { days: 1, labelKey: 'share.expire1d' },
  { days: 7, labelKey: 'share.expire7d' },
  { days: 30, labelKey: 'share.expire30d' },
]

export interface ShareCreateDialogOptions {
  /** 要分享的文件/目录路径 */
  path: string
  /** 创建成功后的回调（默认行为：已复制链接 + toast） */
  onCreated?: (url: string) => void
}

/** 打开分享创建对话框 */
export function showShareCreateDialog(opts: ShareCreateDialogOptions): void {
  const dialog = document.createElement('md-dialog')
  dialog.classList.add('scloud-dialog--share')

  const headline = document.createElement('div')
  headline.slot = 'headline'
  headline.textContent = t('share.create')
  dialog.appendChild(headline)

  const content = document.createElement('div')
  content.slot = 'content'
  dialog.appendChild(content)

  // 目标路径（只读展示）
  const target = document.createElement('div')
  target.style.cssText =
    'font-size:var(--scloud-text-sm,12px);color:var(--md-sys-color-on-surface-variant);word-break:break-all;margin-bottom:var(--scloud-space-3,12px)'
  target.textContent = opts.path
  content.appendChild(target)

  // 分享备注（必填）
  // 放在第一位:它是唯一必填项,也是事后辨认"这条链接给谁"的唯一线索 ——
  // 分享链接独立于 ACL 权限体系,改权限不会让它失效,备注因此承担了全部辨识责任。
  const remarkField = document.createElement('md-outlined-text-field')
  remarkField.setAttribute('label', t('share.remark'))
  remarkField.setAttribute('placeholder', t('share.remarkPlaceholder'))
  remarkField.setAttribute('maxlength', '100')
  remarkField.setAttribute('required', '')
  remarkField.style.cssText = 'width:100%;display:block'
  content.appendChild(remarkField)

  // 内联错误提示:用 toast 会随对话框一起被遮挡,用户只看到"分享失败"
  // 却不知道哪个字段出了问题。
  const remarkError = document.createElement('div')
  remarkError.style.cssText =
    'display:none;margin-top:4px;font-size:var(--scloud-text-xs,11px);color:var(--md-sys-color-error)'
  content.appendChild(remarkError)

  const showRemarkError = (message: string): void => {
    remarkError.textContent = message
    remarkError.style.display = 'block'
  }
  const clearRemarkError = (): void => {
    remarkError.style.display = 'none'
  }
  remarkField.addEventListener('input', clearRemarkError)

  // 访问密码（留空 = 免密）
  const passwordField = document.createElement('md-outlined-text-field')
  passwordField.setAttribute('label', t('share.password'))
  passwordField.setAttribute('placeholder', t('share.passwordPlaceholder'))
  passwordField.setAttribute('type', 'password')
  passwordField.style.cssText = 'width:100%;display:block'
  content.appendChild(passwordField)

  // 有效期
  const expireLabel = document.createElement('div')
  expireLabel.style.cssText = 'margin:var(--scloud-space-3,12px) 0 4px;font-size:var(--scloud-text-sm,12px)'
  expireLabel.textContent = t('share.expireAt')
  content.appendChild(expireLabel)

  const expireSelect = document.createElement('select')
  expireSelect.style.cssText =
    'width:100%;padding:10px;border-radius:8px;border:1px solid var(--md-sys-color-outline);background:var(--md-sys-color-surface);color:var(--md-sys-color-on-surface)'
  for (const choice of EXPIRE_CHOICES) {
    const option = document.createElement('option')
    option.value = String(choice.days)
    option.textContent = t(choice.labelKey)
    expireSelect.appendChild(option)
  }
  content.appendChild(expireSelect)

  // 下载次数上限（留空 = 不限）
  const maxField = document.createElement('md-outlined-text-field')
  maxField.setAttribute('label', t('share.maxDownloads'))
  maxField.setAttribute('placeholder', t('share.maxDownloadsPlaceholder'))
  maxField.setAttribute('type', 'number')
  maxField.style.cssText = 'width:100%;display:block;margin-top:var(--scloud-space-3,12px)'
  content.appendChild(maxField)

  // 动作按钮
  const actions = document.createElement('div')
  actions.slot = 'actions'

  const cancelBtn = createButton('text', t('common.cancel'))
  cancelBtn.addEventListener('click', () => dialog.close('cancel'))
  actions.appendChild(cancelBtn)

  const createBtn = createButton('filled', t('share.create'))
  createBtn.addEventListener('click', async () => {
    // 备注是必填项:为空时不发请求,直接在字段下方给出可操作的提示。
    const remark = String(remarkField.value || '').trim()
    if (!remark) {
      showRemarkError(t('share.remarkRequired'))
      ;(remarkField as HTMLElement).focus()
      return
    }
    // maxlength 按 UTF-16 码元计数,这里按字符数再兜一次(与后端 rune 计数对齐)。
    if (Array.from(remark).length > 100) {
      showRemarkError(t('share.remarkTooLong'))
      return
    }
    clearRemarkError()

    const req: ShareCreateReq = { path: opts.path, remark }

    const password = String(passwordField.value || '').trim()
    if (password) req.password = password

    const days = Number(expireSelect.value || 0)
    if (days > 0) req.expireAt = new Date(Date.now() + days * 86_400_000).toISOString()

    const maxRaw = String(maxField.value || '').trim()
    const max = Number(maxRaw)
    if (maxRaw && Number.isFinite(max) && max > 0) req.maxDownloads = Math.floor(max)

    try {
      createBtn.setAttribute('disabled', '')
      const result = await shareApi.create(req)
      dialog.close('created')
      // 粘贴给访客的应是前端分享页 /share/<token>，而不是接口基址
      // PublicURL + /api/v1/s/<token>（后者只有脚本/客户端会直接调用）。
      const pageUrl = result.token
        ? `${window.location.origin}/share/${result.token}`
        : result.url
      if (pageUrl) void copyText(pageUrl)
      toast({ message: t('share.linkCopied') })
      opts.onCreated?.(pageUrl)
    } catch {
      toast({ message: t('file.shareFailed'), type: 'error' })
    } finally {
      createBtn.removeAttribute('disabled')
    }
  })
  actions.appendChild(createBtn)
  dialog.appendChild(actions)

  document.body.appendChild(dialog)
  dialog.addEventListener('closed', () => dialog.remove())
  dialog.show()
}
