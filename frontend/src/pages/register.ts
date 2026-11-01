/**
 * 注册页 — /register
 * template1 风格：蓝色渐变背景 + 泡泡 + 右侧白色卡片 + 浮动标签
 */
import { authApi } from '@/core/auth-api'
import { router } from '@/core/router'
import { ROUTES, APP_NAME } from '@/lib/constants'
import { toast } from '@/components/ui'
import { t } from '@/stores/i18n-store'

export function createRegisterPage(): HTMLElement {
  // ---- 页面容器 ----
  const page = document.createElement('div')
  page.className = 'login-page'

  // ---- 注册卡片 ----
  const card = document.createElement('section')
  card.className = 'login-card is-register'

  // ---- 标题 ----
  const title = document.createElement('h1')
  title.className = 'login-title'
  title.textContent = t('register.title', { name: APP_NAME })
  card.appendChild(title)

  // ---- 表单区域 ----
  const formWrap = document.createElement('div')
  formWrap.className = 'login-form'

  const form = document.createElement('form')
  form.className = 'step-1'

  // 辅助函数：创建浮动标签输入框
  function makeField(id: string, label: string, type: string, autocomplete: string) {
    const group = document.createElement('div')
    group.className = 'form-group'
    const input = document.createElement('input')
    input.type = type
    input.id = id
    input.name = id
    input.placeholder = label
    input.setAttribute('autocomplete', autocomplete)
    const labelEl = document.createElement('label')
    labelEl.htmlFor = id
    labelEl.textContent = label
    group.appendChild(input)
    group.appendChild(labelEl)
    return group
  }

  const usernameGroup = makeField('reg-username', t('auth.username'), 'text', 'username')
  form.appendChild(usernameGroup)

  const nicknameGroup = makeField('reg-nickname', t('register.nicknameOptional'), 'text', 'nickname')
  form.appendChild(nicknameGroup)

  const emailGroup = makeField('reg-email', t('register.emailOptional'), 'email', 'email')
  form.appendChild(emailGroup)

  const passwordGroup = makeField('reg-password', t('auth.password'), 'password', 'new-password')
  form.appendChild(passwordGroup)

  const confirmGroup = makeField('reg-confirm', t('auth.confirmPassword'), 'password', 'new-password')
  form.appendChild(confirmGroup)

  formWrap.appendChild(form)
  card.appendChild(formWrap)

  // ---- 提交按钮（圆形箭头） ----
  const submitBtn = document.createElement('button')
  submitBtn.type = 'button'
  submitBtn.className = 'login-submit-btn'
  submitBtn.style.top = `${form.offsetHeight + 100}px`
  submitBtn.setAttribute('aria-label', t('auth.register'))
  const btnIcon = document.createElement('i')
  btnIcon.setAttribute('aria-hidden', 'true')
  const btnLoader = document.createElement('span')
  btnLoader.className = 'loader'
  btnLoader.setAttribute('aria-hidden', 'true')
  submitBtn.appendChild(btnIcon)
  submitBtn.appendChild(btnLoader)
  card.appendChild(submitBtn)

  // ---- 波纹效果 ----
  const ripple = document.createElement('span')
  ripple.className = 'login-ripple'
  ripple.style.top = submitBtn.style.top
  ripple.setAttribute('aria-hidden', 'true')
  card.appendChild(ripple)

  // ---- 提示信息 ----
  const tip = document.createElement('div')
  tip.className = 'login-tip'
  tip.setAttribute('role', 'alert')
  card.appendChild(tip)

  // ---- 返回登录链接 ----
  const loginLink = document.createElement('a')
  loginLink.className = 'login-register'
  loginLink.href = ROUTES.login
  loginLink.textContent = t('auth.hasAccountLogin')
  card.appendChild(loginLink)

  page.appendChild(card)

  // ---- 泡泡背景 ----
  createBubbles(page)

  // ---- 获取元素引用 ----
  const usernameInput = usernameGroup.querySelector('input')!
  const nicknameInput = nicknameGroup.querySelector('input')!
  const emailInput = emailGroup.querySelector('input')!
  const passwordInput = passwordGroup.querySelector('input')!
  const confirmInput = confirmGroup.querySelector('input')!

  // ---- 提示工具 ----
  function showTip(message: string) {
    tip.textContent = message
  }
  function clearTip() {
    tip.textContent = ''
  }

  // ---- 按钮加载状态 ----
  function setButtonLoading(loading: boolean) {
    if (loading) {
      submitBtn.classList.add('active')
      submitBtn.setAttribute('disabled', '')
    } else {
      submitBtn.classList.remove('active')
      submitBtn.removeAttribute('disabled')
    }
  }

  // ---- 动态调整按钮位置（根据表单高度） ----
  function adjustButtonPosition() {
    const formHeight = form.offsetHeight
    const top = formHeight + 100
    submitBtn.style.top = `${top}px`
    ripple.style.top = `${top}px`
  }
  // 延迟计算以确保 DOM 渲染完成
  requestAnimationFrame(adjustButtonPosition)

  // ---- 注册处理 ----
  async function handleRegister() {
    const username = usernameInput.value.trim()
    const password = passwordInput.value
    const confirm = confirmInput.value
    const nickname = nicknameInput.value.trim() || undefined
    const email = emailInput.value.trim() || undefined

    clearTip()
    if (!username || !password) {
      showTip(t('auth.enterUserPass'))
      return
    }
    if (password !== confirm) {
      showTip(t('register.passwordMismatch'))
      return
    }

    setButtonLoading(true)

    try {
      await authApi.register({ username, password, nickname, email })
      toast({ message: t('register.successMsg'), type: 'success' })
      router.navigate(ROUTES.login)
    } catch (err) {
      const msg = err instanceof Error ? err.message : t('auth.registerFailed')
      toast({ message: msg, type: 'error' })
      setButtonLoading(false)
    }
  }

  // ---- 事件绑定 ----
  submitBtn.addEventListener('click', handleRegister)

  const handleEnter = (e: KeyboardEvent) => {
    if (e.key === 'Enter') {
      e.preventDefault()
      handleRegister()
    }
  }
  usernameInput.addEventListener('keydown', handleEnter)
  nicknameInput.addEventListener('keydown', handleEnter)
  emailInput.addEventListener('keydown', handleEnter)
  passwordInput.addEventListener('keydown', handleEnter)
  confirmInput.addEventListener('keydown', handleEnter)

  // 返回登录链接 - 阻止默认导航，使用 router
  loginLink.addEventListener('click', (e) => {
    e.preventDefault()
    router.navigate(ROUTES.login)
  })

  return page
}

/** 创建背景泡泡效果 */
function createBubbles(container: HTMLElement) {
  const isMobile = window.innerWidth <= 768
  const bubbleCount = isMobile ? 15 : 20

  for (let i = 0; i < bubbleCount; i++) {
    const bubble = document.createElement('div')
    bubble.className = 'bubble'

    const maxSize = isMobile ? 80 : 120
    const minSize = isMobile ? 15 : 20
    const size = Math.random() * (maxSize - minSize) + minSize
    bubble.style.width = `${size}px`
    bubble.style.height = `${size}px`

    bubble.style.left = `${Math.random() * 100}vw`

    const delay = Math.random() * 10 - 5
    const duration = Math.random() * 10 + 5
    bubble.style.animationDelay = `${delay}s`
    bubble.style.animationDuration = `${duration}s`

    container.appendChild(bubble)
  }
}
