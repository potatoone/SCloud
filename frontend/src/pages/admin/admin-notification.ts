/**
 * 管理后台 — 邮件通知配置
 *
 * 结构：单个区块卡片，内含两列字段网格 + 底部操作行（保存 / 发送测试邮件）。
 */
import { adminButton, adminTextField, adminLoading, adminInputDialog } from './admin-widgets'
import { adminApi } from '@/lib/api/admin'
import { createEmptyState, toast } from '@/components/ui'
import {
  adminPage,
  createSectionCard,
  adminToolbar,
  adminField,
  adminSwitch,
  getSwitchValue,
  refreshPage,
} from './admin-common'
import { t } from '@/stores/i18n-store'
import { errMessage } from '@/lib/utils'

export async function renderNotification(container: HTMLElement): Promise<void> {
  container.appendChild(adminLoading())
  try {
    const config = await adminApi.getNotificationConfig()
    container.innerHTML = ''

    const page = adminPage()
    const card = createSectionCard(t('admin.notify.title'), 'mail', t('admin.notify.subtitle'))

    const form = document.createElement('div')
    form.className = 'admin-grid admin-grid--fixed'

    // 启用开关
    const enabledSwitch = adminSwitch({ label: t('admin.notify.enable'), checked: config.emailEnabled })

    // SMTP 主机 / 端口
    const hostField = adminTextField({
      label: t('admin.notify.smtpHost'),
      value: config.smtpHost,
      placeholder: t('admin.notify.smtpHostPlaceholder'),
    })
    const portField = adminTextField({
      label: t('admin.notify.smtpPort'),
      value: String(config.smtpPort || 587),
      type: 'number',
    })

    // 发件人邮箱 / 用户名
    const fromField = adminTextField({
      label: t('admin.notify.fromEmail'),
      value: config.smtpFrom,
      type: 'email',
      placeholder: 'noreply@example.com',
    })
    const userField = adminTextField({
      label: t('admin.notify.fromUser'),
      value: config.smtpUser,
      placeholder: t('admin.notify.fromUserPlaceholder'),
    })

    // 密码状态（只读提示）
    const pwdInfo = document.createElement('div')
    pwdInfo.className = 'admin-text-meta'
    pwdInfo.textContent = t('admin.notify.smtpPassword', { status: config.hasSmtpPassword ? t('admin.notify.configured') : t('admin.notify.notConfigured') })

    // TLS / SSL
    const tlsSwitch = adminSwitch({ label: 'STARTTLS', checked: config.smtpTLS })
    const sslSwitch = adminSwitch({ label: t('admin.notify.sslLabel'), checked: config.smtpSSL })

    // 签名名称
    const senderField = adminTextField({
      label: t('admin.notify.senderName'),
      value: config.senderName,
      placeholder: t('admin.notify.senderPlaceholder'),
    })

    const enabledField = enabledSwitch.el
    enabledField.classList.add('admin-grid__full')
    form.appendChild(enabledField)

    form.appendChild(adminField({ control: hostField }))
    form.appendChild(adminField({ control: portField }))
    form.appendChild(adminField({ control: fromField }))
    form.appendChild(adminField({ control: userField }))

    const pwdField = adminField({ control: pwdInfo })
    pwdField.classList.add('admin-grid__full')
    form.appendChild(pwdField)

    form.appendChild(tlsSwitch.el)
    form.appendChild(sslSwitch.el)

    const senderFieldWrap = adminField({ control: senderField })
    senderFieldWrap.classList.add('admin-grid__full')
    form.appendChild(senderFieldWrap)

    card.appendChild(form)

    // 操作按钮
    const actions = adminToolbar()

    const saveBtn = adminButton('filled', t('admin.notify.saveConfig'), 'save')
    saveBtn.addEventListener('click', async () => {
      try {
        await adminApi.updateNotificationConfig({
          emailEnabled: getSwitchValue(enabledSwitch.input),
          smtpHost: hostField.value || '',
          smtpPort: parseInt(portField.value || '587', 10),
          smtpFrom: fromField.value || '',
          smtpUser: userField.value || '',
          smtpTLS: tlsSwitch.input.checked === true,
          smtpSSL: sslSwitch.input.checked === true,
          senderName: senderField.value || '',
        })
        toast({ message: t('admin.notify.configSaved') })
        refreshPage()
      } catch (e) {
        toast({ message: errMessage(e, t('admin.notify.saveFailed')), type: 'error' })
      }
    })
    actions.appendChild(saveBtn)

    // 测试邮件
    const testBtn = adminButton('tonal', t('admin.notify.sendTest'), 'send')
    testBtn.addEventListener('click', async () => {
      const to = await adminInputDialog({
        title: t('admin.notify.testTitle'),
        label: t('admin.notify.toLabel'),
        type: 'email',
        placeholder: t('admin.notify.toPlaceholder'),
        confirmText: t('admin.notify.send'),
      })
      if (!to) return
      try {
        const result = await adminApi.sendTestEmail(to)
        toast({ message: result.message, type: result.ok ? 'success' : 'error' })
      } catch (e) {
        toast({ message: errMessage(e, t('admin.notify.sendFailed')), type: 'error' })
      }
    })
    actions.appendChild(testBtn)

    card.appendChild(actions)
    page.appendChild(card)
    container.appendChild(page)
  } catch {
    container.innerHTML = ''
    container.appendChild(createEmptyState(t('admin.loadFailed'), 'error_outline'))
  }
}
