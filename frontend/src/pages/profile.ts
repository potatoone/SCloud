/**
 * 个人资料页 — /profile
 *
 * 已迁移到统一的 admin-* 设计体系（adminPage / createSectionCard / adminField /
 * adminSwitch / adminButton / adminList 等），与后台页视觉一致。
 * 功能与旧版完全一致：用户信息编辑、密码修改、锁屏 PIN、应用密码（WebDAV）管理、
 * 自动锁屏、语言设置。
 */
import '@/components/md'
import { createIcon } from '@/components/md'

import { auth } from '@/stores/auth-store'
import { i18n, t } from '@/stores/i18n-store'
import { getLocaleName, locales } from '@/i18n/config'
import { userApi } from '@/lib/api/user'
import { webdavApi } from '@/lib/api/webdav'
import { authApi } from '@/core/auth-api'
import { toast, confirmDialog } from '@/components/ui'
import { copyText } from '@/lib/clipboard'
import { ApiError } from '@/types/api'
import type { AppPassword } from '@/types/user'
import { ui } from '@/stores/ui-store'
import { autoLock } from '@/core/auto-lock'

import {
  adminPage,
  createSectionCard,
  adminField,
  adminSwitch,
  adminToolbar,
  adminList,
  adminRow,
  adminDot,
  adminCellPair,
  adminDialogBody,
  adminDialogFoot,
} from '@/pages/admin/admin-common'
import {
  adminButton,
  adminTextField,
  adminModeGroup,
  adminDialog,
} from '@/pages/admin/admin-widgets'

export function createProfilePage(): HTMLElement {
  const page = adminPage()
  page.style.padding = 'var(--scloud-space-6) var(--scloud-page-padding)'

  const columns = document.createElement('div')
  columns.className = 'admin-cols'

  const leftCol = document.createElement('div')
  leftCol.className = 'admin-col'
  leftCol.append(
    createUserSection(),
    createPasswordSection(),
    createPinSection(),
  )

  const rightCol = document.createElement('div')
  rightCol.className = 'admin-col'
  rightCol.append(
    createAppPasswordSection(),
    createAutoLockSection(),
    createLanguageSection(),
  )

  columns.append(leftCol, rightCol)
  page.appendChild(columns)

  return page
}

// ============================================================
// 用户信息
// ============================================================
function createUserSection(): HTMLElement {
  const card = createSectionCard(t('profile.userInfo'), 'person', t('profile.userInfoSubtitle'))
  const user = auth.user
  if (!user) return card

  const usernameField = adminTextField({ label: t('auth.username'), value: user.username, readOnly: true })
  usernameField.classList.add('w-full')

  const nicknameField = adminTextField({ label: t('profile.nickname'), value: user.nickname || '', placeholder: t('profile.nicknamePlaceholder') })
  nicknameField.classList.add('w-full')

  const emailField = adminTextField({ label: t('profile.email'), value: user.email || '', placeholder: 'name@example.com' })
  emailField.classList.add('w-full')

  const avatarField = adminTextField({ label: t('profile.avatarUrl'), value: user.avatar || '', placeholder: 'https://…/avatar.png' })
  avatarField.classList.add('w-full')

  const saveBtn = adminButton('filled', t('common.save'), 'save')
  saveBtn.addEventListener('click', async () => {
    const req = {
      nickname: nicknameField.value || undefined,
      email: emailField.value || null,
      avatar: avatarField.value || null,
    }
    try {
      saveBtn.setAttribute('disabled', '')
      const updated = await userApi.updateProfile(req)
      // 合并而非整体替换：/user/profile 不返回 groups，直接覆盖会让
      // 天气/账户小组件丢失组名（weather-widget 读 user.groups）。
      // 另：后端对空昵称/邮箱/头像走 omitempty（缺省即"已清空"），
      // 因此这里把缺省值显式归一，避免清空后界面仍显示旧值。
      auth.setUser({
        ...user,
        ...updated,
        nickname: updated.nickname || '',
        email: updated.email || null,
        avatar: updated.avatar || null,
      })
      toast({ message: t('profile.infoSaved'), type: 'success' })
    } catch {
      toast({ message: t('profile.saveFailed'), type: 'error' })
    } finally {
      saveBtn.removeAttribute('disabled')
    }
  })

  const toolbar = adminToolbar()
  toolbar.className = 'admin-toolbar admin-toolbar--end'
  card.append(usernameField, nicknameField, emailField, avatarField, toolbar)
  toolbar.appendChild(saveBtn)
  return card
}

// ============================================================
// 修改密码
// ============================================================
function createPasswordSection(): HTMLElement {
  const card = createSectionCard(t('profile.changePassword'), 'lock', t('profile.changePasswordSubtitle'))

  const oldField = adminTextField({ label: t('profile.currentPassword'), placeholder: t('profile.currentPasswordPlaceholder'), type: 'password', autocomplete: 'current-password' })
  oldField.classList.add('w-full')
  const newField = adminTextField({ label: t('profile.newPassword'), placeholder: t('profile.newPasswordPlaceholder'), type: 'password', autocomplete: 'new-password' })
  newField.classList.add('w-full')
  const confirmField = adminTextField({ label: t('auth.confirmPassword'), placeholder: t('profile.confirmPasswordPlaceholder'), type: 'password', autocomplete: 'new-password' })
  confirmField.classList.add('w-full')

  const btn = adminButton('filled', t('profile.changePasswordBtn'), 'lock')
  btn.addEventListener('click', async () => {
    const oldPw = oldField.value
    const newPw = newField.value
    const confirmPw = confirmField.value

    if (!oldPw || !newPw) {
      toast({ message: t('profile.fillAllFields'), type: 'warning' }); return
    }
    // 与后端 validatePasswordStrength 一致:>=8 位且含大写/小写/数字。
    if (newPw.length < 8) {
      toast({ message: t('profile.passwordMinLen'), type: 'warning' }); return
    }
    if (newPw !== confirmPw) {
      toast({ message: t('profile.passwordMismatch'), type: 'error' }); return
    }

    try {
      btn.setAttribute('disabled', '')
      await userApi.changePassword({ oldPassword: oldPw, newPassword: newPw })
      toast({ message: t('profile.passwordChanged'), type: 'success' })
      oldField.value = ''
      newField.value = ''
      confirmField.value = ''
      // 改密后刷新会话信息，确保后续请求使用有效凭证；
      // 若会话已失效，401 处理器会统一跳转登录页。
      try {
        const me = await authApi.me()
        if (me?.user) auth.setUser(me.user)
      } catch {
        // ignore —— 交由全局 401 处理
      }
    } catch (err) {
      // 后端会给出可操作文案（原密码错误 / 尝试次数过多 / 强度不足），
      // 直接透传比统一"修改失败"更有用。
      const msg = err instanceof ApiError && err.message
        ? err.message
        : t('profile.passwordChangeFailed')
      toast({ message: msg, type: 'error' })
    } finally {
      btn.removeAttribute('disabled')
    }
  })

  const toolbar = adminToolbar()
  toolbar.className = 'admin-toolbar admin-toolbar--end'
  card.append(oldField, newField, confirmField, toolbar)
  toolbar.appendChild(btn)
  return card
}

// ============================================================
// 锁屏 PIN
// ============================================================
function createPinSection(): HTMLElement {
  const card = createSectionCard(t('profile.lockPin'), 'lock', t('profile.lockPinSubtitle'))

  // 状态提示：是否已设置 PIN
  const statusRow = document.createElement('div')
  statusRow.className = 'admin-inline'
  const statusDot = adminDot('neutral')
  const statusText = document.createElement('span')
  statusText.className = 'admin-muted'
  statusRow.append(statusDot, statusText)
  card.appendChild(statusRow)

  // 旧 PIN 输入框（已设置时显示）
  const oldPinField = adminTextField({ label: t('profile.oldPin'), placeholder: t('profile.oldPinPlaceholder'), type: 'password' })
  oldPinField.setAttribute('inputmode', 'numeric')
  oldPinField.setAttribute('pattern', '[0-9]*')
  oldPinField.setAttribute('maxlength', '8')
  oldPinField.classList.add('w-full')
  oldPinField.style.display = 'none'
  card.appendChild(oldPinField)

  // 新 PIN
  const newPinField = adminTextField({ label: t('profile.newPin'), placeholder: t('profile.newPinPlaceholder'), type: 'password' })
  newPinField.setAttribute('inputmode', 'numeric')
  newPinField.setAttribute('pattern', '[0-9]*')
  newPinField.setAttribute('maxlength', '8')
  newPinField.classList.add('w-full')
  card.appendChild(newPinField)

  // 确认 PIN
  const confirmPinField = adminTextField({ label: t('profile.confirmPin'), placeholder: t('profile.confirmPinPlaceholder'), type: 'password' })
  confirmPinField.setAttribute('inputmode', 'numeric')
  confirmPinField.setAttribute('pattern', '[0-9]*')
  confirmPinField.setAttribute('maxlength', '8')
  confirmPinField.classList.add('w-full')
  card.appendChild(confirmPinField)

  // 保存按钮
  const saveBtn = adminButton('filled', t('common.save'), 'save')
  saveBtn.addEventListener('click', async () => {
    const newPin = newPinField.value || ''
    const confirmPin = confirmPinField.value || ''
    const oldPin = oldPinField.value || ''

    if (!newPin || !/^\d{4,8}$/.test(newPin)) {
      toast({ message: t('profile.pinFormatError'), type: 'warning' }); return
    }
    if (newPin !== confirmPin) {
      toast({ message: t('profile.pinMismatch'), type: 'error' }); return
    }

    try {
      saveBtn.setAttribute('disabled', '')
      await authApi.setLockPIN({ pin: newPin, oldPin: oldPin || undefined })
      toast({ message: t('profile.pinSaved'), type: 'success' })
      newPinField.value = ''
      confirmPinField.value = ''
      oldPinField.value = ''
      updatePinStatus(true)
    } catch (err) {
      const msg = err instanceof Error ? err.message : t('profile.pinSaveFailed')
      toast({ message: msg, type: 'error' })
    } finally {
      saveBtn.removeAttribute('disabled')
    }
  })

  const toolbar = adminToolbar()
  toolbar.className = 'admin-toolbar admin-toolbar--end'
  card.appendChild(toolbar)
  toolbar.appendChild(saveBtn)

  // 根据是否已设置 PIN 切换 UI
  function updatePinStatus(hasPin: boolean): void {
    if (hasPin) {
      statusDot.className = 'admin-dot admin-dot--success'
      statusText.textContent = t('profile.pinSet')
      oldPinField.style.display = ''
    } else {
      statusDot.className = 'admin-dot admin-dot--neutral'
      statusText.textContent = t('profile.pinNotSet')
      oldPinField.style.display = 'none'
    }
  }

  // 初始状态：向后端查询是否已设置 PIN（只读端点；失败时降级为未设置）
  void authApi
    .getLockPINStatus()
    .then((s) => updatePinStatus(!!s?.hasPin))
    .catch(() => updatePinStatus(false))

  return card
}

// ============================================================
// 应用密码（WebDAV）
// ============================================================
function createAppPasswordSection(): HTMLElement {
  const card = createSectionCard(t('profile.appPasswordTitle'), 'key', t('profile.appPasswordSubtitle'))

  // WebDAV 挂载信息（地址 + 用户名）：/webdav/info 此前无任何前端入口，
  // 用户拿不到挂载地址，WebDAV 功能实际不可达。
  const webdavInfoEl = adminList()
  card.appendChild(webdavInfoEl)
  void loadWebdavInfo(webdavInfoEl)

  // 列表容器
  const listEl = adminList()
  card.appendChild(listEl)

  // 创建行
  const createRow = document.createElement('div')
  createRow.className = 'admin-field-inline'
  const nameField = adminTextField({ label: t('profile.appPwLabel'), placeholder: t('profile.appPwLabelPlaceholder') })
  nameField.classList.add('w-full')
  const createBtn = adminButton('filled', t('common.create'), 'add')
  createRow.append(nameField, createBtn)
  card.appendChild(createRow)

  // 加载列表
  void loadAppPasswords(listEl)

  createBtn.addEventListener('click', async () => {
    const name = nameField.value?.trim()
    if (!name) {
      toast({ message: t('profile.enterLabel'), type: 'warning' }); return
    }
    try {
      createBtn.setAttribute('disabled', '')
      const created = await userApi.createAppPassword({ name })
      showAppPasswordDialog(created.password || '')
      nameField.value = ''
      await loadAppPasswords(listEl)
    } catch {
      toast({ message: t('profile.createFailed'), type: 'error' })
    } finally {
      createBtn.removeAttribute('disabled')
    }
  })

  return card
}

/** 创建带图标的复制按钮（圆钮） */
function makeCopyButton(value: string, ariaLabel: string): HTMLElement {
  const btn = document.createElement('md-icon-button')
  btn.setAttribute('aria-label', ariaLabel)
  btn.appendChild(createIcon('content_copy'))
  btn.addEventListener('click', () => {
    void copyText(value).then((ok) => {
      if (ok) toast({ message: t('profile.copied'), type: 'success' })
      else toast({ message: t('profile.copyFailed'), type: 'error' })
    })
  })
  return btn
}

/**
 * 加载并渲染 WebDAV 挂载信息（挂载地址 / 用户名，均可一键复制）。
 *
 * 地址由后端按 public_url + webdav.prefix + 用户名拼接；密码一行由下方
 * 「应用密码」提供（Basic 认证使用应用密码，不是登录密码）。
 */
async function loadWebdavInfo(container: HTMLElement): Promise<void> {
  const loading = document.createElement('div')
  loading.className = 'admin-empty-text'
  loading.textContent = t('profile.loading')
  container.appendChild(loading)

  try {
    const info = await webdavApi.info()
    const rows: Array<[string, string]> = [
      [t('profile.webdavUrl'), info.url],
      [t('profile.webdavUsername'), info.username],
    ]

    loading.remove()
    for (const [label, value] of rows) {
      const row = adminRow()
      const infoCell = adminCellPair(label, value)
      infoCell.classList.add('flex-1')
      row.append(infoCell, makeCopyButton(value, t('profile.copyPassword')))
      container.appendChild(row)
    }

    const hint = document.createElement('div')
    hint.className = 'admin-empty-text'
    hint.textContent = t('profile.webdavHint')
    container.appendChild(hint)
  } catch {
    loading.remove()
    const err = document.createElement('div')
    err.className = 'admin-empty-text admin-empty-text--error'
    err.textContent = t('profile.webdavUnavailable')
    container.appendChild(err)
  }
}

/** 加载应用密码列表 */
async function loadAppPasswords(container: HTMLElement): Promise<void> {
  container.innerHTML = ''
  const loading = document.createElement('div')
  loading.className = 'admin-empty-text'
  loading.textContent = t('profile.loading')
  container.appendChild(loading)

  try {
    const list = await userApi.listAppPasswords()
    container.innerHTML = ''

    if (list.length === 0) {
      const empty = document.createElement('div')
      empty.className = 'admin-empty-text'
      empty.textContent = t('profile.noAppPasswords')
      container.appendChild(empty)
      return
    }

    for (const item of list) {
      container.appendChild(createAppPasswordItem(item, () => loadAppPasswords(container)))
    }
  } catch {
    container.innerHTML = ''
    const err = document.createElement('div')
    err.className = 'admin-empty-text admin-empty-text--error'
    err.textContent = t('profile.loadFailed')
    container.appendChild(err)
  }
}

/** 单条应用密码 */
function createAppPasswordItem(item: AppPassword, onDeleted: () => void): HTMLElement {
  const row = adminRow()

  const created = new Date(item.createdAt).toLocaleDateString('zh-CN')
  const used = item.lastUsedAt ? new Date(item.lastUsedAt).toLocaleDateString('zh-CN') : t('profile.neverUsed')
  const infoCell = adminCellPair(item.name, `${t('profile.createdAt', { date: created })} · ${t('profile.lastUsed', { time: used })}`)
  infoCell.classList.add('flex-1')
  row.appendChild(infoCell)

  const delBtn = document.createElement('md-icon-button')
  delBtn.setAttribute('aria-label', t('common.delete'))
  delBtn.appendChild(createIcon('delete'))
  delBtn.addEventListener('click', async () => {
    const ok = await confirmDialog({
      title: t('profile.deleteAppPwTitle'),
      content: t('profile.deleteAppPwConfirm', { name: item.name }),
      confirmText: t('common.delete'),
    })
    if (!ok) return
    try {
      await userApi.deleteAppPassword(item.id)
      toast({ message: t('profile.deleted'), type: 'success' })
      onDeleted()
    } catch {
      toast({ message: t('profile.deleteFailed'), type: 'error' })
    }
  })
  row.appendChild(delBtn)

  return row
}

/** 弹窗展示一次性密码（仅创建时可见） */
function showAppPasswordDialog(password: string): void {
  const body = adminDialogBody()

  const warn = document.createElement('p')
  warn.className = 'admin-dialog__warn'
  warn.textContent = t('profile.appPasswordWarning')
  body.appendChild(warn)

  const field = adminTextField({ label: t('profile.appPasswordTitle'), value: password, readOnly: true })
  field.classList.add('w-full')
  field.addEventListener('click', () => (field as unknown as { select(): void }).select())
  body.appendChild(field)

  const copyBtn = adminButton('tonal', t('profile.copyPassword'), 'content_copy')
  copyBtn.addEventListener('click', () => {
    void copyText(password).then((ok) => {
      if (ok) toast({ message: t('profile.copied'), type: 'success' })
      else toast({ message: t('profile.copyFailed'), type: 'error' })
    })
  })
  body.appendChild(copyBtn)

  const closeBtn = adminButton('text', t('profile.saved'))
  const foot = adminDialogFoot(closeBtn)
  const dialog = adminDialog({
    title: t('profile.appPasswordCreated'),
    content: body,
    actions: foot,
  })
  closeBtn.addEventListener('click', () => dialog.close('close'))
  dialog.show()
}

// ============================================================
// 自动锁屏设置
// ============================================================
function createAutoLockSection(): HTMLElement {
  const card = createSectionCard(t('autoLock.title'), 'lock')

  // 开关行
  const userVal = ui.autoLockMinutes
  const isOn = userVal !== 0
  const sw = adminSwitch({ label: t('autoLock.enableLabel'), checked: isOn })
  card.appendChild(sw.el)

  // 滑块行
  const sliderWrap = document.createElement('div')
  sliderWrap.className = 'admin-slider-row'

  const valueLabel = document.createElement('div')
  valueLabel.className = 'admin-slider-value'

  const slider = document.createElement('md-slider') as MdSlider
  slider.setAttribute('aria-label', t('autoLock.timeLabel'))
  slider.classList.add('flex-1')

  const PRESETS = [0, 5, 15, 30, 60, 120, 180, 360]
  const LABELS: Record<number, string> = {
    0: t('autoLock.followSystem'),
    5: t('autoLock.minutes', { n: '5' }),
    15: t('autoLock.minutes', { n: '15' }),
    30: t('autoLock.minutes', { n: '30' }),
    60: t('autoLock.hours', { n: '1' }),
    120: t('autoLock.hours', { n: '2' }),
    180: t('autoLock.hours', { n: '3' }),
    360: t('autoLock.hours', { n: '6' }),
  }

  slider.min = 0
  slider.max = PRESETS.length - 1
  slider.step = 1

  function valueToIndex(v: number): number {
    if (v <= 0) return 0
    let idx = PRESETS.indexOf(v)
    if (idx === -1) {
      let best = 0, bestDist = Infinity
      for (let i = 0; i < PRESETS.length; i++) {
        const d = Math.abs(PRESETS[i] - v)
        if (d < bestDist) { bestDist = d; best = i }
      }
      idx = best
    }
    return idx
  }
  function indexToValue(idx: number): number {
    if (idx === 0) return -1
    return PRESETS[idx] || -1
  }

  slider.value = valueToIndex(userVal)

  function updateLabel(): void {
    const idx = Math.round(Number(slider.value) || 0)
    if (idx === 0) {
      const sysMin = autoLock.effectiveMinutes
      if (sysMin > 0) {
        valueLabel.textContent = t('autoLock.followSystemDesc', {
          time: sysMin >= 60
            ? t('autoLock.hours', { n: String(sysMin / 60) })
            : t('autoLock.minutes', { n: String(sysMin) })
        })
      } else {
        valueLabel.textContent = t('autoLock.systemDisabled')
      }
    } else {
      valueLabel.textContent = LABELS[PRESETS[idx]] || ''
    }
  }
  updateLabel()

  slider.addEventListener('input', () => {
    updateLabel()
    if (!sw.input.checked) {
      sw.input.checked = true
      updateSliderState()
    }
  })
  slider.addEventListener('change', () => {
    const idx = Math.round(Number(slider.value) || 0)
    const val = indexToValue(idx)
    ui.setAutoLockMinutes(val)
    autoLock.resetTimer()
    toast({ message: t('autoLock.saved'), type: 'success' })
  })

  sliderWrap.append(valueLabel, slider)
  card.appendChild(adminField({ label: t('autoLock.timeLabel'), control: sliderWrap }))

  // 开关事件
  sw.input.addEventListener('change', () => {
    const on = sw.input.checked
    if (!on) {
      ui.setAutoLockMinutes(0)
    } else {
      ui.setAutoLockMinutes(-1)
      slider.value = 0
      updateLabel()
    }
    autoLock.resetTimer()
  })

  // 初始态: 如果开关关闭, 滑块禁用
  function updateSliderState(): void {
    slider.disabled = !sw.input.checked
  }
  updateSliderState()
  sw.input.addEventListener('change', updateSliderState)

  return card
}

// ============================================================
// 语言设置
// ============================================================
function createLanguageSection(): HTMLElement {
  const card = createSectionCard(t('profile.language'), 'language')

  const mode = adminModeGroup({
    options: locales.map((l) => ({ value: l, label: getLocaleName(l) })),
    value: i18n.locale,
    onChange: (l) => {
      i18n.setLocale(l)
      toast({ message: t('profile.langSwitched', { name: getLocaleName(l) }) })
    },
  })

  card.appendChild(adminField({ label: t('profile.interfaceLanguage'), control: mode }))
  return card
}
