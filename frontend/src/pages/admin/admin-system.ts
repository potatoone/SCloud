/**
 * 管理后台 — 系统设置
 *
 * 结构：单个区块卡片，内含两列字段网格 + 底部操作行（保存 / 刷新缓存）。
 * 字段一律带 data-setting-key，保存时按该属性回收集（保持既有契约）。
 */
import { adminButton, adminTextField, adminLoading } from './admin-widgets'
import { settingsApi, type SettingMeta } from '@/lib/api/settings'
import { createEmptyState, toast } from '@/components/ui'
import {
  adminPage,
  createSectionCard,
  adminToolbar,
  adminField,
  adminSwitch,
  settingText,
  refreshPage,
} from './admin-common'
import { t } from '@/stores/i18n-store'
import { errMessage } from '@/lib/utils'

/** 1 MB = 1024 * 1024 字节 */
const MB = 1024 * 1024
/** 以字节存储、但在后台「文件与协作」页以 MB 展示/输入的体积类参数 */
const BYTE_MB_KEYS = new Set(['PREVIEW_MAX_TEXT', 'PREVIEW_MAX_DOC', 'MAX_UPLOAD_SIZE'])

/**
 * 按进程组渲染系统设置卡片（通用）。
 *
 * group 由后端 schema 的 SettingMeta.Group 推导（key 前缀约定，见后端 assignGroups）。
 * 旧后端不下发 group 时按 core 处理，保持向后兼容。
 */
export async function renderSettingGroupPage(
  container: HTMLElement,
  opts: { group: string; titleKey: string; subtitleKey: string; icon?: string },
): Promise<void> {
  container.appendChild(adminLoading())
  try {
    const [settings, schema] = await Promise.all([
      settingsApi.getAll(),
      settingsApi.getSchema().catch(() => ({})),
    ])
    container.innerHTML = ''

    const page = adminPage()
    const card = createSectionCard(t(opts.titleKey), opts.icon ?? 'settings', t(opts.subtitleKey))

    const grid = document.createElement('div')
    grid.className = 'admin-grid admin-grid--fixed'

    // 如果没有 schema，按纯文本字段渲染
    const schemaMap = schema as Record<string, SettingMeta>
    const hasSchema = schemaMap && Object.keys(schemaMap).length > 0

    // 只渲染归属指定进程组的配置。
    // scanner / stats / indexer 三个独立进程的配置各自独立，由"后台进程"页管理；
    // file 组（文件体积/预览/表格导入限制 + 协作席位）由"文件与协作"页管理。
    const keys = (hasSchema ? Object.keys(schemaMap) : Object.keys(settings))
      .filter((key) => (schemaMap[key]?.group ?? 'core') === opts.group)
      .sort()

    for (const key of keys) {
      const meta = hasSchema ? schemaMap[key] : null
      const value = settings[key] ?? ''
      grid.appendChild(createSettingField(key, value, meta))
    }

    card.appendChild(grid)

    // 操作按钮
    const actions = adminToolbar()

    const saveBtn = adminButton('filled', t('admin.system.saveSettings'), 'save')
    saveBtn.addEventListener('click', async () => {
      const patch: Record<string, string> = {}
      const fields = grid.querySelectorAll('[data-setting-key]')
      fields.forEach((field) => {
        const key = field.getAttribute('data-setting-key') || ''
        // bool 开关：field 内有 .admin-switch
        const switchInput = field.querySelector('.admin-switch__input') as HTMLInputElement | null
        if (switchInput) {
          patch[key] = switchInput.checked ? 'true' : 'false'
          return
        }
        // 文本/数字：field 内有 .admin-input
        const input = field.querySelector('.admin-input__field') as HTMLInputElement | null
        if (input) {
          if (BYTE_MB_KEYS.has(key)) {
            // 以 MB 输入，保存时还原为字节；留空则不覆盖（保持原值）
            const raw = input.value.trim()
            if (raw !== '') {
              const n = Number(raw)
              if (!isNaN(n) && n >= 0) patch[key] = String(Math.round(n * MB))
            }
            return
          }
          // 敏感项：留空 = 不修改（与 MB 字段同约定）。
          // 后端对敏感项只下发占位符，未改动时提交占位符或留空都应保持原值。
          if (schemaMap[key]?.sensitive && input.value.trim() === '') return
          patch[key] = input.value || ''
          return
        }
        // 文本域（如有）
        const ta = field.querySelector('textarea') as HTMLTextAreaElement | null
        if (ta) patch[key] = ta.value || ''
      })
      try {
        await settingsApi.update(patch)
        await settingsApi.refresh()
        toast({ message: t('admin.system.settingsSaved') })
        refreshPage()
      } catch (e) {
        toast({ message: errMessage(e, t('admin.system.saveFailed')), type: 'error' })
      }
    })
    actions.appendChild(saveBtn)

    const refreshBtn = adminButton('tonal', t('admin.system.refreshCache'), 'refresh')
    refreshBtn.addEventListener('click', async () => {
      try {
        await settingsApi.refresh()
        toast({ message: t('admin.system.cacheRefreshed') })
        refreshPage()
      } catch {
        toast({ message: t('admin.system.refreshFailed'), type: 'error' })
      }
    })
    actions.appendChild(refreshBtn)

    card.appendChild(actions)
    page.appendChild(card)
    container.appendChild(page)
  } catch {
    container.innerHTML = ''
    container.appendChild(createEmptyState(t('admin.loadFailed'), 'error_outline'))
  }
}

/** 系统设置页：渲染主进程(core)配置 */
export function renderSystem(container: HTMLElement): Promise<void> {
  return renderSettingGroupPage(container, {
    group: 'core',
    titleKey: 'admin.system.title',
    subtitleKey: 'admin.system.subtitle',
  })
}

/** 根据 schema 类型渲染设置字段 */
function createSettingField(key: string, value: string, meta: SettingMeta | null): HTMLElement {
  const type = meta?.type || 'string'
  // 标签与提示走 i18n，未覆盖的项回落到后端 desc（只有中文，英文界面用不了）
  const text = settingText(key, meta?.desc)

  let field: HTMLElement

  if (type === 'bool') {
    const on = value === 'true' || value === '1'
    const sw = adminSwitch({
      label: on ? t('admin.system.enabled') : t('admin.system.disabled'),
      checked: on,
      onChange: (v) => {
        sw.label.textContent = v ? t('admin.system.enabled') : t('admin.system.disabled')
      },
    })
    field = adminField({ label: text.label, control: sw.el, hint: text.hint })
  } else {
    // 字节字段按 MB 展示（取整 MB；保存时 * MB 还原字节）
    const isMB = BYTE_MB_KEYS.has(key)
    const displayValue = isMB && value ? String(Math.round(Number(value) / MB)) : String(value)
    // 敏感项渲染为密码框：后端只下发占位符，原文不可见也不该可见
    const input = adminTextField({
      value: displayValue,
      type: meta?.sensitive ? 'password' : (type === 'int' ? 'number' : 'text'),
    })

    // 提示可能同时来自 i18n 与 schema 的取值范围，用 · 串起来
    const hints: string[] = []
    if (text.hint) hints.push(text.hint)
    if (type === 'int' && meta && (meta.min !== null || meta.max !== null)) {
      const fmt = (n: number) => (isMB ? String(Math.round(n / MB)) : String(n))
      const parts: string[] = []
      if (meta.min !== null) parts.push(t('admin.system.minHint', { n: fmt(meta.min) }))
      if (meta.max !== null) parts.push(t('admin.system.maxHint', { n: fmt(meta.max) }))
      hints.push(parts.join(' · '))
    } else if (type === 'list' && !text.hint) {
      hints.push(t('admin.system.listHint'))
    }
    if (isMB) hints.push(t('admin.fileCollab.unitMB'))
    if (meta?.sensitive) hints.push(t('admin.system.sensitiveHint'))

    field = adminField({ label: text.label, control: input, hint: hints.join(' · ') || undefined })
  }

  // key 名（等宽小字），保存时用于回溯字段
  const keyLabel = document.createElement('div')
  keyLabel.className = 'admin-text-code'
  keyLabel.textContent = key
  field.appendChild(keyLabel)

  field.setAttribute('data-setting-key', key)
  return field
}
