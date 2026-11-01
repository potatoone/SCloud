/**
 * 页面设置弹窗（swd）— 纸张尺寸 / 方向 / 页边距。
 *
 * 结果通过 onApply 回调交给编辑器写入文档根节点 attrs.page
 * （随 content.json 持久化，导出 docx 时映射为 sectPr）。
 */
import {
  MARGIN_PRESETS,
  PAGE_SIZES,
  type MarginPresetKey,
  type PageSizeKey,
  type SwdPageSettings,
} from '@/lib/office/page-model'
import { t } from '@/stores/i18n-store'

const SIZE_KEYS: PageSizeKey[] = ['A4', 'A3', 'A5', 'Letter', 'Legal']
const PRESET_KEYS: (MarginPresetKey | 'custom')[] = ['normal', 'moderate', 'narrow', 'wide', 'custom']

/** 打开页面设置弹窗 */
export function openPageSetupDialog(
  current: SwdPageSettings,
  onApply: (page: SwdPageSettings) => void,
): void {
  const dialog = document.createElement('md-dialog')
  dialog.style.maxWidth = 'var(--scloud-dialog-max-width)'

  const headline = document.createElement('div')
  headline.slot = 'headline'
  headline.textContent = t('office.pageSetup')
  dialog.appendChild(headline)

  const content = document.createElement('div')
  content.slot = 'content'
  content.style.cssText =
    'padding:var(--scloud-space-4);display:flex;flex-direction:column;gap:var(--scloud-space-3);min-width:300px'
  dialog.appendChild(content)

  const rowStyle = 'display:flex;align-items:center;justify-content:space-between;gap:var(--scloud-space-3)'
  const labelStyle = 'font-size:var(--scloud-text-sm);color:var(--md-sys-color-on-surface-variant)'
  const controlStyle =
    'background:var(--md-sys-color-surface-container-high);color:var(--md-sys-color-on-surface);' +
    'border:1px solid var(--md-sys-color-outline-variant);border-radius:6px;padding:4px 8px;font-size:var(--scloud-text-sm)'

  const makeRow = (label: string, control: HTMLElement): HTMLElement => {
    const row = document.createElement('div')
    row.style.cssText = rowStyle
    const l = document.createElement('span')
    l.style.cssText = labelStyle
    l.textContent = label
    row.append(l, control)
    content.appendChild(row)
    return row
  }

  // ---- 纸张尺寸 ----
  const sizeSel = document.createElement('select')
  sizeSel.style.cssText = controlStyle
  for (const key of SIZE_KEYS) {
    const opt = document.createElement('option')
    opt.value = key
    opt.textContent = `${key} (${PAGE_SIZES[key].w}×${PAGE_SIZES[key].h} mm)`
    sizeSel.appendChild(opt)
  }
  sizeSel.value = current.size
  makeRow(t('office.pageSize'), sizeSel)

  // ---- 方向 ----
  const orientSel = document.createElement('select')
  orientSel.style.cssText = controlStyle
  for (const [v, label] of [
    ['portrait', t('office.pagePortrait')],
    ['landscape', t('office.pageLandscape')],
  ] as const) {
    const opt = document.createElement('option')
    opt.value = v
    opt.textContent = label
    orientSel.appendChild(opt)
  }
  orientSel.value = current.orientation
  makeRow(t('office.pageOrientation'), orientSel)

  // ---- 页边距预设 ----
  const presetSel = document.createElement('select')
  presetSel.style.cssText = controlStyle
  for (const key of PRESET_KEYS) {
    const opt = document.createElement('option')
    opt.value = key
    opt.textContent =
      key === 'custom' ? t('office.marginCustom') : t(`office.margin${key[0]!.toUpperCase()}${key.slice(1)}`)
    presetSel.appendChild(opt)
  }
  presetSel.value = current.preset
  makeRow(t('office.pageMargins'), presetSel)

  // ---- 自定义页边距（mm） ----
  const grid = document.createElement('div')
  grid.style.cssText =
    'display:grid;grid-template-columns:repeat(2,1fr);gap:var(--scloud-space-2);padding-top:var(--scloud-space-2);border-top:1px solid var(--md-sys-color-outline-variant)'
  const marginInputs: Record<keyof SwdPageSettings['margins'], HTMLInputElement> = {
    top: document.createElement('input'),
    right: document.createElement('input'),
    bottom: document.createElement('input'),
    left: document.createElement('input'),
  }
  const marginLabels: [keyof SwdPageSettings['margins'], string][] = [
    ['top', t('office.marginTop')],
    ['right', t('office.marginRight')],
    ['bottom', t('office.marginBottom')],
    ['left', t('office.marginLeft')],
  ]
  for (const [key, label] of marginLabels) {
    const cell = document.createElement('label')
    cell.style.cssText = 'display:flex;align-items:center;gap:6px;font-size:var(--scloud-text-xs)'
    const span = document.createElement('span')
    span.style.cssText = labelStyle
    span.textContent = label
    const input = marginInputs[key]
    input.type = 'number'
    input.min = '0'
    input.max = '99'
    input.step = '0.1'
    // 保留一位小数（1 英寸 = 25.4mm 这类值取整后再匹配预设就失配了）
    input.value = String(Math.round(current.margins[key] * 10) / 10)
    input.style.cssText = `${controlStyle};width:64px`
    input.disabled = current.preset !== 'custom'
    cell.append(span, input)
    grid.appendChild(cell)
  }
  content.appendChild(grid)
  presetSel.addEventListener('change', () => {
    const isCustom = presetSel.value === 'custom'
    for (const key of Object.keys(marginInputs) as (keyof SwdPageSettings['margins'])[]) {
      marginInputs[key].disabled = !isCustom
    }
    if (!isCustom) {
      const p = MARGIN_PRESETS[presetSel.value as MarginPresetKey]
      if (p) {
        marginInputs.top.value = String(Math.round(p.top * 10) / 10)
        marginInputs.right.value = String(Math.round(p.right * 10) / 10)
        marginInputs.bottom.value = String(Math.round(p.bottom * 10) / 10)
        marginInputs.left.value = String(Math.round(p.left * 10) / 10)
      }
    }
  })

  // ---- 操作 ----
  const actions = document.createElement('div')
  actions.slot = 'actions'
  const cancel = document.createElement('md-text-button')
  cancel.textContent = t('common.cancel')
  cancel.addEventListener('click', () => dialog.close('cancel'))
  const apply = document.createElement('md-filled-button')
  apply.textContent = t('common.ok')
  apply.addEventListener('click', () => {
    const preset = presetSel.value as MarginPresetKey | 'custom'
    const num = (el: HTMLInputElement, fallback: number): number => {
      const v = Number(el.value)
      return Number.isFinite(v) && v >= 0 && v < 100 ? v : fallback
    }
    // 非自定义预设时直接用预设值（输入框为整数显示，回读会丢掉 .75/.4 之类的
    // 小数，导致"选了普通页边距却存成 custom"且实际值被取整）
    const margins =
      preset === 'custom'
        ? {
            top: num(marginInputs.top, current.margins.top),
            right: num(marginInputs.right, current.margins.right),
            bottom: num(marginInputs.bottom, current.margins.bottom),
            left: num(marginInputs.left, current.margins.left),
          }
        : { ...MARGIN_PRESETS[preset] }
    onApply({
      size: sizeSel.value as PageSizeKey,
      orientation: orientSel.value === 'landscape' ? 'landscape' : 'portrait',
      preset,
      margins,
    })
    dialog.close('ok')
  })
  actions.append(cancel, apply)
  dialog.appendChild(actions)

  document.body.appendChild(dialog)
  dialog.show()
  dialog.addEventListener('closed', () => dialog.remove())
}
