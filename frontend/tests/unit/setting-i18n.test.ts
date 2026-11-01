/**
 * 设置项文案覆盖测试。
 *
 * 后端 setting_service.initSchema 是设置项的唯一事实来源，前端必须为每一项
 * 提供 `setting.<KEY>` 标签（以及可选的 `setting.<KEY>.hint` 提示）。
 *
 * 为什么值得单独立一条契约测试：未覆盖的项会**静默回落**到后端 desc ——
 * 而 desc 只有中文，于是英文界面下出现中文标签，不报错、不告警。
 * 键名写错（如把 BRAND_NAME 写成 setting.BRANDNAME）效果与"没写"完全一样，
 * 同样只能靠肉眼发现。这里把两种情况都挡在 CI 阶段。
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, it, expect } from 'vitest'

/** 相对 frontend/ 根目录定位（vitest 的 cwd 即项目根） */
const ROOT = process.cwd()
const LOCALE_DIR = path.resolve(ROOT, 'src/i18n/locales')
/** 后端 schema 与本测试跨项目，路径写死是刻意的：仓库一旦拆分该测试会失败，
 *  提醒重新建立契约，而不是悄无声息地退化成永远通过。 */
const SCHEMA_GO = path.resolve(ROOT, '../backend/internal/service/setting_service.go')

/** 从 Go 的 initSchema 字面量里抽出全部设置键（形如 `"KEY": {`） */
function readSchemaKeys(): string[] {
  const src = readFileSync(SCHEMA_GO, 'utf8')
  const keys = new Set<string>()
  for (const m of src.matchAll(/^\s*"([A-Z][A-Z0-9_]+)":\s*\{/gm)) {
    keys.add(m[1])
  }
  return [...keys].sort()
}

function loadLocale(name: 'zh-CN' | 'en-US'): Record<string, string> {
  return JSON.parse(readFileSync(path.join(LOCALE_DIR, `${name}.json`), 'utf8')) as Record<string, string>
}

const schemaKeys = readSchemaKeys()
const dicts = {
  'zh-CN': loadLocale('zh-CN'),
  'en-US': loadLocale('en-US'),
} as const
const locales = ['zh-CN', 'en-US'] as const

describe('设置项文案覆盖', () => {
  it('SETI18N-000: 能从后端 schema 解析出设置项', () => {
    // 解析失败意味着路径或 Go 源码书写格式变了 —— 此时下面几条会"假通过"，
    // 所以这里必须先断言抽出了东西。
    expect(schemaKeys.length).toBeGreaterThan(20)
  })

  it.each(locales)('SETI18N-001: %s 为每个设置项都提供了标签', (locale) => {
    const dict = dicts[locale]
    const missing = schemaKeys.filter((key) => dict[`setting.${key}`] === undefined)
    expect(missing).toEqual([])
  })

  it.each(locales)('SETI18N-002: %s 没有拼错或过期的孤儿文案键', (locale) => {
    const dict = dicts[locale]
    const valid = new Set(schemaKeys.flatMap((k) => [`setting.${k}`, `setting.${k}.hint`]))
    const orphans = Object.keys(dict).filter((k) => k.startsWith('setting.') && !valid.has(k))
    expect(orphans).toEqual([])
  })

  it('SETI18N-003: 中英两套的 setting.* 键集合完全一致', () => {
    const pick = (locale: (typeof locales)[number]) =>
      Object.keys(dicts[locale])
        .filter((k) => k.startsWith('setting.'))
        .sort()
    expect(pick('en-US')).toEqual(pick('zh-CN'))
  })

  it.each(locales)('SETI18N-004: %s 的文案均非空', (locale) => {
    const dict = dicts[locale]
    const empty = schemaKeys.flatMap((k) => [`setting.${k}`, `setting.${k}.hint`]).filter(
      (k) => dict[k] !== undefined && dict[k].trim() === '',
    )
    expect(empty).toEqual([])
  })
})
