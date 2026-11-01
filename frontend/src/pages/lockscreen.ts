/**
 * 统一认证页 — /lockscreen, /login, /register
 *
 * 支持四种模式（通过 URL 路径或 query 参数区分）：
 * - lock     锁屏解锁（已登录用户，显示时钟+天气+用户信息）
 * - login    登录（未登录用户，用户名+密码）
 * - register 注册（用户名+昵称+邮箱+密码+确认密码）
 * - setup    初始化向导（首次部署，创建管理员账号）
 *
 * 默认使用锁屏风格（毛玻璃+壁纸），管理后台可配置为经典登录风格（蓝色渐变+泡泡）。
 *
 * 动画：锁图标 → 全屏扩散 → 内容淡入；解锁时全屏收缩回锁图标
 */
import '@/components/md'

import { authApi } from '@/core/auth-api'
import { auth } from '@/stores/auth-store'
import { setAccessToken } from '@/lib/api/client'
import { router } from '@/core/router'
import { ROUTES, APP_NAME } from '@/lib/constants'
import { ui, uiStore, getGlobalBrand } from '@/stores/ui-store'
import { applyWallpaper, syncWallpaperToBody, applyWallpaperBlur } from '@/lib/wallpaper'
import { music, musicStore, type MusicTrack } from '@/stores/music-store'
import { authStore } from '@/stores/auth-store'
import { createIcon, createIconButton, iconHTML, setIcon, scheduleFieldInputStyle } from '@/components/md'
import { toast } from '@/components/ui'
import { t } from '@/stores/i18n-store'
import { filesApi } from '@/lib/api/files'
import { setPendingPath } from '@/core/pending-path'
import { safeRedirect } from '@/lib/safe-redirect'
import { autoLock } from '@/core/auto-lock'
import { isMockDataEnabled } from '@/lib/mock-mode'
import { isLocked, lockedUser, unlockScreen } from '@/core/session-lock'
import { getAccountStats, ACCOUNT_STAT_META } from '@/lib/account-stats'
import { handleLogout } from '@/components/topbar/user-menu'

/** 锁屏音乐 store 订阅的退订句柄（buildCenteredMusic 内赋值，cleanup 时退订） */
let musicUnsub: (() => void) | null = null

// ============================================================
// 类型定义
// ============================================================

type LockscreenMode = 'lock' | 'login' | 'register' | 'setup'

interface WeatherData {
  city: string
  temp: number
  tempLow: number
  condition: string
  icon: string
  humidity: number
  wind: string
  uvIndex: number
  aqi: number
}

interface NotifyItem {
  app: string
  title: string
  body: string
  time: string
  icon: string
}

// ============================================================
// 演示数据（仅在显式开启 mock 时使用，见 lib/mock-mode.ts）
// ============================================================

/** 演示天气 — 仅在 isMockDataEnabled() 为真时展示，否则界面显示占位 */
function demoWeather(): WeatherData {
  return {
    city: t('lockscreen.city') || '北京',
    temp: 26,
    tempLow: 18,
    condition: t('lockscreen.condition') || '晴转多云',
    icon: 'partly_cloudy_day',
    humidity: 45,
    wind: t('lockscreen.windDesc') || '东南风 3级',
    uvIndex: 6,
    aqi: 52,
  }
}

/** 演示通知 — 仅在 isMockDataEnabled() 为真时展示，否则界面显示占位 */
function demoNotifications(): NotifyItem[] {
  return [
    { app: 'SCloud', title: t('lockscreen.notifUploadDone'), body: t('lockscreen.notifUploadBody', { name: '项目文档.pdf', path: '/documents' }), time: t('lockscreen.justNow'), icon: 'cloud_done' },
    { app: t('lockscreen.notifSystemApp') || '系统', title: t('lockscreen.notifStorageTitle'), body: t('lockscreen.notifStorageBody', { pct: '68' }), time: t('lockscreen.minutesAgo', { n: '10' }), icon: 'storage' },
    { app: t('lockscreen.notifShareApp') || '分享', title: t('lockscreen.notifShareTitle'), body: t('lockscreen.notifShareBody', { name: '设计稿' }), time: t('lockscreen.hoursAgo', { n: '1' }), icon: 'share' },
  ]
}

// ============================================================
// 工具
// ============================================================

function fmtTime(sec: number): string {
  if (!isFinite(sec) || sec <= 0) return '0:00'
  const m = Math.floor(sec / 60)
  const s = Math.floor(sec % 60)
  return `${m}:${s.toString().padStart(2, '0')}`
}

/** 从 URL 路径推断模式 */
function detectMode(): LockscreenMode {
  const path = window.location.pathname
  if (path === ROUTES.register) return 'register'
  if (path === '/setup' || path === '/setup/') return 'setup'
  if (path === ROUTES.login) return 'login'
  return 'lock'
}

/** auth 就绪等待（锁屏模式使用） */
function waitForUser(timeoutMs = 3000): Promise<typeof auth.user> {
  if (auth.user) return Promise.resolve(auth.user)
  return new Promise((resolve) => {
    const un = authStore.subscribe(() => {
      if (auth.user) { un(); resolve(auth.user) }
    })
    setTimeout(() => { un(); resolve(auth.user) }, timeoutMs)
  })
}

// ============================================================
// 页面入口
// ============================================================

export async function createLockscreenPage(): Promise<HTMLElement> {
  const mode = detectMode()
  const brand = getGlobalBrand()

  const params = new URLSearchParams(window.location.search)
  // 开放重定向防护统一收口到 safeRedirect(与登录页同一份实现):
  // 由浏览器以本站 origin 为基准解析,只有结果仍在同 origin 内才允许跳转。
  const redirect = safeRedirect(params.get('redirect'), ROUTES.home)

  // 锁屏模式：恢复用户信息后显示 PIN 输入界面
  let user: typeof auth.user = null
  // 锁屏输入方式：pin（/auth/unlock）| password（/auth/login），lock 分支内初始化
  let lockInputMode: 'pin' | 'password' = 'pin'
  if (mode === 'lock') {
    // 用户信息来源分两种：
    // - 已锁定：绝不调用 me() 恢复会话 —— 那会凭 refresh cookie 重新拿到可用的
    //   accessToken 与用户态，等于把锁屏绕过（R5 实测缺陷）。展示信息改用上锁时
    //   保存的最小快照（不含任何凭据）。
    // - 未锁定（用户手动访问 /lockscreen）：维持旧行为，用 me() 补全用户信息。
    if (!auth.user) {
      if (isLocked()) {
        const snap = lockedUser()
        if (snap) auth.setUser(snap)
      } else {
        try {
          const result = await authApi.me()
          setAccessToken(result.accessToken)
          auth.setUser(result.user)
        } catch {
          // cookie 已失效，跳转登录页
          window.location.href = ROUTES.login
          return document.createElement('div')
        }
      }
    }
    user = await waitForUser()
    if (!user) {
      window.location.href = ROUTES.login
      return document.createElement('div')
    }
  }

  // ---- 页面根容器 ----
  const page = document.createElement('div')
  page.className = 'lockscreen-page'
  page.dataset.mode = mode
  // 卡片动画仅在锁屏模式 + 卡片开关开启时使用，其他模式用全屏扩散
  page.dataset.layout = mode === 'lock' ? 'centered' : 'scattered'
  // 背景壁纸的模糊跟随主题的「壁纸模糊」开关（关闭时壁纸清晰）
  if (!ui.wallpaperBlur) page.classList.add('lockscreen-wallpaper-clear')
  // 面板底色分两档：
  // - lockscreen-blur-off = 不透明风格（surface-container 实色 + on-surface 文字）。
  //   非锁屏模式（登录 / 注册 / 初始化）**一律**走这一档：默认那套玻璃
  //   （primary-container 16% + 白 12%）是给"深色壁纸上浮着的锁屏登录条"设计的，
  //   而登录页可能用任意亮色壁纸 —— 白字压在近乎透明的白底上会直接糊掉。
  // - lockscreen-card-blur = 在不透明卡片上再叠一层 backdrop 模糊，只给
  //   「模糊效果开启时的非锁屏页面」用（锁屏模式本来就有自己的玻璃层）。
  // 非锁屏模式固定走不透明档（modeIsLock 为 false 时与「模糊效果」开关无关）
  const modeIsLock = mode === 'lock'
  if (!ui.topbarBlur || !modeIsLock) page.classList.add('lockscreen-blur-off')
  if (ui.topbarBlur && !modeIsLock) page.classList.add('lockscreen-card-blur')
  // 同步「模糊效果」总开关到 <html>，供 :root.scloud-blur 全局模糊选择器使用
  document.documentElement.classList.toggle('scloud-blur', ui.topbarBlur)

  // ---- 模糊壁纸背景 ----
  // 壁纸本身的模糊（开关 / 强度 / 饱和度 / 放大系数）由 applyWallpaperBlur 与桌面
  // 壁纸共用同一套实现与 --wp-blur-* 变量，这里不再另算一套。
  const bg = document.createElement('div')
  bg.className = 'lockscreen-bg'
  applyWallpaper(bg, ui.wallpaper)
  syncWallpaperToBody(ui.wallpaper)
  applyWallpaperBlur(bg)

  // 控件毛玻璃（卡片自绘磨砂 / 锁图标覆盖层）用固定强度，不跟随「壁纸模糊强度」
  // 滑杆：这层玻璃跟随「模糊效果」开关（ui.topbarBlur），要为压在任意壁纸上的
  // 文字保证对比度，被滑杆拉到 0 会失去可读性。
  const LS_GLASS_STRENGTH = 16
  // 卡片是自绘磨砂（壁纸图 + 元素自身 filter），比普通毛玻璃控件需要更强的模糊
  const CARD_BLUR_RATIO = 2.5
  // 锁图标方块（morph / unlock 覆盖层）的毛玻璃强度：固定强度 16 → 19.2px，
  // 与锁屏其它毛玻璃控件（浮岛 20px）观感一致；登录 / 注册 / 初始化卡片的
  // backdrop 毛玻璃同档
  const GLASS_BLUR_RATIO = 1.2
  const glassBlur = `${(LS_GLASS_STRENGTH * GLASS_BLUR_RATIO).toFixed(1)}px`
  page.style.setProperty('--ls-card-blur', `${(LS_GLASS_STRENGTH * CARD_BLUR_RATIO).toFixed(1)}px`)
  page.style.setProperty('--ls-overlay-blur', glassBlur)
  page.style.setProperty('--ls-glass-blur', glassBlur)
  // 壁纸同步为 CSS 变量：主容器 ::before 用它自绘磨砂背景（替代不稳定的 backdrop-filter）。
  // 注意：必须读 backgroundImage（分属性）。浏览器会把壁纸写成分属性，
  // 此时 style.background 简写 getter 返回空字符串，读它会导致磨砂层永远拿不到壁纸。
  const syncWallpaperVar = () => {
    const bgImg = bg.style.backgroundImage
    if (bgImg) page.style.setProperty('--ls-wallpaper', bgImg)
  }
  const wallpaperObserver = new MutationObserver(syncWallpaperVar)
  wallpaperObserver.observe(bg, { attributes: true, attributeFilter: ['style'] })
  page.appendChild(bg)

  // ---- 内容层 ----
  const content = document.createElement('div')
  content.className = 'lockscreen-content lockscreen-content-hidden'

  // ==================== 锁屏模式独有元素 ====================
  if (mode === 'lock') {
    // 集中大卡片布局（默认且唯一）：左中右三栏
    content.appendChild(buildCenteredCard(user!, buildClockArea()))
  } else {
    // 登录/注册/初始化 — 显示品牌标题
    const brandArea = document.createElement('div')
    brandArea.className = 'lockscreen-clock-area lockscreen-brand-area'
    const brandTitle = document.createElement('div')
    brandTitle.className = 'lockscreen-time lockscreen-brand-title'
    brandTitle.textContent = brand.brandName || APP_NAME
    brandArea.appendChild(brandTitle)
    const brandSubtitle = document.createElement('div')
    brandSubtitle.className = 'lockscreen-date'
    brandSubtitle.textContent = mode === 'register'
      ? t('register.title', { name: '' }).trim() || t('auth.register')
      : mode === 'setup'
        ? t('lockscreen.setupTitle') || '系统初始化'
        : t('auth.welcomeBack') || APP_NAME
    brandArea.appendChild(brandSubtitle)
    content.appendChild(brandArea)
  }

  // ==================== 表单区 ====================
  const formArea = document.createElement('div')
  formArea.className = 'lockscreen-form-area'

  // 通用元素
  const tip = document.createElement('div')
  tip.className = 'lockscreen-form-tip'
  tip.setAttribute('role', 'alert')

  // 创建输入字段辅助
  // md-outlined-text-field 经 material-web.d.ts 的 HTMLElementTagNameMap 注册，
  // createElement 返回根即带 value / focus，不需要 `(el as any).value`。
  type MdTextField = HTMLElement & { value: string; select(): void; focus(): void }
  /** 从 md 文本字段读值（div 占位 / 未挂载时回落为空串，不抛错） */
  const mdFieldValue = (el: HTMLElement | null): string => {
    const v = el ? (el as MdTextField).value : undefined
    return typeof v === 'string' ? v : ''
  }
  const makeField = (id: string, label: string, type: string, autocomplete: string, icon: string): MdTextField => {
    const field = document.createElement('md-outlined-text-field')
    field.setAttribute('type', type)
    field.setAttribute('label', label)
    field.setAttribute('autocomplete', autocomplete)
    field.classList.add('w-full')
    // 关闭 Material Web 文本框自带的字符计数器（如 PIN 字段会显示 “0 / 8”）
    ;(field as unknown as { counter?: boolean }).counter = false
    field.removeAttribute('counter')
    field.id = id
    // 字段内部样式补丁：修正浏览器自动填充高亮、隐藏 Edge 密码框的「显示密码」按钮
    // （<input> 在字段的 shadowRoot 里，只能注入；md.ts 已在 connectedCallback 统一挂上，
    //  这里再调一次是等 shadowRoot 懒创建完成后立刻注入，首帧就生效）
    scheduleFieldInputStyle(field)
    const iconEl = createIcon(icon)
    iconEl.slot = 'leading-icon'
    iconEl.style.fontSize = 'var(--scloud-icon-md)'
    field.appendChild(iconEl)
    return field
  }

  // 各模式字段
  let usernameField: HTMLElement = makeField('ls-username', t('auth.username'), 'text', 'username', 'person')
  // PIN 用 password 类型打码显示，inputmode=numeric 保持数字键盘；
  // autocomplete=new-password 禁用浏览器的密码自动填充/保存提示
  const pinField: MdTextField | null = mode === 'lock' ? makeField('ls-pin', t('lockscreen.pinLabel', { default: 'PIN码' }), 'password', 'new-password', 'lock') : null
  const passwordField: MdTextField = pinField ? pinField : makeField('ls-password', t('auth.password'), 'password', 'current-password', 'lock')
  if (pinField) {
    pinField.setAttribute('pattern', '[0-9]*')
    // 不设 maxlength：Material Web 计数器只在有 maxlength 时渲染，且 counter=false 关不掉
    pinField.setAttribute('minlength', '4')
    pinField.setAttribute('inputmode', 'numeric')
  }
  let nicknameField: HTMLElement | null = null
  let emailField: HTMLElement | null = null
  let confirmField: HTMLElement | null = null
  // 移除锁屏模式的usernameField，只保留PIN
  if (mode === 'lock') {
    usernameField.remove()
    usernameField = document.createElement('div') // 占位，避免后续引用报错
  }

  /**
   * 需要自动聚焦的字段：锁屏是 PIN/密码，其余模式是用户名。
   *
   * 声明在这里而不是揭示动画附近，是因为 applyLockInputMode() 在构造期就会被
   * 调用一次，若该变量声明在其后，那次调用会撞上 TDZ 抛
   * "Cannot access before initialization"。
   */
  const focusTarget: HTMLElement = mode === 'lock' ? passwordField : usernameField

  if (mode === 'register' || mode === 'setup') {
    nicknameField = makeField('ls-nickname', t('register.nicknameOptional'), 'text', 'nickname', 'person')
    emailField = makeField('ls-email', t('register.emailOptional'), 'email', 'email', 'mail')
    confirmField = makeField('ls-confirm', t('auth.confirmPassword'), 'password', 'new-password', 'lock')
    // 注册/初始化用 new-password
    passwordField.setAttribute('autocomplete', 'new-password')
  }

  // 添加字段到表单区
  if (mode !== 'lock') formArea.appendChild(usernameField)
  if (nicknameField) formArea.appendChild(nicknameField)
  if (emailField) formArea.appendChild(emailField)
  formArea.appendChild(passwordField)
  if (confirmField) formArea.appendChild(confirmField)
  formArea.appendChild(tip)
  // 锁屏模式添加PIN错误提示区
  if (mode === 'lock') {
    const pinError = document.createElement('div')
    pinError.className = 'lockscreen-pin-error-row'
    pinError.setAttribute('role', 'alert')
    pinError.textContent = ''
    pinError.style.display = 'none'
    formArea.appendChild(pinError)
    pinError.id = 'pin-error-' + Date.now()
  }

  // 操作按钮行
  const actionRow = document.createElement('div')
  actionRow.className = 'lockscreen-actions'

  const primaryBtn = document.createElement('md-filled-button')
  const secondaryBtn = document.createElement('md-text-button')

  if (mode === 'lock') {
    // 锁屏：仅保留解锁按钮（切换用户已移至 user-bar 右侧），箭头圆形按钮
    primaryBtn.appendChild(createIcon('arrow_forward'))
    primaryBtn.querySelector('.scloud-icon')!.slot = 'icon'
    primaryBtn.setAttribute('aria-label', t('lockscreen.unlock'))
  } else if (mode === 'login') {
    // 登录：注册 + 登录
    secondaryBtn.appendChild(createIcon('person_add'))
    secondaryBtn.querySelector('.scloud-icon')!.slot = 'icon'
    secondaryBtn.textContent = t('auth.register')
    secondaryBtn.addEventListener('click', () => {
      router.navigate(ROUTES.register)
    })
    primaryBtn.appendChild(createIcon('login'))
    primaryBtn.querySelector('.scloud-icon')!.slot = 'icon'
    primaryBtn.textContent = t('auth.login')
  } else if (mode === 'register') {
    // 注册：返回登录 + 注册
    secondaryBtn.appendChild(createIcon('arrow_back'))
    secondaryBtn.querySelector('.scloud-icon')!.slot = 'icon'
    secondaryBtn.textContent = t('auth.hasAccountLogin')
    secondaryBtn.addEventListener('click', () => {
      router.navigate(ROUTES.login)
    })
    primaryBtn.appendChild(createIcon('person_add'))
    primaryBtn.querySelector('.scloud-icon')!.slot = 'icon'
    primaryBtn.textContent = t('auth.register')
  } else {
    // setup：初始化向导
    primaryBtn.appendChild(createIcon('rocket'))
    primaryBtn.querySelector('.scloud-icon')!.slot = 'icon'
    primaryBtn.textContent = t('lockscreen.setupBtn') || '开始使用'
  }
  primaryBtn.addEventListener('click', handleSubmit)
  // 锁屏模式不显示 secondaryBtn（切换用户已移至 user-bar）
  if (mode !== 'lock') actionRow.appendChild(secondaryBtn)
  actionRow.appendChild(primaryBtn)
  formArea.appendChild(actionRow)

  // 锁屏模式用毛玻璃登录区样式，其他模式用表单区样式
  if (mode === 'lock') {
    // 集中大卡片布局：胶囊输入条（无子卡片外框），提示文字在胶囊下方
    const loginArea = document.createElement('div')
    loginArea.className = 'lockscreen-login lockscreen-login--centered'
    formArea.removeChild(passwordField)
    // 去掉浮动标签，改为占位符，贴合胶囊造型
    passwordField.removeAttribute('label')

    // ---- 解锁方式切换：PIN（/auth/unlock）↔ 密码（/auth/login） ----
    const applyLockInputMode = () => {
      if (lockInputMode === 'pin') {
        passwordField.setAttribute('inputmode', 'numeric')
        passwordField.setAttribute('pattern', '[0-9]*')
        passwordField.setAttribute('placeholder', t('lockscreen.enterPin', { default: '输入 PIN 码' }))
      } else {
        passwordField.removeAttribute('inputmode')
        passwordField.removeAttribute('pattern')
        passwordField.setAttribute('placeholder', t('lockscreen.enterPassword', { default: '输入密码' }))
      }
      passwordField.value = ''
      passwordField.removeAttribute('error')
      clearTip()
      // 切换解锁方式后清空并聚焦：改完方式立刻接着敲，不用再点一次输入框。
      // 构造期那次调用时内容还是 visibility:hidden，focus 会静默失败 ——
      // 无妨，揭示动画结束后另有一次聚焦。
      focusTarget.focus()
    }
    applyLockInputMode()
    loginArea.appendChild(passwordField)
    formArea.removeChild(tip)
    tip.className = 'lockscreen-tip'
    formArea.removeChild(actionRow)

    // ---- 辅助按钮：切换解锁方式 ----
    const modeToggleBtn = document.createElement('button')
    modeToggleBtn.type = 'button'
    modeToggleBtn.className = 'ls-aux-btn'
    const syncToggleBtn = () => {
      const nextIsPin = lockInputMode === 'password'
      // 图标/提示指向「点击后切换到的方式」
      setIcon(modeToggleBtn.querySelector('.scloud-icon') as HTMLElement, nextIsPin ? 'lock' : 'key')
      const label = nextIsPin
        ? t('lockscreen.usePin', { default: '使用 PIN 码解锁' })
        : t('lockscreen.usePassword', { default: '使用密码解锁' })
      modeToggleBtn.setAttribute('aria-label', label)
      modeToggleBtn.title = label
    }
    modeToggleBtn.appendChild(createIcon('key'))
    syncToggleBtn()
    modeToggleBtn.addEventListener('click', (e) => {
      e.stopPropagation()
      lockInputMode = lockInputMode === 'pin' ? 'password' : 'pin'
      applyLockInputMode()
      syncToggleBtn()
    })
    actionRow.appendChild(modeToggleBtn)

    // ---- 辅助按钮行（胶囊外）：切换解锁方式 / 登出 ----
    const auxRow = document.createElement('div')
    auxRow.className = 'ls-aux-row'
    auxRow.appendChild(modeToggleBtn)
    const logoutBtn = document.createElement('button')
    logoutBtn.type = 'button'
    logoutBtn.className = 'ls-aux-btn ls-aux-btn--logout'
    logoutBtn.setAttribute('aria-label', t('user.logout', { default: '登出' }))
    logoutBtn.title = t('user.logout', { default: '登出' })
    logoutBtn.appendChild(createIcon('logout'))
    logoutBtn.addEventListener('click', (e) => {
      e.stopPropagation()
      void handleLogout()
    })
    auxRow.appendChild(logoutBtn)

    loginArea.appendChild(actionRow)
    // 嵌入到集中卡片的中栏登录槽
    const card = content.querySelector('.lockscreen-centered-card')
    const loginSlot = card?.querySelector('[data-slot="login"]')
    if (loginSlot) {
      loginSlot.appendChild(loginArea)
      loginSlot.appendChild(tip)
      loginSlot.appendChild(auxRow)
    } else {
      content.appendChild(loginArea)
      content.appendChild(auxRow)
    }
    formArea.remove()
  } else {
    content.appendChild(formArea)
  }

  // ==================== 锁屏模式子卡片（嵌入主容器） ====================
  if (mode === 'lock') {
    // 音乐嵌入左栏子卡片，通知嵌入右栏子卡片
    const card = content.querySelector('.lockscreen-centered-card')
    if (card) {
      // 音乐 → 左栏子卡片
      const musicSlot = card.querySelector('[data-slot="music"]')
      if (musicSlot) {
        musicSlot.appendChild(buildCenteredMusic())
      }
      // 通知 → 右栏子卡片
      const notifySlot = card.querySelector('[data-slot="notify"]')
      if (notifySlot) {
        notifySlot.appendChild(buildCenteredNotifications())
      }
    }
  }

  page.appendChild(content)

  // ---- 挂载到 body ----
  document.body.appendChild(page)
  document.body.classList.add('lockscreen-active')

  // ---- 返回占位元素给路由 ----
  const placeholder = document.createElement('div')
  placeholder.style.cssText = 'display:none'

  // ==================== 进入动画：锁图标 → 卡片扩散 ====================
  // 这段"小锁 → 卡片"的登场动画只属于锁屏：/login、/register、/setup 是常规表单页，
  // 刷新时先空白 600ms 再出卡片纯属多余，而且锁屏到登录还会连播两遍（解锁一次、
  // 跳登录又一次）。非锁屏模式不建overlay，直接显示内容。
  const playsEntryMorph = mode === 'lock'
  const morphOverlay = playsEntryMorph ? document.createElement('div') : null
  if (morphOverlay) {
    morphOverlay.className = 'lockscreen-morph-overlay'
    morphOverlay.innerHTML = '<i class="scloud-icon ri-lock-fill lockscreen-morph-icon"></i>'
    page.appendChild(morphOverlay)
  }

  // 解锁动画兜底定时器
  let unlockTimer: number | undefined

  /** 揭示内容 +浮岛逐次淡入 + 进入即可输入 */
  const revealContent = () => {
    content.classList.remove('lockscreen-content-hidden')
    content.classList.add('lockscreen-content-reveal')

    // 浮岛逐次淡入
    const islands = content.querySelectorAll('.lockscreen-island')
    islands.forEach((el, i) => {
      const island = el as HTMLElement
      island.style.setProperty('--island-delay', `${0.1 + i * 0.12}s`)
      island.classList.add('lockscreen-island-reveal')
    })

    // 进入即可输入：锁屏刷新后用户往往抬手就开始敲 PIN，要求先点一下输入框
    // 是多余的一步（其余模式同理由，直接聚焦用户名）。
    //
    // 两个必须遵守的前提，否则 focus() 会静默失效：
    //  1. 只能在**揭示之后**调用 —— 内容隐藏用的是 visibility: hidden，
    //     而隐藏元素不可聚焦，提前调用不报错、只是什么也不发生；
    //  2. 延迟一帧再调用，确保样式重算后元素已真正可见。
    // （md-outlined-text-field 的 shadowRoot 声明了 delegatesFocus: true，
    //   因此在宿主上调用 focus() 会落到内部 <input> 上。）
    requestAnimationFrame(() => focusTarget.focus())
  }

  // 有入场动画时：morph 播到 70% 再揭示内容；否则同帧直接揭示
  let revealTimer: number | undefined
  if (playsEntryMorph) {
    revealTimer = window.setTimeout(revealContent, 950)
  } else {
    revealContent()
  }

  morphOverlay?.addEventListener('animationend', (e) => {
    if (e.target === morphOverlay) {
      morphOverlay.remove()
    }
  })

  // ==================== 时钟更新（锁屏模式） ====================
  let clockTimer: number | undefined
  if (mode === 'lock') {
    const clockTime = content.querySelector('.lockscreen-time')!
    const clockDate = content.querySelector('.lockscreen-date')!
    function updateClock() {
      const now = new Date()
      const h = now.getHours().toString().padStart(2, '0')
      const m = now.getMinutes().toString().padStart(2, '0')
      clockTime.innerHTML = h + '<span class="lockscreen-colon">:</span>' + m
      const weekdays = [t('lockscreen.weekSun'), t('lockscreen.weekMon'), t('lockscreen.weekTue'), t('lockscreen.weekWed'), t('lockscreen.weekThu'), t('lockscreen.weekFri'), t('lockscreen.weekSat')]
      clockDate.textContent = t('lockscreen.dateFmt', { y: now.getFullYear(), m: (now.getMonth() + 1).toString().padStart(2, '0'), d: now.getDate().toString().padStart(2, '0'), w: weekdays[now.getDay()] })
    }
    updateClock()
    // window.setInterval 返回 number（裸 setInterval 在含 node types 时返回 Timeout）
    clockTimer = window.setInterval(updateClock, 1000)
  }

  // ==================== 提示工具 ====================
  function showTip(msg: string) {
    tip.textContent = msg
  }
  function clearTip() {
    tip.textContent = ''
  }

  // ==================== 表单提交 ====================
  async function handleSubmit() {
    const username = mdFieldValue(usernameField).trim()
    const password = passwordField.value || ''

    // 锁屏模式：PIN / 密码两种解锁方式
    if (mode === 'lock') {
      const shakeAndClear = () => {
        const shakeTarget = content.querySelector('.lockscreen-login') as HTMLElement
        if (shakeTarget) {
          shakeTarget.classList.add('lockscreen-login-shake')
          setTimeout(() => shakeTarget.classList.remove('lockscreen-login-shake'), 450)
        }
        queueMicrotask(() => {
          passwordField.value = ''
          passwordField.removeAttribute('error')
          // 密码错后把焦点收回输入框：用户点过解锁箭头时焦点在按钮上，
          // 不收回就得再点一次输入框才能重输。
          focusTarget.focus()
        })
      }

      if (lockInputMode === 'pin') {
        const pin = password
        if (!pin || !/^\d{4,8}$/.test(pin)) {
          showTip(t('lockscreen.pinInvalid', { default: '请输入4-8位数字PIN码' }))
          return
        }
        primaryBtn.setAttribute('disabled', '')
        try {
          const result = await authApi.unlock({ pin })
          setAccessToken(result.accessToken)
          auth.setUser(result.user)
          // 清除锁定标记并同步其它标签页：不清的话守卫会一直把请求拦回锁屏页。
          unlockScreen()
          await navigateAfterAuth(result.user.role === 'admin')
        } catch (err) {
          const msg = err instanceof Error ? err.message : t('lockscreen.pinError', { default: 'PIN码错误' })
          showTip(msg)
          // PIN错误抖动
          shakeAndClear()
        } finally {
          primaryBtn.removeAttribute('disabled')
        }
        return
      }

      // 密码解锁：用当前用户名 + 密码重新登录换取新会话
      if (!password) {
        showTip(t('lockscreen.pleaseEnterPassword', { default: '请输入密码' }))
        return
      }
      primaryBtn.setAttribute('disabled', '')
      try {
        const result = await authApi.login({ username: user!.username, password })
        setAccessToken(result.accessToken)
        auth.setUser(result.user)
        // 同上：解锁成功必须清锁定标记，否则守卫仍会拦截。
        unlockScreen()
        autoLock.start()
        await navigateAfterAuth(result.user.role === 'admin')
      } catch (err) {
        const msg = err instanceof Error ? err.message : t('lockscreen.unlockFailed', { default: '解锁失败' })
        showTip(msg)
        shakeAndClear()
      } finally {
        primaryBtn.removeAttribute('disabled')
      }
      return
    }

    clearTip()
    if (!username || !password) {
      showTip(t('auth.enterUserPass'))
      return
    }

    // 注册/初始化：额外验证
    if (mode === 'register' || mode === 'setup') {
      const confirm = mdFieldValue(confirmField) || ''
      if (password !== confirm) {
        showTip(t('register.passwordMismatch'))
        return
      }
      if (password.length < 8) {
        showTip(t('auth.passwordMinLen'))
        return
      }
    }

    primaryBtn.setAttribute('disabled', '')

    try {
      // mode === 'lock'（PIN 解锁）已在上方分支处理并返回，此处只剩 login/register/setup
      if (mode === 'login') {
        const result = await authApi.login({ username, password })
        setAccessToken(result.accessToken)
        auth.setUser(result.user)
        // 登录/解锁成功 → 启动自动锁屏（幂等）
        autoLock.start()
        await navigateAfterAuth(result.user.role === 'admin')
      } else {
        // 注册 / 初始化向导
        const nickname = mdFieldValue(nicknameField).trim() || undefined
        const email = mdFieldValue(emailField).trim() || undefined
        await authApi.register({ username, password, nickname, email })
        toast({ message: t('register.successMsg'), type: 'success' })
        // 注册成功后跳转到登录
        router.navigate(ROUTES.login)
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message
        : mode === 'register' || mode === 'setup' ? t('auth.registerFailed')
        : t('lockscreen.unlockFailed')
      showTip(msg)

      // 密码错误抖动（锁屏 PIN 模式已在上方分支处理并返回）
      const shakeTarget: HTMLElement | null = formArea
      if (shakeTarget) {
        shakeTarget.classList.add('lockscreen-login-shake')
        setTimeout(() => shakeTarget.classList.remove('lockscreen-login-shake'), 450)
      }
      queueMicrotask(() => {
        passwordField.value = ''
        passwordField.removeAttribute('error')
      })
    } finally {
      primaryBtn.removeAttribute('disabled')
    }
  }

  /** 登录成功后的导航与动画 */
  async function navigateAfterAuth(_isAdmin: boolean) {
    content.classList.add('lockscreen-content-leaving')

    const unlockOverlay = document.createElement('div')
    unlockOverlay.className = 'lockscreen-unlock-overlay'
    unlockOverlay.innerHTML = '<i class="scloud-icon ri-lock-unlock-fill lockscreen-unlock-icon"></i>'
    page.appendChild(unlockOverlay)

    let navigated = false
    const doNavigate = () => {
      if (navigated) return
      navigated = true
      document.body.classList.remove('lockscreen-active')
      toast({ message: t('lockscreen.unlockSuccess'), type: 'success' })
      // 解锁成功 → 重新启动自动锁屏（幂等）
      autoLock.start()
      // 解锁回跳：应用路径（如 /files）不能整页打开，否则窗口变全屏且丢失标题栏。
      // 经由 pendingPath 回到桌面，由桌面的拦截器以窗口形式打开。
      if (redirect === ROUTES.home || redirect === ROUTES.desktop || redirect === '/') {
        router.navigate(ROUTES.home, { bypassInterceptor: true })
      } else {
        setPendingPath(redirect)
        router.navigate(ROUTES.home, { bypassInterceptor: true })
      }
    }

    unlockOverlay.addEventListener('animationend', (e) => {
      if (e.target !== unlockOverlay) return
      doNavigate()
    })
    unlockTimer = window.setTimeout(doNavigate, 1100)
  }

  // 回车提交
  const handleEnter = (e: KeyboardEvent) => {
    if (e.key === 'Enter') {
      e.preventDefault()
      handleSubmit()
    }
  }
  if (mode !== 'lock') usernameField.addEventListener('keydown', handleEnter)
  passwordField.addEventListener('keydown', handleEnter)
  if (nicknameField) nicknameField.addEventListener('keydown', handleEnter)
  if (emailField) emailField.addEventListener('keydown', handleEnter)
  if (confirmField) confirmField.addEventListener('keydown', handleEnter)

  // ==================== 壁纸 + 模糊开关监听 ====================
  const onWallpaperChange = () => {
    applyWallpaper(bg, ui.wallpaper)
    syncWallpaperToBody(ui.wallpaper)
  }
  window.addEventListener('scloud-wallpaper-change', onWallpaperChange)

  const unUi = uiStore.subscribe(() => {
    // 背景壁纸模糊跟随「壁纸模糊」开关；控件毛玻璃仍跟随「模糊效果」开关
    // （非锁屏模式固定不透明，见构造期的 modeIsLock 说明）
    page.classList.toggle('lockscreen-wallpaper-clear', !ui.wallpaperBlur)
    page.classList.toggle('lockscreen-blur-off', !ui.topbarBlur || !modeIsLock)
    // 同步「模糊效果」总开关到 <html>（锁屏内部分元素的毛玻璃样式依赖它）
    document.documentElement.classList.toggle('scloud-blur', ui.topbarBlur)
    // 壁纸模糊强度 / 遮罩明暗跟随主题设置（与桌面同一口径）
    applyWallpaperBlur(bg)
  })
  const onWallpaperBlurChange = () => applyWallpaperBlur(bg)
  window.addEventListener('scloud-wallpaper-blur-change', onWallpaperBlurChange)
  // 视口变化时重算壁纸模糊的放大系数（scale 与短边相关）
  window.addEventListener('resize', onWallpaperBlurChange)

  // ==================== 清理 ====================
  router.setCleanup(() => {
    clearInterval(clockTimer)
    clearTimeout(revealTimer)
    clearTimeout(unlockTimer)
    musicUnsub?.()
    musicUnsub = null
    wallpaperObserver.disconnect()
    window.removeEventListener('scloud-wallpaper-change', onWallpaperChange)
    window.removeEventListener('scloud-wallpaper-blur-change', onWallpaperBlurChange)
    window.removeEventListener('resize', onWallpaperBlurChange)
    unUi()
    page.remove()
    document.body.classList.remove('lockscreen-active')
  })

  return placeholder
}

// ============================================================
// 时钟区构建（锁屏模式）
// ============================================================

function buildClockArea(): HTMLElement {
  const clockArea = document.createElement('div')
  clockArea.className = 'lockscreen-clock-area'

  const clockTime = document.createElement('div')
  clockTime.className = 'lockscreen-time'
  clockTime.textContent = '--:--'
  clockArea.appendChild(clockTime)

  const clockDate = document.createElement('div')
  clockDate.className = 'lockscreen-date'
  clockArea.appendChild(clockDate)

  return clockArea
}

// ============================================================
// 集中大卡片布局构建函数
// ============================================================

/**
 * 集中大卡片：浅色面板内嵌子卡片布局（参考设计稿）。
 * 左栏：天气子卡片（含逐时预报） + 正在播放子卡片
 * 中栏：大时钟 + 用户头像 + 登录子卡片（后续嵌入）
 * 右栏：系统状态环形指示 + 通知子卡片
 */
function buildCenteredCard(
  user: {
    username: string
    nickname: string
    avatar: string | null
    role: string
    usedBytes?: number
    quotaBytes?: number
  },
  clockArea: HTMLElement,
): HTMLElement {
  const card = document.createElement('div')
  card.className = 'lockscreen-centered-card'

  // ---- 左栏：天气 + 正在播放 ----
  const leftCol = document.createElement('div')
  leftCol.className = 'lockscreen-centered-col lockscreen-centered-col--left'

  // 天气子卡片（含逐时预报）
  leftCol.appendChild(buildWeatherCard())

  // 音乐子卡片（外部追加）
  const musicSlot = document.createElement('div')
  musicSlot.className = 'ls-subcard ls-subcard--music'
  musicSlot.dataset.slot = 'music'
  leftCol.appendChild(musicSlot)

  card.appendChild(leftCol)

  // ---- 中栏：时钟 + 头像 + 登录 ----
  const centerCol = document.createElement('div')
  centerCol.className = 'lockscreen-centered-col lockscreen-centered-col--center'

  // 时钟区 — 不包裹子卡片背景，直接放在中栏
  clockArea.classList.add('lockscreen-centered-clock')
  centerCol.appendChild(clockArea)

  // 用户头像 — 圆形大头像居中
  centerCol.appendChild(buildCenteredAvatar(user))

  // 登录子卡片（外部追加）
  const loginSlot = document.createElement('div')
  loginSlot.className = 'ls-subcard ls-subcard--login'
  loginSlot.dataset.slot = 'login'
  centerCol.appendChild(loginSlot)

  card.appendChild(centerCol)

  // ---- 右栏：我的空间 + 通知 ----
  const rightCol = document.createElement('div')
  rightCol.className = 'lockscreen-centered-col lockscreen-centered-col--right'

  // 「我的空间」子卡片：只显示账号配额相关的真实数值。
  // 这里之前放过一张「系统状态」卡（CPU 核数 / 内存 / 磁盘 / 网络），已删：
  // 前端跑在用户浏览器里，拿到的只是客户端硬件与网络估算值，与云盘无关。
  rightCol.appendChild(buildAccountStatsCard(user))

  // 通知子卡片（外部追加）
  const notifySlot = document.createElement('div')
  notifySlot.className = 'ls-subcard ls-subcard--notify'
  notifySlot.dataset.slot = 'notify'
  rightCol.appendChild(notifySlot)

  card.appendChild(rightCol)

  return card
}

/**
 * 集中布局 — 「我的空间」子卡片：账号存储用量（2×2）。
 *
 * 数据只有一处来源：用户对象的 `usedBytes / quotaBytes`。
 * - 未锁定（手动访问 /lockscreen）：`me()` 拿到的实时值；
 * - 已锁定：上锁瞬间 `session-lock` 保存的快照值（锁定态刻意不调 me()），
 *   tooltip 会注明"锁定时的数值"，避免被当成实时值。
 */
function buildAccountStatsCard(user: { usedBytes?: number; quotaBytes?: number }): HTMLElement {
  const cardEl = document.createElement('div')
  cardEl.className = 'ls-subcard ls-subcard--stats'

  const head = document.createElement('div')
  head.className = 'ls-music-head'
  head.innerHTML = iconHTML('storage') + '<span>' + t('account.space') + '</span>'
  cardEl.appendChild(head)

  const grid = document.createElement('div')
  grid.className = 'ls-stat-grid'
  cardEl.appendChild(grid)

  const stats = getAccountStats(user?.usedBytes ?? 0, user?.quotaBytes ?? 0, isLocked())
  for (const s of stats) {
    const meta = ACCOUNT_STAT_META[s.key]
    const cell = document.createElement('div')
    cell.className = 'ls-stat'
    cell.title = `${t(meta.labelKey)} · ${s.detail}`

    const ring = document.createElement('div')
    ring.className = 'ls-stat-ring'
    ring.style.setProperty('--p', String(s.percent >= 0 ? Math.round(s.percent) : 0))
    ring.appendChild(createIcon(meta.icon))
    cell.appendChild(ring)

    const labelEl = document.createElement('div')
    labelEl.className = 'ls-stat-label'
    labelEl.textContent = s.text
    cell.appendChild(labelEl)
    grid.appendChild(cell)
  }

  return cardEl
}

/** 集中布局 — 天气子卡片：当前天气 + 逐时预报条 */
function buildWeatherCard(): HTMLElement {
  const cardEl = document.createElement('div')
  cardEl.className = 'ls-subcard ls-subcard--weather'

  const head = document.createElement('div')
  head.className = 'ls-weather-card-head'
  head.textContent = t('lockscreen.weatherTitle', { default: '天气' })
  cardEl.appendChild(head)

  // 无真实数据源且未开启演示数据 → 只显示占位，不展示编造的天气
  if (!isMockDataEnabled()) {
    const now = document.createElement('div')
    now.className = 'ls-weather-now'
    now.appendChild(createIcon('cloud_off'))
    const info = document.createElement('div')
    info.className = 'ls-weather-now-info'
    const cond = document.createElement('div')
    cond.className = 'ls-weather-now-cond'
    cond.textContent = t('lockscreen.dataSourceNotConfigured')
    const meta = document.createElement('div')
    meta.className = 'ls-weather-now-meta'
    meta.textContent = `${t('lockscreen.humidity')} -- · ${t('lockscreen.wind')} --`
    info.appendChild(cond)
    info.appendChild(meta)
    now.appendChild(info)
    const temp = document.createElement('div')
    temp.className = 'ls-weather-now-temp'
    temp.textContent = '--'
    now.appendChild(temp)
    cardEl.appendChild(now)
    return cardEl
  }

  const w = demoWeather()

  // 当前天气行
  const now = document.createElement('div')
  now.className = 'ls-weather-now'
  now.appendChild(createIcon(w.icon))

  const nowInfo = document.createElement('div')
  nowInfo.className = 'ls-weather-now-info'
  const cond = document.createElement('div')
  cond.className = 'ls-weather-now-cond'
  cond.textContent = w.condition
  const meta = document.createElement('div')
  meta.className = 'ls-weather-now-meta'
  meta.textContent = `${t('lockscreen.humidity')} ${w.humidity}% · ${t('lockscreen.wind')} ${w.wind}`
  nowInfo.appendChild(cond)
  nowInfo.appendChild(meta)
  now.appendChild(nowInfo)

  const temp = document.createElement('div')
  temp.className = 'ls-weather-now-temp'
  temp.textContent = `${w.temp}°`
  now.appendChild(temp)
  cardEl.appendChild(now)

  // 逐时预报条
  const hourly = document.createElement('div')
  hourly.className = 'ls-weather-hourly'
  const hourIcons = ['partly_cloudy_day', 'cloud', 'wb_sunny', 'cloud', 'partly_cloudy_day']
  const baseHour = new Date().getHours()
  for (let i = 0; i < 5; i++) {
    const item = document.createElement('div')
    item.className = 'ls-weather-hour'
    const time = document.createElement('span')
    time.className = 'ls-weather-hour-time'
    time.textContent = `${String((baseHour + i + 1) % 24).padStart(2, '0')}:00`
    const hIcon = createIcon(hourIcons[i])
    const hTemp = document.createElement('span')
    hTemp.className = 'ls-weather-hour-temp'
    hTemp.textContent = `${w.temp - 2 + ((i * 2) % 5)}°`
    item.appendChild(time)
    item.appendChild(hIcon)
    item.appendChild(hTemp)
    hourly.appendChild(item)
  }
  cardEl.appendChild(hourly)
  return cardEl
}

/** 集中布局 — 用户圆形头像 + 昵称 */
function buildCenteredAvatar(user: { username: string; nickname: string; avatar: string | null }): HTMLElement {
  const wrap = document.createElement('div')
  wrap.className = 'lockscreen-centered-avatar'

  const avatar = document.createElement('div')
  avatar.className = 'ls-avatar'
  if (user.avatar) {
    const img = document.createElement('img')
    img.src = user.avatar
    img.alt = user.nickname || user.username
    avatar.appendChild(img)
  } else {
    avatar.textContent = (user.nickname || user.username)[0]?.toUpperCase() || '?'
  }
  wrap.appendChild(avatar)

  const name = document.createElement('div')
  name.className = 'ls-avatar-name'
  name.textContent = user.nickname || user.username
  wrap.appendChild(name)
  return wrap
}

/** 集中布局内的音乐摘要（正在播放） */
function buildCenteredMusic(): HTMLElement {
  // 保证全局 audio 元素存在：锁屏可能在无 App Shell 的场景打开
  // （锁定后刷新、直接访问 /lockscreen），否则播放控制点击无效果
  music.ensureAudio()
  const container = document.createElement('div')
  container.className = 'lockscreen-centered-music'

  const head = document.createElement('div')
  head.className = 'ls-music-head'
  head.innerHTML = iconHTML('music_note') + '<span>' + t('lockscreen.nowPlaying', { default: '正在播放' }) + '</span>'
  container.appendChild(head)

  const body = document.createElement('div')
  body.className = 'ls-music-body'
  container.appendChild(body)

  let playIconEl: HTMLElement | null = null
  let curTimeEl: HTMLElement | null = null
  let totalTimeEl: HTMLElement | null = null
  let progSlider: HTMLElement & { value: number } | null = null

  function renderBody(): void {
    body.innerHTML = ''
    const track = music.currentTrack
    const state = musicStore.get()

    if (!track) {
      body.className = 'ls-music-body ls-music-empty'
      body.innerHTML = iconHTML('music_off') + '<p>' + t('lockscreen.noMusic') + '</p>'
      return
    }

    body.className = 'ls-music-body'

    const infoRow = document.createElement('div')
    infoRow.className = 'ls-music-info-row'

    const cover = document.createElement('div')
    cover.className = 'ls-music-cover'
    cover.appendChild(createIcon('music_note'))
    infoRow.appendChild(cover)
    loadMusicCover(cover, track.path)

    const titleEl = document.createElement('div')
    titleEl.className = 'ls-music-title'
    titleEl.textContent = track.name
    infoRow.appendChild(titleEl)
    body.appendChild(infoRow)

    const progRow = document.createElement('div')
    progRow.className = 'ls-music-prog'
    curTimeEl = document.createElement('span')
    curTimeEl.className = 'ls-music-time'
    curTimeEl.textContent = fmtTime(state.progress * state.duration)
    progRow.appendChild(curTimeEl)

    progSlider = document.createElement('md-slider') as HTMLElement & { value: number }
    queueMicrotask(() => { if (progSlider) progSlider.value = state.progress * 100 })
    progSlider.setAttribute('aria-label', t('music.progress'))
    progSlider.classList.add('flex-1')
    progSlider.addEventListener('change', () => {
      if (progSlider) music.seek(progSlider.value / 100)
    })
    progRow.appendChild(progSlider)

    totalTimeEl = document.createElement('span')
    totalTimeEl.className = 'ls-music-time'
    totalTimeEl.textContent = fmtTime(state.duration)
    progRow.appendChild(totalTimeEl)
    body.appendChild(progRow)

    const ctrls = document.createElement('div')
    ctrls.className = 'ls-music-ctrls'

    const prevBtn = createIconButton('skip_previous', t('music.prev'))
    prevBtn.addEventListener('click', () => music.prev())
    ctrls.appendChild(prevBtn)

    // 注意：icon-button 的模板只有**默认 slot**（`<slot></slot>`），不像
    // md-filled-button 那样有 `slot="icon"`。给图标设 slot="icon" 会让它无处安放、
    // 直接不渲染（实测 getBoundingClientRect 为 0×0）。尺寸统一下沉到 CSS：
    // 让 .scloud-icon 服从 --md-*-icon-size 令牌（见 _lockscreen.css）。
    const playBtn = document.createElement('md-filled-icon-button')
    playBtn.setAttribute('aria-label', t('music.playPause'))
    const playIcon = createIcon(state.playing ? 'pause' : 'play_arrow')
    playBtn.appendChild(playIcon)
    playIconEl = playIcon
    playBtn.addEventListener('click', () => music.toggle())
    ctrls.appendChild(playBtn)

    const nextBtn = createIconButton('skip_next', t('music.next'))
    nextBtn.addEventListener('click', () => music.next())
    ctrls.appendChild(nextBtn)

    body.appendChild(ctrls)
  }

  function updateDynamic(): void {
    const state = musicStore.get()
    if (playIconEl) setIcon(playIconEl, state.playing ? 'pause' : 'play_arrow')
    if (progSlider) progSlider.value = state.progress * 100
    if (curTimeEl) curTimeEl.textContent = fmtTime(state.progress * state.duration)
    if (totalTimeEl) totalTimeEl.textContent = fmtTime(state.duration)
  }

  let lastTrack: MusicTrack | null = music.currentTrack
  renderBody()
  // 保存退订句柄，页面 cleanup 时退订（此前订阅永不退订，跨路由泄漏）
  musicUnsub = musicStore.subscribe(() => {
    const cur = music.currentTrack
    if (cur !== lastTrack) {
      lastTrack = cur
      renderBody()
    } else {
      updateDynamic()
    }
  })

  return container
}

/** 集中布局内的通知摘要（紧凑列表，最多显示 3 条） */
function buildCenteredNotifications(): HTMLElement {
  const container = document.createElement('div')
  container.className = 'lockscreen-centered-notify'

  const head = document.createElement('div')
  head.className = 'ls-notify-head'
  // 无真实数据源：仅在显式开启演示数据时展示示例通知，否则显示占位
  const notifs = isMockDataEnabled() ? demoNotifications() : []
  head.innerHTML =
    iconHTML('notifications') +
    '<span>' + t('lockscreen.notification') + '</span>' +
    '<span class="ls-notify-count">' + notifs.length + '</span>'
  container.appendChild(head)

  const list = document.createElement('div')
  list.className = 'ls-notify-list'

  if (notifs.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'ls-notify-empty'
    empty.textContent = t('lockscreen.dataSourceNotConfigured')
    empty.style.cssText = 'padding:var(--scloud-space-4);color:var(--md-sys-color-on-surface-variant);font-size:var(--scloud-text-sm)'
    list.appendChild(empty)
  }

  notifs.forEach((n) => {
    const item = document.createElement('md-list-item')
    item.setAttribute('type', 'button')

    const appIcon = createIcon(n.icon)
    appIcon.slot = 'start'
    appIcon.className += ' ls-notify-icon'
    item.appendChild(appIcon)

    const headline = document.createElement('div')
    headline.slot = 'headline'
    headline.className = 'ls-notify-headline'
    headline.innerHTML =
      '<div class="ls-notify-headline-row">' +
      '<span class="ls-notify-title">' + n.title + '</span>' +
      '<span class="ls-notify-time">' + n.time + '</span>' +
      '</div>' +
      '<div class="ls-notify-body">' + n.body + '</div>'
    item.appendChild(headline)
    list.appendChild(item)
  })

  container.appendChild(list)
  return container
}

/** 封面 ObjectURL 缓存 — 下次渲染前 revoke 旧 URL，避免 Blob 内存累积 */
const coverUrlCache = new WeakMap<HTMLElement, string>()

/** 异步加载音乐封面缩略图，失败回退默认图标 */
function loadMusicCover(el: HTMLElement, path: string): void {
  filesApi.thumbnail(path, 144).then((blob) => {
    if (!el.isConnected) return
    // 占位图（1x1 PNG）通常 < 100 字节，忽略
    if (blob.size <= 100) return
    const prevUrl = coverUrlCache.get(el)
    if (prevUrl) URL.revokeObjectURL(prevUrl)
    const url = URL.createObjectURL(blob)
    coverUrlCache.set(el, url)
    el.replaceChildren()
    el.style.background = `url('${url}') center/cover no-repeat`
  }).catch(() => { /* 无封面，保持默认图标 */ })
}
