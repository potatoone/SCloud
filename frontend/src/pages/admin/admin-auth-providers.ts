/**
 * 管理后台 — 认证提供商 DB 管理（OAuth / 邮件 / 短信）
 *
 * 结构：三个区块（OAuth / 邮件 / 短信），每个区块内是"快速添加工具栏 + 行列表 + 添加按钮"。
 * 上一版这里自建了一份 createSectionHeader（复制了 admin-common 的头部逻辑），
 * 并且不套卡片、用分隔线做区块间隔 —— 现在统一用 createSectionCard。
 */
import { createIcon } from '@/components/md'
import { adminButton, adminTextField, adminSelect, adminLoading, adminConfirmDialog, adminDialog } from './admin-widgets'
import { authProvidersApi, type AuthProvider } from '@/lib/api/auth-providers'
import { createEmptyState, toast } from '@/components/ui'
import {
  adminPage,
  createSectionCard,
  adminToolbar,
  adminList,
  adminRow,
  adminChip,
  adminField,
  adminSwitch,
  adminDialogBody,
  adminDialogFoot,
  getSwitchValue,
  adminTextFieldValue,
} from './admin-common'
import { t } from '@/stores/i18n-store'
import { errMessage } from '@/lib/utils'

// ---- OAuth 预设模板 ----
interface OAuthPreset {
  name: string
  icon: string
  config: Record<string, unknown>
}

const OAUTH_PRESETS: OAuthPreset[] = [
  {
    name: 'GitHub',
    icon: 'code',
    config: {
      clientId: '',
      clientSecret: '',
      redirectUri: '',
      authUrl: 'https://github.com/login/oauth/authorize',
      tokenUrl: 'https://github.com/login/oauth/access_token',
      userInfoUrl: 'https://api.github.com/user',
      mapField: 'sub',
      scopes: ['read:user', 'user:email'],
    },
  },
  {
    name: 'Google',
    icon: 'public',
    config: {
      clientId: '',
      clientSecret: '',
      redirectUri: '',
      authUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
      tokenUrl: 'https://oauth2.googleapis.com/token',
      userInfoUrl: 'https://openidconnect.googleapis.com/v1/userinfo',
      mapField: 'sub',
      scopes: ['openid', 'email', 'profile'],
    },
  },
  {
    name: 'GitLab',
    icon: 'merge',
    config: {
      clientId: '',
      clientSecret: '',
      redirectUri: '',
      authUrl: 'https://gitlab.com/oauth/authorize',
      tokenUrl: 'https://gitlab.com/oauth/token',
      userInfoUrl: 'https://gitlab.com/api/v4/user',
      mapField: 'sub',
      scopes: ['read_user'],
    },
  },
  {
    name: 'OIDC',
    icon: 'login',
    config: {
      clientId: '',
      clientSecret: '',
      redirectUri: '',
      authUrl: '',
      tokenUrl: '',
      userInfoUrl: '',
      mapField: 'sub',
      scopes: ['openid', 'email', 'profile'],
    },
  },
]

// ---- 字段定义 ----
interface FieldDef {
  key: string
  label: string
  placeholder?: string
  secret?: boolean
  type?: 'text' | 'number' | 'select' | 'switch'
  options?: { value: string; label: string }[]
  fullWidth?: boolean
  required?: boolean
}

function getOAuthFields(): FieldDef[] {
  return [
    { key: 'name', label: t('admin.authProvidersDB.fieldName'), placeholder: 'GitHub', required: true },
    { key: 'clientId', label: t('admin.authProvidersDB.clientId'), placeholder: 'Ov23liE8...' },
    { key: 'clientSecret', label: t('admin.authProvidersDB.clientSecret'), placeholder: t('admin.authProvidersDB.clientSecretPlaceholder'), secret: true },
    { key: 'redirectUri', label: t('admin.authProvidersDB.redirectUri'), placeholder: 'http://localhost:8080/api/v1/auth/oauth/github/callback', fullWidth: true },
    { key: 'authUrl', label: t('admin.authProvidersDB.authUrl'), placeholder: 'https://github.com/login/oauth/authorize', fullWidth: true },
    { key: 'tokenUrl', label: t('admin.authProvidersDB.tokenUrl'), placeholder: 'https://github.com/login/oauth/access_token', fullWidth: true },
    { key: 'userInfoUrl', label: t('admin.authProvidersDB.userInfoUrl'), placeholder: 'https://api.github.com/user', fullWidth: true },
    {
      key: 'mapField', label: t('admin.authProvidersDB.mapField'), placeholder: 'sub',
      type: 'select',
      options: [
        { value: 'sub', label: t('admin.authProvidersDB.mapFieldSubRecommended') },
        { value: 'email', label: 'email' },
        { value: 'username', label: 'username' },
        { value: 'phone', label: 'phone' },
      ],
    },
    { key: 'scopes', label: t('admin.authProvidersDB.scopes'), placeholder: 'read:user, user:email', fullWidth: true },
  ]
}

function getEmailFields(): FieldDef[] {
  return [
    { key: 'name', label: t('admin.authProvidersDB.fieldName'), placeholder: 'Gmail SMTP', required: true },
    { key: 'smtpHost', label: t('admin.authProvidersDB.smtpHost'), placeholder: 'smtp.gmail.com' },
    { key: 'smtpPort', label: t('admin.authProvidersDB.smtpPort'), placeholder: '465', type: 'number' },
    { key: 'smtpUser', label: t('admin.authProvidersDB.smtpUser'), placeholder: 'noreply@scloud.local' },
    { key: 'smtpPassword', label: t('admin.authProvidersDB.smtpPassword'), placeholder: t('admin.authProvidersDB.smtpPasswordPlaceholder'), secret: true },
    { key: 'smtpFrom', label: t('admin.authProvidersDB.fromAddress'), placeholder: 'noreply@scloud.local' },
    { key: 'senderName', label: t('admin.authProvidersDB.senderName'), placeholder: 'SCloud' },
    { key: 'smtpTLS', label: 'STARTTLS', type: 'switch' },
    { key: 'smtpSSL', label: 'SSL', type: 'switch' },
  ]
}

function getSMSFields(): FieldDef[] {
  return [
    { key: 'name', label: t('admin.authProvidersDB.fieldName'), placeholder: t('admin.authProvidersDB.smsNamePlaceholder'), required: true },
    {
      key: 'provider', label: t('admin.authProvidersDB.smsProvider'), type: 'select',
      options: [
        { value: 'aliyun', label: t('admin.authProvidersDB.smsAliyun') },
        { value: 'tencent', label: t('admin.authProvidersDB.smsTencent') },
        { value: 'huawei', label: t('admin.authProvidersDB.smsHuawei') },
      ],
    },
    { key: 'accessKey', label: t('admin.authProvidersDB.accessKey'), placeholder: 'LTAI5t...' },
    { key: 'secretKey', label: t('admin.authProvidersDB.secretKey'), placeholder: t('admin.authProvidersDB.secretKeyPlaceholder'), secret: true },
    { key: 'signName', label: t('admin.authProvidersDB.signName'), placeholder: 'SCloud' },
    { key: 'templateCode', label: t('admin.authProvidersDB.templateCode'), placeholder: 'SMS_123456789' },
    { key: 'region', label: t('admin.authProvidersDB.region'), placeholder: 'cn-hangzhou' },
    { key: 'testPhone', label: t('admin.authProvidersDB.testPhone'), placeholder: t('admin.authProvidersDB.testPhonePlaceholder') },
  ]
}

function getFieldsByType(type: string): FieldDef[] {
  if (type === 'oauth') return getOAuthFields()
  if (type === 'email') return getEmailFields()
  return getSMSFields()
}

// ---- 类型图标 ----
function getProviderIcon(type: string): string {
  if (type === 'oauth') return 'key'
  if (type === 'email') return 'mail'
  return 'sms'
}

// ---- 主渲染函数 ----
export async function renderAuthProvidersDB(container: HTMLElement): Promise<void> {
  container.appendChild(adminLoading())
  try {
    const providers = await authProvidersApi.list()
    container.innerHTML = ''

    const page = adminPage()

    page.appendChild(createOAuthSection(providers.filter((p) => p.type === 'oauth'), container))
    page.appendChild(createEmailSection(providers.filter((p) => p.type === 'email'), container))
    page.appendChild(createSMSSection(providers.filter((p) => p.type === 'sms'), container))

    container.appendChild(page)
  } catch {
    container.innerHTML = ''
    container.appendChild(createEmptyState(t('admin.loadFailed'), 'error_outline'))
  }
}

function createOAuthSection(list: AuthProvider[], container: HTMLElement): HTMLElement {
  const card = createSectionCard(t('admin.authProvidersDB.oauthTitle'), 'key', t('admin.authProvidersDB.oauthSubtitle'))

  // 快速添加预设
  const presetBar = adminToolbar()
  const presetLabel = document.createElement('span')
  presetLabel.className = 'admin-text-label'
  presetLabel.textContent = t('admin.authProvidersDB.quickAdd')
  presetBar.appendChild(presetLabel)

  for (const preset of OAUTH_PRESETS) {
    const btn = adminButton('outlined', preset.name, preset.icon)
    btn.addEventListener('click', () => showProviderDialog(container, 'oauth', preset))
    presetBar.appendChild(btn)
  }
  card.appendChild(presetBar)

  appendProviderList(card, list, container, t('admin.authProvidersDB.noOAuth'), 'key_off')

  const addBtn = adminButton('tonal', t('admin.authProvidersDB.customOAuth'), 'add_circle')
  addBtn.addEventListener('click', () => showProviderDialog(container, 'oauth'))
  card.appendChild(addBtn)

  return card
}

function createEmailSection(list: AuthProvider[], container: HTMLElement): HTMLElement {
  const card = createSectionCard(t('admin.authProvidersDB.emailTitle'), 'mail', t('admin.authProvidersDB.emailSubtitle'))
  appendProviderList(card, list, container, t('admin.authProvidersDB.noEmail'), 'mail_outline')

  const addBtn = adminButton('tonal', t('admin.authProvidersDB.addEmail'), 'add_circle')
  addBtn.addEventListener('click', () => showProviderDialog(container, 'email'))
  card.appendChild(addBtn)

  return card
}

function createSMSSection(list: AuthProvider[], container: HTMLElement): HTMLElement {
  const card = createSectionCard(t('admin.authProvidersDB.smsTitle'), 'sms', t('admin.authProvidersDB.smsSubtitle'))
  appendProviderList(card, list, container, t('admin.authProvidersDB.noSms'), 'sms_failed')

  const addBtn = adminButton('tonal', t('admin.authProvidersDB.addSms'), 'add_circle')
  addBtn.addEventListener('click', () => showProviderDialog(container, 'sms'))
  card.appendChild(addBtn)

  return card
}

/** 列表为空时给空状态，否则给行列表 —— 三个区块共用，避免各写一遍分支 */
function appendProviderList(
  card: HTMLElement,
  list: AuthProvider[],
  container: HTMLElement,
  emptyText: string,
  emptyIcon: string,
): void {
  if (list.length === 0) {
    card.appendChild(createEmptyState(emptyText, emptyIcon))
    return
  }
  const wrap = adminList()
  for (const p of list) wrap.appendChild(createProviderRow(p, container))
  card.appendChild(wrap)
}

/**
 * 判断配置键是否为凭据类(不得明文展示)。
 *
 * 用后缀匹配而非固定黑名单:固定黑名单会随字段新增而失效 —— 短信通道的
 * accessKey 就是这样漏掉的(同为长期有效凭据的 clientSecret 却被正确遮蔽)。
 * 覆盖 Secret / Key / Password / Token / Credential,以及服务端加密列 `_enc`。
 */
function isSensitiveConfigKey(key: string): boolean {
  const lower = key.toLowerCase()
  if (lower.endsWith('_enc')) return true
  return ['secret', 'key', 'password', 'token', 'credential'].some((suffix) => lower.endsWith(suffix))
}

// ---- 提供商行 ----
function createProviderRow(p: AuthProvider, container: HTMLElement): HTMLElement {
  const row = adminRow()
  row.setAttribute('data-provider-id', p.id)

  const main = document.createElement('div')
  main.className = 'admin-row__main'

  const title = document.createElement('div')
  title.className = 'admin-row__title'

  const typeIcon = createIcon(getProviderIcon(p.type))
  typeIcon.classList.add('admin-icon-inline')
  title.appendChild(typeIcon)

  const nameEl = document.createElement('span')
  nameEl.textContent = p.name
  title.appendChild(nameEl)

  // 状态语义统一：启用 = primary，停用 = neutral，凭据已配置 = accent
  title.appendChild(adminChip(
    p.enabled ? t('admin.authProvidersDB.enable') : t('admin.authProvidersDB.disable'),
    p.enabled ? 'primary' : 'neutral',
  ))
  if (p.hasSecret) {
    title.appendChild(adminChip(t('admin.authProvidersDB.credentialConfigured'), 'accent'))
  }
  main.appendChild(title)

  // ---- 配置摘要 ----
  // 凭据类字段一律不进摘要:它们与编辑弹窗里"已配置、留空不修改"的脱敏口径
  // 相反 —— 列表卡片上直接明文渲染等于把长期有效的访问凭据暴露给所有能看到
  // 该页面的人。判定规则见 isSensitiveConfigKey。
  const cfg = p.config || {}
  const parts: string[] = []

  for (const [k, v] of Object.entries(cfg)) {
    if (isSensitiveConfigKey(k)) continue
    if (typeof v === 'string' && v.length > 0) {
      parts.push(`${k}: ${v.length > 50 ? v.slice(0, 50) + '...' : v}`)
    } else if (typeof v === 'boolean') {
      parts.push(`${k}: ${v}`)
    } else if (Array.isArray(v) && v.length > 0) {
      parts.push(`${k}: ${v.join(', ')}`)
    }
  }
  const summary = document.createElement('div')
  summary.className = 'admin-text-meta'
  summary.textContent = parts.join('  |  ') || t('admin.authProvidersDB.noConfig')
  main.appendChild(summary)

  row.appendChild(main)

  // ---- 操作 ----
  const actions = document.createElement('div')
  actions.className = 'admin-row__actions'

  const toggleBtn = adminButton('text', p.enabled ? t('admin.authProvidersDB.disable') : t('admin.authProvidersDB.enable'), p.enabled ? 'block' : 'check_circle')
  toggleBtn.addEventListener('click', async () => {
    try {
      await authProvidersApi.update(p.id, { enabled: !p.enabled })
      renderAuthProvidersDB(container)
    } catch (e) {
      toast({ message: errMessage(e, t('admin.authProvidersDB.operationFailed')), type: 'error' })
    }
  })
  actions.appendChild(toggleBtn)

  const testBtn = adminButton('text', t('admin.authProvidersDB.test'), 'send')
  testBtn.addEventListener('click', async () => {
    try {
      const r = await authProvidersApi.test(p.id)
      toast({ message: r.message })
    } catch (e) {
      toast({ message: errMessage(e, t('admin.authProvidersDB.testFailed')), type: 'error' })
    }
  })
  actions.appendChild(testBtn)

  const editBtn = adminButton('text', t('admin.authProvidersDB.edit'), 'edit')
  editBtn.addEventListener('click', () => showProviderDialog(container, p.type, null, p))
  actions.appendChild(editBtn)

  const delBtn = adminButton('text', t('admin.authProvidersDB.delete'), 'delete')
  delBtn.classList.add('admin-btn-danger')
  delBtn.addEventListener('click', async () => {
    if (!await adminConfirmDialog({ title: t('admin.authProvidersDB.confirmDeleteTitle'), content: t('admin.authProvidersDB.confirmDeleteContent', { name: p.name }) })) return
    try {
      await authProvidersApi.remove(p.id)
      toast({ message: t('admin.authProvidersDB.deleted') })
      renderAuthProvidersDB(container)
    } catch (e) {
      toast({ message: errMessage(e, t('admin.authProvidersDB.deleteFailed')), type: 'error' })
    }
  })
  actions.appendChild(delBtn)

  row.appendChild(actions)
  return row
}

// ---- 创建/编辑对话框 ----
function showProviderDialog(
  container: HTMLElement,
  type: 'oauth' | 'email' | 'sms',
  preset?: OAuthPreset | null,
  existing?: AuthProvider,
): void {
  const isEdit = !!existing

  // 标题（图标 + 文字）
  const headline = document.createElement('div')
  headline.className = 'admin-dialog__head-title'
  const titleIcon = createIcon(getProviderIcon(type))
  titleIcon.classList.add('admin-icon-inline')
  headline.appendChild(titleIcon)
  const titleText = document.createElement('span')
  titleText.textContent = isEdit
    ? (type === 'oauth' ? t('admin.authProvidersDB.editOAuthProvider') : type === 'email' ? t('admin.authProvidersDB.editEmailProvider') : t('admin.authProvidersDB.editSmsProvider'))
    : preset
      ? t('admin.authProvidersDB.addPreset', { name: preset.name })
      : (type === 'oauth' ? t('admin.authProvidersDB.addOAuthProvider') : type === 'email' ? t('admin.authProvidersDB.addEmailProvider') : t('admin.authProvidersDB.addSmsProvider'))
  headline.appendChild(titleText)

  // 内容区（字段较多，滚动由 --scroll 统一提供）
  const content = adminDialogBody(true)

  const fieldDefs = getFieldsByType(type)
  const cfg = existing?.config || preset?.config || {}

  const grid = document.createElement('div')
  grid.className = 'admin-grid admin-grid--fixed'

  const fieldsMap: Map<string, HTMLElement> = new Map()

  for (const f of fieldDefs) {
    let wrapper: HTMLElement

    if (f.type === 'switch') {
      const currentValue = isEdit ? String(cfg[f.key] ?? '') : ''
      const sw = adminSwitch({ label: f.label, checked: currentValue === 'true' })
      fieldsMap.set(f.key, sw.input)
      wrapper = sw.el
    } else if (f.type === 'select') {
      const currentValue = isEdit ? String(cfg[f.key] ?? '') : String(preset?.config?.[f.key] ?? '')
      // value 同步设置即可：md-select 的 set value() 会把值记在 lastUserSetValue，
      // 待选项经 slotchange 就绪后再重放一次（组件内部有该回退），
      // 因此不需要 setTimeout 延时。
      const select = adminSelect({
        label: f.label,
        options: [
          { value: '', label: f.placeholder || t('admin.authProvidersDB.selectPlaceholder') },
          ...(f.options || []).map((o) => ({ value: o.value, label: o.label })),
        ],
        value: currentValue,
      })

      fieldsMap.set(f.key, select)
      wrapper = adminField({ control: select })
    } else {
      let val: string
      if (f.key === 'name') val = existing?.name || preset?.name || ''
      else if (f.key === 'scopes') val = Array.isArray(cfg[f.key]) ? (cfg[f.key] as string[]).join(', ') : ''
      else val = isEdit ? String(cfg[f.key] ?? '') : String(preset?.config?.[f.key] ?? '')

      const field = adminTextField({
        label: f.label + (f.required ? ' *' : ''),
        value: val,
        placeholder: f.secret ? (isEdit && existing?.hasSecret ? t('admin.authProvidersDB.secretEditHint') : f.placeholder) : f.placeholder,
        type: f.type === 'number' ? 'number' : 'text',
      })
      fieldsMap.set(f.key, field)
      wrapper = adminField({ control: field })
    }

    if (f.fullWidth) wrapper.classList.add('admin-grid__full')
    grid.appendChild(wrapper)
  }

  content.appendChild(grid)

  // 操作按钮
  const cancelBtn = adminButton('text', t('admin.authProvidersDB.cancel'))
  const saveBtn = adminButton('filled', isEdit ? t('admin.authProvidersDB.save') : t('admin.authProvidersDB.create'))
  const foot = adminDialogFoot(cancelBtn, saveBtn)

  const dialog = adminDialog({ title: headline, content, actions: foot })

  cancelBtn.addEventListener('click', () => dialog.close())

  saveBtn.addEventListener('click', async () => {
    // 收集表单数据
    const patch: Record<string, unknown> = {}
    let name = ''

    for (const f of fieldDefs) {
      const el = fieldsMap.get(f.key)
      if (!el) continue

      if (f.type === 'switch') {
        patch[f.key] = getSwitchValue(el)
      } else if (f.type === 'select') {
        const val = adminTextFieldValue(el)
        if (val) patch[f.key] = val
      } else {
        const val = adminTextFieldValue(el)
        if (f.secret && !val) continue  // 密钥留空不修改
        if (!val && !f.required) continue
        if (f.key === 'name') { name = val; continue }
        if (f.type === 'number') patch[f.key] = parseInt(val, 10) || 0
        else if (f.key === 'scopes') patch[f.key] = val.split(',').map((s: string) => s.trim()).filter(Boolean)
        else patch[f.key] = val
      }
    }

    if (!name && (!isEdit || name === '')) {
      // 编辑时也需要 name
      const nameEl = fieldsMap.get('name')
      name = nameEl ? adminTextFieldValue(nameEl) : ''
    }
    if (!name) {
      toast({ message: t('admin.authProvidersDB.nameRequired'), type: 'warning' })
      return
    }

    try {
      if (isEdit) {
        await authProvidersApi.update(existing!.id, { name, ...patch })
        toast({ message: t('admin.authProvidersDB.saved') })
      } else {
        await authProvidersApi.create({ type, name, enabled: false, config: patch })
        toast({ message: t('admin.authProvidersDB.created') })
      }
      dialog.close()
      renderAuthProvidersDB(container)
    } catch (e) {
      toast({ message: errMessage(e, (isEdit ? t('admin.authProvidersDB.saveFailed') : t('admin.authProvidersDB.createFailed'))), type: 'error' })
    }
  })

  dialog.show()
}
