/**
 * 管理后台 — 外观设置（全局主题 / 预制色板）
 *
 * 结构：单个区块卡片，内含两列字段网格 + 底部操作行。
 */
import { adminButton, adminLoading } from './admin-widgets'
import { settingsApi } from '@/lib/api/settings'
import { createEmptyState, toast } from '@/components/ui'
import { setGlobalTheme, PRESET_COLORS } from '@/stores/ui-store'
import { adminPage, createSectionCard, adminToolbar, adminField, adminModeGroup } from './admin-common'
import { t } from '@/stores/i18n-store'
import { errMessage } from '@/lib/utils'

export async function renderAppearance(container: HTMLElement): Promise<void> {
  container.appendChild(adminLoading())
  try {
    const settings = await settingsApi.getAll()
    container.innerHTML = ''

    const page = adminPage()
    const card = createSectionCard(t('admin.appearance.title'), 'palette', t('admin.appearance.subtitle'))

    const form = document.createElement('div')
    form.className = 'admin-grid admin-grid--fixed'

    // ── 主题模式 ──
    // 选中态由 adminModeGroup 用显式修饰符表达（此前是给 md-outlined-button
    // setAttribute('filled') 再由 CSS 特判 —— 该组件没有 filled 属性，状态藏在非契约位置）。
    let mode = settings.THEME_MODE || 'light'
    const modeGroup = adminModeGroup({
      options: [
        { value: 'light', label: t('admin.appearance.light') },
        { value: 'dark', label: t('admin.appearance.dark') },
      ],
      value: mode,
      onChange: (v) => { mode = v },
    })
    form.appendChild(adminField({ label: t('admin.appearance.themeMode'), control: modeGroup }))

    // ── 主色 / 强调色 ──
    const primaryPicker = createColorPicker(settings.PRIMARY_COLOR || '#8B7355')
    const primaryText = createColorText(settings.PRIMARY_COLOR || t('admin.appearance.defaultAmber'))
    primaryPicker.addEventListener('input', () => { primaryText.textContent = primaryPicker.value })

    const secondaryPicker = createColorPicker(settings.SECONDARY_COLOR || '#7A6F5B')
    const secondaryText = createColorText(settings.SECONDARY_COLOR || t('admin.appearance.defaultAmber'))
    secondaryPicker.addEventListener('input', () => { secondaryText.textContent = secondaryPicker.value })

    form.appendChild(adminField({
      label: t('admin.appearance.primaryColor'),
      control: createColorRow(primaryPicker, primaryText),
    }))
    form.appendChild(adminField({
      label: t('admin.appearance.secondaryColor'),
      control: createColorRow(secondaryPicker, secondaryText),
    }))

    // ── 预制色板 ──
    const presetGrid = document.createElement('div')
    presetGrid.className = 'admin-swatches'
    for (const preset of PRESET_COLORS) {
      const swatch = document.createElement('div')
      swatch.title = t(preset.nameKey)
      swatch.className = 'admin-swatch'
      swatch.style.background = `linear-gradient(135deg, ${preset.primary} 50%, ${preset.secondary} 50%)`
      if (settings.PRIMARY_COLOR === preset.primary && settings.SECONDARY_COLOR === preset.secondary) {
        swatch.classList.add('admin-swatch--active')
      }
      swatch.addEventListener('click', () => {
        primaryPicker.value = preset.primary
        secondaryPicker.value = preset.secondary
        primaryText.textContent = preset.primary
        secondaryText.textContent = preset.secondary
        for (const s of Array.from(presetGrid.querySelectorAll('.admin-swatch'))) {
          s.classList.remove('admin-swatch--active')
        }
        swatch.classList.add('admin-swatch--active')
      })
      presetGrid.appendChild(swatch)
    }
    const presetField = adminField({ label: t('admin.appearance.presetPalette'), control: presetGrid })
    presetField.classList.add('admin-grid__full')
    form.appendChild(presetField)

    // ── 登录页风格 ──
    let loginStyle = settings.LOGIN_STYLE || 'lockscreen'
    const loginStyleGroup = adminModeGroup({
      options: [
        { value: 'lockscreen', label: t('admin.appearance.loginStyleLockscreen') || '锁屏风格（默认）' },
        { value: 'classic', label: t('admin.appearance.loginStyleClassic') || '经典风格' },
      ],
      value: loginStyle,
      onChange: (v) => { loginStyle = v },
    })
    const loginStyleField = adminField({
      label: t('admin.appearance.loginStyle') || '登录页风格',
      control: loginStyleGroup,
    })
    loginStyleField.classList.add('admin-grid__full')
    form.appendChild(loginStyleField)

    card.appendChild(form)

    // ── 操作按钮 ──
    const actions = adminToolbar()

    const saveBtn = adminButton('filled', t('admin.appearance.saveAndApply'), 'save')
    saveBtn.addEventListener('click', async () => {
      try {
        const patch: Record<string, string> = {
          THEME_MODE: mode,
          PRIMARY_COLOR: primaryPicker.value,
          SECONDARY_COLOR: secondaryPicker.value,
          LOGIN_STYLE: loginStyle,
        }
        await settingsApi.update(patch)
        await settingsApi.refresh()
        // 立即应用到当前页面
        setGlobalTheme(
          patch.THEME_MODE,
          patch.PRIMARY_COLOR,
          patch.SECONDARY_COLOR,
          settings.LOGO_URL || '',
          settings.BRAND_NAME || 'SCloud',
        )
        toast({ message: t('admin.appearance.saved') })
      } catch (e) {
        toast({ message: errMessage(e, t('admin.appearance.saveFailed')), type: 'error' })
      }
    })
    actions.appendChild(saveBtn)

    // 恢复默认
    const resetBtn = adminButton('tonal', t('admin.appearance.resetDefault'), 'restart_alt')
    resetBtn.addEventListener('click', async () => {
      try {
        const patch: Record<string, string> = {
          THEME_MODE: 'light',
          PRIMARY_COLOR: '',
          SECONDARY_COLOR: '',
        }
        await settingsApi.update(patch)
        await settingsApi.refresh()
        setGlobalTheme('light', '', '', settings.LOGO_URL || '', settings.BRAND_NAME || 'SCloud')
        toast({ message: t('admin.appearance.resetDone') })
        container.innerHTML = ''
        void renderAppearance(container)
      } catch (e) {
        toast({ message: errMessage(e, t('admin.appearance.resetFailed')), type: 'error' })
      }
    })
    actions.appendChild(resetBtn)

    card.appendChild(actions)
    page.appendChild(card)
    container.appendChild(page)
  } catch {
    container.innerHTML = ''
    container.appendChild(createEmptyState(t('admin.loadFailed'), 'error_outline'))
  }
}

function createColorPicker(value: string): HTMLInputElement {
  const picker = document.createElement('input')
  picker.type = 'color'
  picker.value = value
  picker.className = 'admin-color__picker'
  return picker
}

function createColorText(text: string): HTMLElement {
  const el = document.createElement('span')
  el.className = 'admin-color__text'
  el.textContent = text
  return el
}

function createColorRow(picker: HTMLElement, text: HTMLElement): HTMLElement {
  const row = document.createElement('div')
  row.className = 'admin-color'
  row.appendChild(picker)
  row.appendChild(text)
  return row
}
