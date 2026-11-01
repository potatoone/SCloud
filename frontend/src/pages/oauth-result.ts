/**
 * OAuth 结果页 — /oauth/success | /oauth/error
 */
import '@/components/md'
import { createIcon } from '@/components/md'
import { router } from '@/core/router'
import { t } from '@/stores/i18n-store'
import { ROUTES } from '@/lib/constants'

export function createOauthResultPage(type: 'success' | 'error'): HTMLElement {
  const page = document.createElement('div')
  page.className = 'login-page'
  page.style.cssText = 'position:relative;overflow-y:auto'

  const card = document.createElement('div')
  card.className = 'login-card'
  card.style.cssText = 'transform:none;min-height:auto;text-align:center'

  const icon = createIcon(type === 'success' ? 'check_circle' : 'error')
  icon.style.fontSize = 'var(--scloud-icon-4xl)'
  if (type === 'success') {
    icon.style.color = 'var(--md-sys-color-primary)'
  } else {
    icon.style.color = 'var(--md-sys-color-error)'
  }
  card.appendChild(icon)

  const title = document.createElement('h2')
  title.style.margin = 'var(--scloud-space-4) 0 var(--scloud-space-2)'
  title.textContent = type === 'success' ? t('oauth.loginSuccess') : t('oauth.loginFailed')
  card.appendChild(title)

  const params = new URLSearchParams(window.location.search)
  const msg = params.get('msg') || (type === 'success' ? t('oauth.redirecting') : t('oauth.authFailed'))
  const desc = document.createElement('p')
  desc.style.color = 'var(--md-sys-color-on-surface-variant)'
  desc.textContent = msg
  card.appendChild(desc)

  const btn = document.createElement('md-filled-tonal-button')
  btn.textContent = type === 'success' ? t('oauth.goHome') : t('oauth.backToLogin')
  btn.style.marginTop = 'var(--scloud-space-4)'
  btn.addEventListener('click', () => {
    if (type === 'success') {
      window.location.href = ROUTES.home
    } else {
      router.navigate(ROUTES.login)
    }
  })
  card.appendChild(btn)

  page.appendChild(card)

  if (type === 'success') {
    setTimeout(() => { window.location.href = ROUTES.home }, 2000)
  }

  return page
}
