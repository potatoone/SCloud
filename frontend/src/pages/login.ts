/**
 * 登录页 — /login
 * template1 风格：蓝色渐变背景 + 泡泡 + 右侧白色卡片 + 圆形提交按钮 + 浮动标签
 * 支持登录 / 忘记密码 / 注册链接
 */
import { authApi } from '@/core/auth-api'
import { auth } from '@/stores/auth-store'
import { setAccessToken } from '@/lib/api/client'
import { router } from '@/core/router'
import { ROUTES, APP_NAME } from '@/lib/constants'
import { toast } from '@/components/ui'
import { t } from '@/stores/i18n-store'
import { autoLock } from '@/core/auto-lock'
import { safeRedirect } from '@/lib/safe-redirect'

export function createLoginPage(): HTMLElement {
  // ---- 页面容器 ----
  const page = document.createElement('div')
  page.className = 'login-page'

  // ---- 登录卡片 ----
  const card = document.createElement('section')
  card.className = 'login-card'

  // ---- 标题 ----
  const title = document.createElement('h1')
  title.className = 'login-title'
  title.textContent = APP_NAME
  card.appendChild(title)

  // ---- 波纹效果 ----
  const ripple = document.createElement('span')
  ripple.className = 'login-ripple'
  ripple.setAttribute('aria-hidden', 'true')
  card.appendChild(ripple)

  // ---- 表单区域 ----
  const formWrap = document.createElement('div')
  formWrap.className = 'login-form'

  // ==================== Step 1: 登录表单 ====================
  const step1 = document.createElement('form')
  step1.className = 'step-1'

  // 用户名
  const usernameGroup = createFormGroup('username', t('auth.username'), 'text', 'username')
  const usernameInput = usernameGroup.querySelector('input')!
  step1.appendChild(usernameGroup)

  // 密码
  const passwordGroup = createFormGroup('password', t('auth.password'), 'password', 'current-password')
  const passwordInput = passwordGroup.querySelector('input')!
  step1.appendChild(passwordGroup)

  formWrap.appendChild(step1)

  // ==================== Step 2: 忘记密码表单 ====================
  const step2 = document.createElement('form')
  step2.className = 'step-2'
  step2.style.display = 'none'

  // 用户名
  const forgotUsernameGroup = createFormGroup('forgot-username', t('auth.username'), 'text', 'username')
  const forgotUsernameInput = forgotUsernameGroup.querySelector('input')!
  step2.appendChild(forgotUsernameGroup)

  // 验证码 + 发送按钮
  const verifyGroup = document.createElement('div')
  verifyGroup.className = 'verify-group'
  const verifyCodeGroup = createFormGroup('verifyCode', t('auth.verifyCode'), 'text', 'one-time-code')
  const verifyCodeInput = verifyCodeGroup.querySelector('input')!
  verifyGroup.appendChild(verifyCodeGroup)
  const verifyCodeBtn = document.createElement('button')
  verifyCodeBtn.type = 'button'
  verifyCodeBtn.className = 'login-verify-btn'
  verifyCodeBtn.textContent = t('auth.sendCode')
  verifyGroup.appendChild(verifyCodeBtn)
  step2.appendChild(verifyGroup)

  // 新密码
  const newPasswordGroup = createFormGroup('newPassword', t('auth.newPassword'), 'password', 'new-password')
  const newPasswordInput = newPasswordGroup.querySelector('input')!
  step2.appendChild(newPasswordGroup)

  // 确认密码
  const confirmPasswordGroup = createFormGroup('confirmPassword', t('auth.confirmPassword'), 'password', 'new-password')
  const confirmPasswordInput = confirmPasswordGroup.querySelector('input')!
  step2.appendChild(confirmPasswordGroup)

  formWrap.appendChild(step2)
  card.appendChild(formWrap)

  // ---- 提交按钮（圆形箭头） ----
  const submitBtn = document.createElement('button')
  submitBtn.type = 'button'
  submitBtn.className = 'login-submit-btn'
  submitBtn.setAttribute('aria-label', t('auth.submit'))
  const btnIcon = document.createElement('i')
  btnIcon.setAttribute('aria-hidden', 'true')
  const btnLoader = document.createElement('span')
  btnLoader.className = 'loader'
  btnLoader.setAttribute('aria-hidden', 'true')
  submitBtn.appendChild(btnIcon)
  submitBtn.appendChild(btnLoader)
  card.appendChild(submitBtn)

  // ---- 提示信息 ----
  const tip = document.createElement('div')
  tip.className = 'login-tip'
  tip.setAttribute('role', 'alert')
  card.appendChild(tip)

  // ---- 底部链接容器（忘记密码 + 注册） ----
  const linksContainer = document.createElement('div')
  linksContainer.className = 'login-links'

  const forgotLink = document.createElement('a')
  forgotLink.className = 'login-forgot'
  forgotLink.href = '#'
  forgotLink.textContent = t('auth.forgotPasswordShort')
  linksContainer.appendChild(forgotLink)

  const divider = document.createElement('span')
  divider.className = 'login-divider'
  linksContainer.appendChild(divider)

  const registerLink = document.createElement('a')
  registerLink.className = 'login-register'
  registerLink.href = ROUTES.register
  registerLink.textContent = t('auth.registerNow')
  linksContainer.appendChild(registerLink)

  card.appendChild(linksContainer)

  // ---- 返回登录链接 ----
  const backLink = document.createElement('a')
  backLink.className = 'login-back'
  backLink.href = '#'
  backLink.textContent = t('auth.backToLogin')
  backLink.style.display = 'none'
  card.appendChild(backLink)

  page.appendChild(card)

  // ---- 泡泡背景 ----
  createBubbles(page)

  // ---- 获取重定向地址 ----
  // 开放重定向防护统一收口到 safeRedirect:由浏览器以本站 origin 为基准解析,
  // 只有结果仍在同 origin 内才允许跳转。不要改回字符串正则 —— 它挡不住
  // 会被 URL 解析器静默丢弃的控制字符(TAB/LF)。
  const params = new URLSearchParams(window.location.search)
  const redirect = safeRedirect(params.get('redirect'), ROUTES.home)

  // ==================== 工具函数 ====================

  function showTip(message: string) {
    tip.textContent = message
  }
  function clearTip() {
    tip.textContent = ''
  }

  function setButtonLoading(loading: boolean) {
    if (loading) {
      submitBtn.classList.add('active')
      submitBtn.setAttribute('disabled', '')
    } else {
      submitBtn.classList.remove('active')
      submitBtn.removeAttribute('disabled')
    }
  }

  /** 切换登录 / 忘记密码模式 */
  function switchMode(isResetMode: boolean) {
    if (isResetMode) {
      title.textContent = t('auth.resetPassword')
      step1.style.display = 'none'
      step2.style.display = 'block'
      linksContainer.style.display = 'none'
      backLink.style.display = 'block'
      submitBtn.classList.add('forgot-mode')
    } else {
      title.textContent = APP_NAME
      step1.style.display = 'block'
      step2.style.display = 'none'
      linksContainer.style.display = 'flex'
      backLink.style.display = 'none'
      submitBtn.classList.remove('forgot-mode')
      step2.reset()
    }
    clearTip()
  }

  /** 验证码倒计时 */
  function startCountdown(seconds: number) {
    verifyCodeBtn.disabled = true
    let countdown = seconds
    const timer = setInterval(() => {
      verifyCodeBtn.textContent = `${countdown}s`
      countdown--
      if (countdown < 0) {
        clearInterval(timer)
        verifyCodeBtn.disabled = false
        verifyCodeBtn.textContent = t('auth.sendCode')
      }
    }, 1000)
  }

  // ==================== 登录处理 ====================

  async function handleLogin() {
    const username = usernameInput.value.trim()
    const password = passwordInput.value

    clearTip()
    if (!username || !password) {
      showTip(t('auth.enterUserPass'))
      return
    }

    setButtonLoading(true)

    try {
      const result = await authApi.login({ username, password })
      setAccessToken(result.accessToken)
      auth.setUser(result.user)
      toast({ message: t('auth.loginSuccess'), type: 'success' })
      // 启动自动锁屏（幂等；跳转前先启动，保证登录路径也会触发）
      autoLock.start()
      // 保持转圈状态直到跳转
      window.location.href = redirect
    } catch (err) {
      const msg = err instanceof Error ? err.message : t('auth.loginFailed')
      toast({ message: msg, type: 'error' })
      setButtonLoading(false)
    }
  }

  // ==================== 忘记密码处理 ====================

  async function handleForgotPassword() {
    const username = forgotUsernameInput.value.trim()
    const code = verifyCodeInput.value.trim()
    const newPassword = newPasswordInput.value
    const confirmPassword = confirmPasswordInput.value.trim()

    clearTip()
    if (!username) {
      showTip(t('auth.enterUsername'))
      return
    }
    if (!code) {
      showTip(t('auth.enterVerifyCode'))
      return
    }
    if (!newPassword || newPassword.length < 8) {
      showTip(t('auth.passwordMinLen'))
      return
    }
    if (newPassword !== confirmPassword) {
      showTip(t('auth.passwordMismatch'))
      return
    }

    setButtonLoading(true)

    try {
      await authApi.resetPassword({ username, code, newPassword })
      toast({ message: t('auth.resetSuccess'), type: 'success' })
      setTimeout(() => switchMode(false), 2000)
    } catch (err) {
      const msg = err instanceof Error ? err.message : t('auth.resetFailed')
      toast({ message: msg, type: 'error' })
    } finally {
      setButtonLoading(false)
    }
  }

  // ==================== 发送验证码 ====================

  async function handleSendVerifyCode() {
    const username = forgotUsernameInput.value.trim()

    clearTip()
    if (!username) {
      showTip(t('auth.enterUsernameFirst'))
      return
    }

    verifyCodeBtn.disabled = true
    verifyCodeBtn.textContent = t('auth.sending')

    try {
      const result = await authApi.forgotPassword({ username })
      // 开发模式:后端返回 devCode
      if (result.devCode) {
        showTip(t('auth.devCode', { code: result.devCode }))
      } else {
        showTip(t('auth.verifyCodeSent'))
      }
      startCountdown(60)
    } catch (err) {
      const msg = err instanceof Error ? err.message : t('auth.verifyCodeFailed')
      showTip(msg)
      verifyCodeBtn.disabled = false
      verifyCodeBtn.textContent = t('auth.sendCode')
    }
  }

  // ==================== 事件绑定 ====================

  // 提交按钮:根据当前模式分发
  submitBtn.addEventListener('click', () => {
    if (step1.style.display !== 'none') {
      handleLogin()
    } else if (step2.style.display !== 'none') {
      handleForgotPassword()
    }
  })

  // 回车提交
  const handleEnter = (e: KeyboardEvent) => {
    if (e.key === 'Enter') {
      e.preventDefault()
      submitBtn.click()
    }
  }
  usernameInput.addEventListener('keydown', handleEnter)
  passwordInput.addEventListener('keydown', handleEnter)
  forgotUsernameInput.addEventListener('keydown', handleEnter)
  verifyCodeInput.addEventListener('keydown', handleEnter)
  newPasswordInput.addEventListener('keydown', handleEnter)
  confirmPasswordInput.addEventListener('keydown', handleEnter)

  // 忘记密码链接
  forgotLink.addEventListener('click', (e) => {
    e.preventDefault()
    switchMode(true)
  })

  // 返回登录
  backLink.addEventListener('click', (e) => {
    e.preventDefault()
    switchMode(false)
  })

  // 发送验证码
  verifyCodeBtn.addEventListener('click', handleSendVerifyCode)

  // 注册链接 - 阻止默认导航，使用 router
  registerLink.addEventListener('click', (e) => {
    e.preventDefault()
    router.navigate(ROUTES.register)
  })

  return page
}

/** 创建浮动标签输入框组 */
function createFormGroup(id: string, label: string, type: string, autocomplete: string): HTMLElement {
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
