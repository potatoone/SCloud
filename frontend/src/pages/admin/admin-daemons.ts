/**
 * 管理后台 — 后台进程（扫描器 / 统计器 / 索引服务）
 *
 * 结构：三个进程面板（状态 + 运行配置 + 子项列表 + 触发按钮）→ 全局保存。
 * 运行配置字段统一带 data-setting-key，全局保存按该属性回收集（保持既有契约）。
 */
import { adminButton, adminTextField, adminLoading } from './admin-widgets'
import { adminApi, type DaemonStatus, type DaemonItemStatus } from '@/lib/api/admin'
import {
  settingsApi,
  type SettingGroup,
  type SettingSchemaMap,
  type SettingType,
} from '@/lib/api/settings'
import { createEmptyState, toast } from '@/components/ui'
import { errMessage, formatDate } from '@/lib/utils'
import {
  adminPage,
  createSectionCard,
  adminToolbar,
  adminList,
  adminRow,
  adminChip,
  adminField,
  adminSwitch,
  adminKV,
  settingText,
} from './admin-common'
import { t } from '@/stores/i18n-store'

interface DaemonConfigField {
  key: string
  label: string
  hint?: string
  type?: SettingType
}

/**
 * 某进程的配置字段。
 *
 * 优先取 schema（后端已按 key 前缀标注归属）；schema 不可用时退回按同一套前缀
 * 从 settings 里筛 —— 两处用同一个约定，因此不会出现"有 schema 时在、没 schema
 * 时不在"的差异，也不会因为一个接口失败就丢掉整块配置（标签会退化成 key）。
 *
 * 此前这里是三个硬编码的字段清单，问题不只是要维护两份：STATS_INTERVAL
 * 被漏掉了 —— 它属于统计器，却只出现在系统设置页，而系统页本不该管守护进程配置。
 * 由归属推导后，新增 SCANNER_ / STATS_ / INDEXER_ 前缀的项会自动出现在对应面板。
 * （前缀写法不连写斜杠：块注释里出现斜杠星号会提前闭合注释。）
 */
function daemonFieldsFor(
  schema: SettingSchemaMap,
  settings: Record<string, string>,
  group: SettingGroup,
): DaemonConfigField[] {
  const fromSchema = Object.values(schema).filter((m) => m.group === group)
  if (fromSchema.length > 0) {
    return fromSchema
      .sort((a, b) => a.key.localeCompare(b.key))
      .map((m) => {
        const text = settingText(m.key, m.desc)
        return { key: m.key, label: text.label, hint: text.hint, type: m.type }
      })
  }

  const prefix = `${group.toUpperCase()}_`
  return Object.keys(settings)
    .filter((key) => key.startsWith(prefix))
    .sort()
    .map((key) => ({ key, label: settingText(key).label }))
}

export async function renderDaemons(container: HTMLElement): Promise<void> {
  container.appendChild(adminLoading())
  try {
    const [scannerStatus, statsStatus, indexerStatus, settings, schema] = await Promise.all([
      adminApi.getScannerStatus(),
      adminApi.getStatsDaemonStatus(),
      adminApi.getIndexerStatus(),
      settingsApi.getAll().catch(() => ({} as Record<string, string>)),
      settingsApi.getSchema().catch(() => ({} as SettingSchemaMap)),
    ])
    container.innerHTML = ''

    const page = adminPage()

    // 三个进程的配置项一律由 schema 的归属字段推导，页面不再维护 key 清单
    const scannerFields = daemonFieldsFor(schema, settings, 'scanner')
    const statsFields = daemonFieldsFor(schema, settings, 'stats')
    const indexerFields = daemonFieldsFor(schema, settings, 'indexer')

    // 扫描器面板
    page.appendChild(createDaemonPanel(
      t('admin.daemons.scannerTitle'),
      t('admin.daemons.scannerDesc'),
      scannerStatus,
      'scanner',
      settings,
      scannerFields,
    ))

    // 统计器面板
    page.appendChild(createDaemonPanel(
      t('admin.daemons.statsTitle'),
      t('admin.daemons.statsDesc'),
      statsStatus,
      'stats',
      settings,
      statsFields,
    ))

    // 索引服务面板
    const indexerCard = createSectionCard(t('admin.daemons.indexerTitle'), 'search', t('admin.daemons.indexerDesc'))

    const indexerOnline = indexerStatus.online !== false
    const indexerInfo = document.createElement('div')
    indexerInfo.appendChild(adminKV(t('admin.daemons.status'), indexerOnline ? t('admin.daemons.online') : t('admin.daemons.offline')))
    if (indexerStatus.error) {
      indexerInfo.appendChild(adminKV(t('admin.daemons.error'), indexerStatus.error))
    }
    indexerCard.appendChild(indexerInfo)

    // 索引服务配置
    indexerCard.appendChild(createConfigGrid(indexerFields, settings))

    const reindexBtn = adminButton('tonal', t('admin.daemons.reindexAll'), 'refresh')
    reindexBtn.addEventListener('click', async () => {
      try {
        await adminApi.reindex()
        toast({ message: t('admin.daemons.reindexTriggered') })
      } catch {
        toast({ message: t('admin.daemons.triggerFailed'), type: 'error' })
      }
    })
    indexerCard.appendChild(reindexBtn)
    page.appendChild(indexerCard)

    // 全局保存配置按钮
    const globalActions = adminToolbar()
    const saveAllBtn = adminButton('filled', t('admin.daemons.saveAllConfig'), 'save')
    saveAllBtn.addEventListener('click', async () => {
      const patch: Record<string, string> = {}
      const allFields = container.querySelectorAll('[data-setting-key]')
      allFields.forEach((field) => {
        const key = field.getAttribute('data-setting-key') || ''
        // bool 开关：data-setting-key 挂在 .admin-switch 上，内部是 checkbox
        const switchInput = field.querySelector('.admin-switch__input') as HTMLInputElement | null
        if (switchInput) {
          patch[key] = switchInput.checked ? 'true' : 'false'
          return
        }
        // 文本/数字：data-setting-key 挂在 .admin-field 上，控件是 .admin-input
        const input = field.querySelector('.admin-input__field') as HTMLInputElement | null
        if (input) patch[key] = input.value || ''
      })
      try {
        await settingsApi.update(patch)
        await settingsApi.refresh()
        toast({ message: t('admin.daemons.configSaved') })
      } catch (e) {
        toast({ message: errMessage(e, t('admin.daemons.saveFailed')), type: 'error' })
      }
    })
    globalActions.appendChild(saveAllBtn)
    page.appendChild(globalActions)

    container.appendChild(page)
  } catch {
    container.innerHTML = ''
    container.appendChild(createEmptyState(t('admin.loadFailed'), 'error_outline'))
  }
}

function createDaemonPanel(
  title: string,
  desc: string,
  status: DaemonStatus,
  kind: 'scanner' | 'stats',
  settings?: Record<string, string>,
  configFields?: DaemonConfigField[],
): HTMLElement {
  const card = createSectionCard(title, kind === 'scanner' ? 'memory' : 'analytics', desc)

  const online = status.online !== false
  const statusInfo = document.createElement('div')
  statusInfo.appendChild(adminKV(t('admin.daemons.status'), online ? t('admin.daemons.online') : t('admin.daemons.offline')))
  if (status.error) {
    statusInfo.appendChild(adminKV(t('admin.daemons.error'), status.error))
  }
  card.appendChild(statusInfo)

  // 配置字段
  if (configFields && configFields.length > 0 && settings) {
    const configTitle = document.createElement('div')
    configTitle.className = 'admin-text-title'
    configTitle.textContent = t('admin.daemons.runConfig')
    card.appendChild(configTitle)

    card.appendChild(createConfigGrid(configFields, settings))
  }

  // 子项状态列表
  const items = status.scanners || status.collectors || []
  if (items && items.length > 0) {
    const listTitle = document.createElement('div')
    listTitle.className = 'admin-text-title'
    listTitle.textContent = kind === 'scanner' ? t('admin.daemons.scannerList') : t('admin.daemons.collectorList')
    card.appendChild(listTitle)

    const list = adminList()
    for (const item of items) {
      list.appendChild(createDaemonItemRow(item, kind))
    }
    card.appendChild(list)
  }

  // 触发全部按钮
  const triggerAllBtn = adminButton('filled', t('admin.daemons.triggerAll'), 'play_arrow')
  triggerAllBtn.addEventListener('click', async () => {
    try {
      if (kind === 'scanner') {
        await adminApi.triggerAllScanners()
      } else {
        await adminApi.triggerAllStats()
      }
      toast({ message: t('admin.daemons.triggered') })
    } catch {
      toast({ message: t('admin.daemons.triggerFailed'), type: 'error' })
    }
  })
  card.appendChild(triggerAllBtn)

  return card
}

/**
 * 运行配置网格。
 *
 * 每个字段包一层带 data-setting-key 的容器，全局保存按该属性回收集 —— 保持既有契约。
 * bool 字段的"启用/停用"文案由 adminSwitch 的 label 承载并在切换时改写。
 */
function createConfigGrid(configFields: DaemonConfigField[], settings: Record<string, string>): HTMLElement {
  const grid = document.createElement('div')
  grid.className = 'admin-grid admin-grid--fixed'

  for (const cf of configFields) {
    const value = settings[cf.key] || ''

    if (cf.type === 'bool') {
      const on = value === 'true' || value === '1'
      const sw = adminSwitch({
        label: on ? t('admin.daemons.enabled') : t('admin.daemons.disabled'),
        checked: on,
        onChange: (v) => {
          sw.label.textContent = v ? t('admin.daemons.enabled') : t('admin.daemons.disabled')
        },
      })
      sw.el.setAttribute('data-setting-key', cf.key)
      grid.appendChild(adminField({ label: cf.label, control: sw.el, hint: cf.hint }))
    } else {
      const input = adminTextField({ value, type: cf.type === 'int' ? 'number' : 'text' })
      const field = adminField({ label: cf.label, control: input, hint: cf.hint })
      field.setAttribute('data-setting-key', cf.key)
      grid.appendChild(field)
    }
  }

  return grid
}

function createDaemonItemRow(item: DaemonItemStatus, kind: 'scanner' | 'stats'): HTMLElement {
  const row = adminRow()

  const main = document.createElement('div')
  main.className = 'admin-row__main'

  const title = document.createElement('div')
  title.className = 'admin-row__title'
  const name = document.createElement('span')
  name.textContent = item.name
  title.appendChild(name)
  title.appendChild(adminChip(
    item.running
      ? t('admin.runtime.running')
      : (item.success ? t('admin.seclogs.success') : t('admin.seclogs.failed')),
    item.running || item.success ? 'primary' : 'danger',
  ))
  main.appendChild(title)

  const lastRun = item.lastRun ? formatDate(item.lastRun) : t('admin.runtime.neverRun')
  const meta = document.createElement('div')
  meta.className = 'admin-text-meta'
  meta.textContent = t('admin.daemons.lastRunMeta', { time: lastRun, dur: item.duration })
  main.appendChild(meta)

  if (item.error) {
    const err = document.createElement('div')
    err.className = 'admin-text-meta'
    err.textContent = item.error
    main.appendChild(err)
  }

  row.appendChild(main)

  const triggerBtn = adminButton('text', t('admin.daemons.trigger'))
  triggerBtn.addEventListener('click', async () => {
    try {
      if (kind === 'scanner') {
        await adminApi.triggerScanner(item.name)
      } else {
        await adminApi.triggerStats(item.name)
      }
      toast({ message: t('admin.daemons.triggered') })
    } catch {
      toast({ message: t('admin.daemons.triggerFailed'), type: 'error' })
    }
  })
  row.appendChild(triggerBtn)

  return row
}
