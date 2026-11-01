/**
 * 管理后台 — 组织同步（LDAP / SCIM / API）
 *
 * 结构：同步状态 → 配置编辑 → 驱动详情（只读）。
 * 只读信息一律走 adminKV / adminKVBlock（textContent 渲染），
 * 不再拼 innerHTML + escapeHtml —— 少一层转义就少一处漏转义的机会。
 */
import { adminButton, adminTextField, adminSelect, adminLoading } from './admin-widgets'
import { adminApi, type OrgSyncConfig } from '@/lib/api/admin'
import { createEmptyState, toast } from '@/components/ui'
import { errMessage, formatDate } from '@/lib/utils'
import {
  adminPage,
  createSectionCard,
  adminToolbar,
  adminField,
  adminSwitch,
  adminKV,
  adminKVBlock,
  getSwitchValue,
  refreshPage,
} from './admin-common'
import { t } from '@/stores/i18n-store'

export async function renderOrgSync(container: HTMLElement): Promise<void> {
  container.appendChild(adminLoading())
  try {
    const [status, config] = await Promise.all([
      adminApi.getOrgSyncStatus(),
      adminApi.getOrgSyncConfig(),
    ])
    container.innerHTML = ''

    const page = adminPage()

    // ---- 同步状态 ----
    const statusCard = createSectionCard(t('admin.orgSync.statusTitle'), 'sync', t('admin.orgSync.statusSubtitle'))

    const lines = [
      `${t('common.status')}: ${status.running ? t('admin.orgSync.statusRunning') : t('admin.orgSync.statusIdle')}`,
      `${t('admin.orgSync.lastSync')}: ${formatDate(status.lastSyncAt)}`,
      t('admin.orgSync.changesAndErrors', { changes: String(status.changes), errors: String(status.errors) }),
    ]
    if (status.message) lines.push(status.message)
    statusCard.appendChild(adminKVBlock(lines))

    const syncBtn = adminButton('tonal', t('admin.orgSync.manualSync'), 'sync')
    syncBtn.addEventListener('click', async () => {
      try {
        const result = await adminApi.runOrgSync()
        toast({ message: result.message || t('admin.orgSync.syncTriggered') })
        refreshPage()
      } catch {
        toast({ message: t('admin.orgSync.syncFailed'), type: 'error' })
      }
    })
    statusCard.appendChild(syncBtn)

    page.appendChild(statusCard)

    // ---- 配置编辑 ----
    page.appendChild(createOrgSyncConfigCard(config))

    // ---- 驱动详情（只读） ----
    if (config.driver === 'ldap') {
      page.appendChild(createLDAPConfigCard(config))
    } else if (config.driver === 'scim') {
      page.appendChild(createSCIMConfigCard(config))
    } else if (config.driver === 'api') {
      page.appendChild(createAPIConfigCard(config))
    }

    container.appendChild(page)
  } catch {
    container.innerHTML = ''
    container.appendChild(createEmptyState(t('admin.loadFailed'), 'error_outline'))
  }
}

function createOrgSyncConfigCard(config: OrgSyncConfig): HTMLElement {
  const card = createSectionCard(t('admin.orgSync.configTitle'), 'settings', t('admin.orgSync.configSubtitle'))

  const form = document.createElement('div')
  form.className = 'admin-grid admin-grid--fixed'

  // 启用开关
  const enabledSwitch = adminSwitch({
    label: t('admin.orgSync.enableAutoSync'),
    checked: config.enabled,
  })

  // 驱动选择（标签由下方 adminField 提供，不给 select 设 label 属性）
  const driverSelect = adminSelect({
    options: [
      { value: 'ldap', label: t('admin.orgSync.driverLdap') },
      { value: 'scim', label: t('admin.orgSync.driverScim') },
      { value: 'api', label: t('admin.orgSync.driverApi') },
    ],
    value: config.driver,
  })

  // 同步间隔
  const intervalField = adminTextField({
    label: t('admin.orgSync.intervalLabel'),
    value: config.interval,
  })

  // 默认部门路径
  const deptPathField = adminTextField({
    label: t('admin.orgSync.deptPathLabel'),
    value: config.defaultDeptPath,
  })

  // 自动创建用户
  const autoCreateSwitch = adminSwitch({
    label: t('admin.orgSync.autoCreateUser'),
    checked: config.autoCreateUser,
  })

  // 默认角色
  const roleField = adminTextField({
    label: t('admin.orgSync.defaultRole'),
    value: config.defaultRole,
  })

  // 默认配额（后端存储字节，前端展示 GB）
  const quotaGb = config.defaultQuota === 0 ? 0 : +(config.defaultQuota / (1024 ** 3)).toFixed(2)
  const quotaField = adminTextField({
    label: t('admin.orgSync.defaultQuota'),
    value: String(quotaGb),
    type: 'number',
  })

  form.appendChild(adminField({ control: driverSelect, label: t('admin.orgSync.driver') }))
  form.appendChild(adminField({ control: intervalField }))
  form.appendChild(enabledSwitch.el)
  form.appendChild(autoCreateSwitch.el)
  form.appendChild(adminField({ control: deptPathField }))
  form.appendChild(adminField({ control: roleField }))
  form.appendChild(adminField({ control: quotaField }))

  card.appendChild(form)

  // 保存按钮
  const saveBtn = adminButton('filled', t('admin.orgSync.saveConfig'), 'save')
  saveBtn.addEventListener('click', async () => {
    try {
      await adminApi.updateOrgSyncConfig({
        enabled: getSwitchValue(enabledSwitch.input),
        driver: driverSelect.value || '',
        interval: intervalField.value || '',
        defaultDeptPath: deptPathField.value || '',
        autoCreateUser: getSwitchValue(autoCreateSwitch.input),
        defaultRole: roleField.value || '',
        defaultQuota: (() => {
          const gb = parseFloat(quotaField.value || '0')
          return isNaN(gb) || gb === 0 ? 0 : Math.round(gb * 1024 ** 3)
        })(),
      })
      toast({ message: t('admin.orgSync.configSaved') })
      refreshPage()
    } catch (e) {
      toast({ message: errMessage(e, t('admin.orgSync.saveFailed')), type: 'error' })
    }
  })
  const actions = adminToolbar()
  actions.appendChild(saveBtn)
  card.appendChild(actions)

  return card
}

function createLDAPConfigCard(config: OrgSyncConfig): HTMLElement {
  const card = createSectionCard(t('admin.orgSync.ldapTitle'), 'ldap', t('admin.orgSync.ldapSubtitle'))

  const ldap = config.ldap
  const nc = t('admin.orgSync.notConfigured')

  const info = document.createElement('div')
  info.appendChild(adminKV(t('admin.orgSync.serverUrl'), ldap.url || nc))
  info.appendChild(adminKV(t('admin.orgSync.bindDN'), ldap.bindDN || nc))
  info.appendChild(adminKV(t('admin.orgSync.password'), ldap.hasPassword ? t('admin.orgSync.configured') : nc))
  info.appendChild(adminKV(t('admin.orgSync.baseDN'), ldap.baseDN || nc))
  info.appendChild(adminKV(t('admin.orgSync.userFilter'), ldap.userFilter || nc))
  info.appendChild(adminKV(t('admin.orgSync.groupFilter'), ldap.groupFilter || nc))
  info.appendChild(adminKV(t('admin.orgSync.groupAttr'), ldap.groupAttr || nc))
  info.appendChild(adminKV(t('admin.orgSync.memberAttr'), ldap.memberAttr || nc))
  info.appendChild(adminKV(t('admin.orgSync.tls'), ldap.tls ? t('common.yes') : t('common.no')))
  card.appendChild(info)

  if (ldap.userAttrMap && Object.keys(ldap.userAttrMap).length > 0) {
    const mapTitle = document.createElement('div')
    mapTitle.className = 'admin-text-title'
    mapTitle.textContent = t('admin.orgSync.attrMap')
    card.appendChild(mapTitle)

    for (const [k, v] of Object.entries(ldap.userAttrMap)) {
      const row = document.createElement('div')
      row.className = 'admin-text-code'
      row.textContent = `${k} → ${v}`
      card.appendChild(row)
    }
  }

  const note = document.createElement('div')
  note.className = 'admin-text-note'
  note.textContent = t('admin.orgSync.ldapPasswordNote')
  card.appendChild(note)

  return card
}

function createSCIMConfigCard(config: OrgSyncConfig): HTMLElement {
  const card = createSectionCard(t('admin.orgSync.scimTitle'), 'api', t('admin.orgSync.scimSubtitle'))
  const scim = config.scim
  const nc = t('admin.orgSync.notConfigured')

  const info = document.createElement('div')
  info.appendChild(adminKV(t('admin.orgSync.scimEndpoint'), scim.endpoint || nc))
  info.appendChild(adminKV(t('admin.orgSync.bearerToken'), scim.hasToken ? t('admin.orgSync.configured') : nc))
  card.appendChild(info)

  const note = document.createElement('div')
  note.className = 'admin-text-note'
  note.textContent = t('admin.orgSync.scimTokenNote')
  card.appendChild(note)

  return card
}

function createAPIConfigCard(config: OrgSyncConfig): HTMLElement {
  const card = createSectionCard(t('admin.orgSync.apiTitle'), 'api', t('admin.orgSync.apiSubtitle'))
  const api = config.api
  const nc = t('admin.orgSync.notConfigured')

  const info = document.createElement('div')
  info.appendChild(adminKV(t('admin.orgSync.usersURL'), api.usersURL || nc))
  info.appendChild(adminKV(t('admin.orgSync.groupsURL'), api.groupsURL || nc))
  info.appendChild(adminKV(t('admin.orgSync.bearerToken'), api.hasToken ? t('admin.orgSync.configured') : nc))
  card.appendChild(info)

  return card
}
