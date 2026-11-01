/**
 * office 工具栏下拉菜单回归测试（数字格式示例预览 + 字号网格菜单）。
 *
 * 1. 数字格式这类菜单要「示例预览 + 当前项打勾」并存：此前 shortcut 与
 *    shortcutIcon 在渲染时互斥，导致当前生效的那一项反而看不到示例。
 * 2. 字号档位多但每项极短，竖排行式菜单又高又窄 → 改为 4 列网格。
 *
 * @see frontend/src/components/office/office-menu.ts
 */
import { afterEach, describe, expect, it, vi } from 'vitest'

// office-menu → themeColorRamp 依赖 @material/material-color-utilities，该包内部是无扩展名
// 的 ESM 相对导入，Node 解析不到（vitest 环境会直接报 Cannot find module）。
// 本测试不涉及色板，直接打桩即可，避免为一个测试改全局 vitest 配置。
vi.mock('@material/material-color-utilities', () => ({
  Hct: { fromInt: () => ({}) },
  TonalPalette: { fromHct: () => ({ tone: () => 0 }) },
  argbFromHex: () => 0,
  hexFromArgb: () => '#000000',
}))

const { openBorderMenu, openColorMenu, openFontSizeGrid, openOfficeMenu } =
  await import('@/components/office/office-menu')

/** 菜单锚点必须挂进文档（showBelow 要量位置） */
function makeAnchor(): HTMLElement {
  const el = document.createElement('button')
  document.body.appendChild(el)
  return el
}

/**
 * 当前浮层 = body 里**最后**一个 `.ctx-menu`。
 * jsdom 不跑 CSS 动画，退场动画的 animationend 不触发、关闭过的菜单会滞留到
 * afterEach 清理为止，取第一个会拿到旧菜单。
 */
function shownMenu(): HTMLElement {
  const all = document.body.querySelectorAll('.ctx-menu')
  const el = all[all.length - 1]
  if (!el) throw new Error('menu not shown')
  return el as HTMLElement
}

afterEach(() => {
  document.body.innerHTML = ''
})

describe('openOfficeMenu / 示例预览', () => {
  it('当前项同时显示示例文本与打勾标记，非当前项只显示示例', () => {
    openOfficeMenu(makeAnchor(), [
      { label: '千分位', hint: '1,234.57', checked: true, run: () => {} },
      { label: '百分比', hint: '12.34%', checked: false, run: () => {} },
    ])
    const items = shownMenu().querySelectorAll('.ctx-menu-item')
    const curRight = items[0]!.querySelectorAll('.ctx-menu-right .ctx-menu-shortcut')
    expect(curRight.length).toBe(2) // 示例 + 对勾
    expect(curRight[0]!.textContent).toBe('1,234.57')

    const otherRight = items[1]!.querySelectorAll('.ctx-menu-right .ctx-menu-shortcut')
    expect(otherRight.length).toBe(1)
    expect(otherRight[0]!.textContent).toBe('12.34%')
  })

  it('没有 hint 的当前项只显示对勾', () => {
    openOfficeMenu(makeAnchor(), [{ label: '居中', checked: true, run: () => {} }])
    const marks = shownMenu().querySelectorAll('.ctx-menu-right .ctx-menu-shortcut')
    expect(marks.length).toBe(1)
    expect(marks[0]!.textContent).toBe('')
  })
})

/**
 * 「点选后没反应」的真因：关菜单会给浮层加 `.ctx-menu-exiting{pointer-events:none}`，
 * 浏览器对仍停在原处的指针补发一次 mouseleave；若 mouseleave 上挂的还原不做
 * 「已落地」判断，刚应用的值会被当场抵消 —— 用户只能再点一次工具按钮主区
 * （那条路径不走还原）才生效。这里锁定"落地后不得再还原"。
 */
describe('点选落地后不得被 mouseleave 回滚', () => {
  it('行式菜单：点选后补发的 mouseleave 不再还原', () => {
    const calls: string[] = []
    openOfficeMenu(makeAnchor(), [{ label: '千分位', run: () => calls.push('apply') }], {
      revertPreview: () => calls.push('revert'),
    })
    const menuEl = shownMenu()
    menuEl.querySelector('.ctx-menu-item')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(calls).toEqual(['revert', 'apply']) // 先还原悬停预览，再落地

    menuEl.dispatchEvent(new MouseEvent('mouseleave')) // 退场动画补发的那一次
    expect(calls).toEqual(['revert', 'apply'])
  })

  it('行式菜单：没点选就移出菜单仍然还原预览', () => {
    const calls: string[] = []
    openOfficeMenu(makeAnchor(), [{ label: 'A', run: () => calls.push('apply') }], {
      revertPreview: () => calls.push('revert'),
    })
    shownMenu().dispatchEvent(new MouseEvent('mouseleave'))
    expect(calls).toEqual(['revert'])
  })

  it('色板：点选后补发的 mouseleave 不再还原', () => {
    const calls: string[] = []
    openColorMenu(makeAnchor(), {
      current: null,
      onPick: () => calls.push('pick'),
      revertPreview: () => calls.push('revert'),
    })
    const menuEl = shownMenu()
    menuEl.querySelector('.scloud-office-swatch')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(calls).toEqual(['revert', 'pick'])

    menuEl.dispatchEvent(new MouseEvent('mouseleave'))
    expect(calls).toEqual(['revert', 'pick'])
  })

  it('字号网格：点选后补发的 mouseleave 不再还原', () => {
    const calls: string[] = []
    openFontSizeGrid(makeAnchor(), {
      sizes: [9, 12],
      current: null,
      onPick: () => calls.push('pick'),
      revertPreview: () => calls.push('revert'),
    })
    const menuEl = shownMenu()
    menuEl.querySelector('.scloud-office-sizegrid-cell')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(calls).toEqual(['pick'])

    menuEl.dispatchEvent(new MouseEvent('mouseleave'))
    expect(calls).toEqual(['pick'])
  })
})

describe('openBorderMenu / 点选即应用', () => {
  it('选线型：按上次套用的边框位置立即应用', () => {
    const onPickStyle = vi.fn()
    const onApply = vi.fn()
    openBorderMenu(makeAnchor(), {
      kind: 'bottom',
      style: 'thin',
      color: null,
      onPickStyle,
      onPickColor: () => {},
      onApply,
    })
    const styles = shownMenu().querySelectorAll('.scloud-office-border-style')
    expect(styles.length).toBe(6)
    styles[3]!.dispatchEvent(new MouseEvent('click', { bubbles: true })) // dashed
    expect(onPickStyle).toHaveBeenCalledWith('dashed')
    // 关键：不必再点位置项 / 工具按钮主区
    expect(onApply).toHaveBeenCalledWith('bottom')
  })

  it('选颜色：同样立即应用（kind 缺省 all）', () => {
    const onPickColor = vi.fn()
    const onApply = vi.fn()
    openBorderMenu(makeAnchor(), {
      style: 'thin',
      onPickStyle: () => {},
      onPickColor,
      onApply,
    })
    const sw = shownMenu().querySelector('.scloud-office-swatch')! // 首个 = 无颜色（默认黑）
    sw.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(onPickColor).toHaveBeenCalledWith(null)
    expect(onApply).toHaveBeenCalledWith('all')
  })

  it('位置项点击仍然套用对应位置', () => {
    const onApply = vi.fn()
    openBorderMenu(makeAnchor(), { style: 'thin', onPickStyle: () => {}, onPickColor: () => {}, onApply })
    // 位置项按语义标记定位（顺序/数量会随面板迭代变化，不靠下标）
    const row = shownMenu().querySelector(
      '.scloud-office-bordermenu > .ctx-menu-item[data-kind="bottom"]',
    )!
    expect(row).not.toBeNull()
    row.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(onApply).toHaveBeenCalledWith('bottom')
  })
})

describe('openFontSizeGrid', () => {
  it('按档位平铺并标记当前字号；点击档位回调后关闭菜单', () => {
    const onPick = vi.fn()
    openFontSizeGrid(makeAnchor(), {
      sizes: [9, 10, 12, 14],
      current: 10,
      defaultLabel: '默认字号',
      onPick,
    })
    const cells = [...shownMenu().querySelectorAll('.scloud-office-sizegrid-cell')]
    expect(cells.length).toBe(5) // 4 档 + 默认字号

    const checked = shownMenu().querySelectorAll('.scloud-office-sizegrid-cell.is-checked')
    expect(checked.length).toBe(1)
    expect(checked[0]!.textContent).toBe('10')

    const c12 = cells.find((c) => c.textContent === '12')!
    c12.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(onPick).toHaveBeenCalledWith(12)
  })

  it('「默认字号」项回调 null，且默认态打勾', () => {
    const onPick = vi.fn()
    openFontSizeGrid(makeAnchor(), { sizes: [9], defaultLabel: '默认字号', onPick })
    const def = shownMenu().querySelector('.scloud-office-sizegrid-default') as HTMLElement
    expect(def.classList.contains('is-checked')).toBe(true)
    def.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(onPick).toHaveBeenCalledWith(null)
  })

  it('不传 defaultLabel 时不渲染默认项', () => {
    openFontSizeGrid(makeAnchor(), { sizes: [9, 12], onPick: () => {} })
    expect(shownMenu().querySelector('.scloud-office-sizegrid-default')).toBeNull()
    expect(shownMenu().querySelectorAll('.scloud-office-sizegrid-cell').length).toBe(2)
  })
})
