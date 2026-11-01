/**
 * 语言包契约测试。
 *
 * scripts/check-i18n.mjs 负责"源码 ↔ 语言包"的静态一致性，这里负责
 * "语言包自身"的契约 —— 两者互补：脚本在 CI 命令行跑，测试随 vitest 跑，
 * 开发者本地 `pnpm test` 就能发现语言包被改坏。
 *
 * 覆盖：
 *   - 各语言 key 集合一致（曾有 10 个 key 只在 zh-CN 里，英文界面直接显示键名）
 *   - 值非空且为字符串
 *   - 占位符 {name} 在中英之间一致（漂移会导致英文界面残留 {xxx}）
 *   - config.ts 声明的语言与 locales/ 下的文件一一对应
 *   - t() 的行为契约：缺 key 回落键名；传 default 时用 default
 */
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { describe, it, expect } from 'vitest'
import { locales, isValidLocale } from '@/i18n/config'
import { initI18n, t } from '@/stores/i18n-store'

const LOCALE_DIR = path.resolve(process.cwd(), 'src/i18n/locales')

function loadLocale(name: string): Record<string, string> {
  return JSON.parse(readFileSync(path.join(LOCALE_DIR, `${name}.json`), 'utf8')) as Record<string, string>
}

const files = readdirSync(LOCALE_DIR)
  .filter((f) => f.endsWith('.json'))
  .map((f) => f.slice(0, -'.json'.length))
  .sort()

const dicts = new Map(files.map((f) => [f, loadLocale(f)]))
const BASE = 'zh-CN'
const baseKeys = Object.keys(dicts.get(BASE) ?? {}).sort()

/** 抽出文案里的占位符名并排序，供比较 */
function placeholders(text: string): string[] {
  return [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort()
}

describe('语言包契约', () => {
  it('I18N-001: locales/ 下的语言与 config.ts 的声明完全对应', () => {
    expect(files).toEqual([...locales].sort())
    for (const l of locales) expect(isValidLocale(l)).toBe(true)
  })

  it('I18N-002: 语言包非空', () => {
    expect(baseKeys.length).toBeGreaterThan(100)
  })

  it.each(files)('I18N-003: %s 的 key 集合与基准语言完全一致', (locale) => {
    expect(Object.keys(dicts.get(locale) ?? {}).sort()).toEqual(baseKeys)
  })

  it.each(files)('I18N-004: %s 的值均为非空字符串', (locale) => {
    const dict = dicts.get(locale) ?? {}
    const bad = Object.entries(dict)
      .filter(([, v]) => typeof v !== 'string' || v.trim() === '')
      .map(([k]) => k)
    expect(bad).toEqual([])
  })

  it.each(files)('I18N-005: %s 的占位符与基准语言一致', (locale) => {
    const base = dicts.get(BASE)
    const dict = dicts.get(locale)
    if (!base || !dict) throw new Error('语言包未加载')
    const drifted = Object.keys(base).filter(
      (k) => placeholders(base[k]).join(',') !== placeholders(dict[k]).join(','),
    )
    expect(drifted).toEqual([])
  })
})

describe('翻译函数行为', () => {
  it('I18N-010: 已存在的 key 能取到文案', async () => {
    await initI18n('zh-CN')
    expect(t('app.name')).toBe('SCloud')
  })

  it('I18N-011: 缺失的 key 回落为键名本身', () => {
    expect(t('definitely.missing.key')).toBe('definitely.missing.key')
  })

  it('I18N-012: 缺失的 key 有 default 时用 default（而不是把键名显示给用户）', () => {
    expect(t('definitely.missing.key', { default: '兜底文案' })).toBe('兜底文案')
  })

  it('I18N-013: 存在占位符时按参数替换', async () => {
    await initI18n('zh-CN')
    expect(t('file.selected', { count: 3 })).toBe('已选择 3 项')
  })
})
