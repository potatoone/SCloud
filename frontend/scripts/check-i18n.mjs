#!/usr/bin/env node
/**
 * i18n 门禁 — 语言包与源码调用的静态一致性校验。
 *
 * 检查项（error 会阻断构建）：
 *  1. locales/ 下的语言包与 src/i18n/config.ts 的 locales 列表一一对应。
 *  2. 各语言包的 key 集合完全一致（不允许"中文有英文没有"）。
 *  3. 值是字符串且非空。
 *  4. 占位符（{name}）在中英两包之间一致 —— 占位符漂移会导致英文界面
 *     出现未替换的 {xxx}。
 *  5. 源码里静态可解析的 t('a.b') 一定能在语言包里找到。
 *
 * 检查项（warning，--strict 下升级为 error）：
 *  6. 动态 key 无法被静态证明存在：
 *     - 模板字符串 t(`a.b.${x}`)：取静态前缀 "a.b."，语言包里必须存在该前缀的
 *       key；一个都没有就是真 bug（页面会直接显示键名）。
 *     - 变量 t(var)：若本文件里能找到 key 形态的字面量（常量表如
 *       `{ labelKey: 'file.sortName' }`），视为"字面量已受第 5 项校验"而放行；
 *       找不到则告警，需登记到 scripts/i18n-dynamic-allowlist.json。
 *  7. 语言包里定义了但源码从未引用的 key（死文案）。
 *
 * 用法：
 *   node scripts/check-i18n.mjs            # 常规门禁
 *   node scripts/check-i18n.mjs --strict   # 警告同样阻断
 *   node scripts/check-i18n.mjs --json     # 机器可读输出
 */
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const SRC = join(ROOT, 'src')
const LOCALES_DIR = join(SRC, 'i18n', 'locales')
const CONFIG_TS = join(SRC, 'i18n', 'config.ts')
const ALLOWLIST = join(ROOT, 'scripts', 'i18n-dynamic-allowlist.json')

const argv = process.argv.slice(2)
const STRICT = argv.includes('--strict')
const AS_JSON = argv.includes('--json')

/** 统一用 POSIX 相对路径输出，避免 Windows 反斜杠让快照不稳定 */
const rel = (p) => relative(ROOT, p).split('\\').join('/')

/** JSON 可能带 BOM（Windows 编辑器常见），先剥离再解析 */
function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8').replace(/^﻿/, ''))
}

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) walk(p, out)
    else out.push(p)
  }
  return out
}

// ==========================================================================
// 1. 语言包加载
// ==========================================================================

/** 从 config.ts 里读出 locales 数组，保证"声明的语言"与"实际文件"不漂移 */
function readDeclaredLocales() {
  const src = readFileSync(CONFIG_TS, 'utf8').replace(/^﻿/, '')
  const m = src.match(/export\s+const\s+locales\s*=\s*\[([^\]]*)\]/)
  if (!m) throw new Error(`无法从 ${rel(CONFIG_TS)} 解析 locales 数组`)
  return [...m[1].matchAll(/['"]([^'"]+)['"]/g)].map((x) => x[1])
}

const declared = readDeclaredLocales()
const present = readdirSync(LOCALES_DIR)
  .filter((f) => f.endsWith('.json'))
  .map((f) => f.slice(0, -'.json'.length))

const packs = new Map()
for (const locale of present) packs.set(locale, readJson(join(LOCALES_DIR, `${locale}.json`)))

const errors = []
const warnings = []
const stats = { keys: 0, locales: present.length, staticCalls: 0, dynamicCalls: 0 }

// ==========================================================================
// 2. 语言包之间的对称性
// ==========================================================================

for (const locale of declared) {
  if (!packs.has(locale)) errors.push(`config.ts 声明了语言 ${locale}，但 locales/ 下缺少 ${locale}.json`)
}
for (const locale of present) {
  if (!declared.includes(locale)) errors.push(`locales/${locale}.json 存在，但未登记到 config.ts 的 locales`)
}

// 以第一个声明的语言为基准
const base = declared.find((l) => packs.has(l))
if (base) {
  const baseKeys = Object.keys(packs.get(base))
  stats.keys = baseKeys.length
  for (const locale of declared) {
    const pack = packs.get(locale)
    if (!pack) continue
    const keys = Object.keys(pack)
    const missing = baseKeys.filter((k) => !(k in pack))
    const extra = keys.filter((k) => !(k in packs.get(base)))
    if (missing.length) {
      errors.push(`${locale} 缺少 ${missing.length} 个 key：${missing.slice(0, 20).join(', ')}${missing.length > 20 ? ' …' : ''}`)
    }
    if (extra.length) {
      errors.push(`${locale} 多出 ${extra.length} 个 key：${extra.slice(0, 20).join(', ')}${extra.length > 20 ? ' …' : ''}`)
    }
    if (new Set(keys).size !== keys.length) errors.push(`${locale} 存在重复 key（JSON 对象字面量重复键）`)
  }

  // ---- 值类型 / 空值 / 占位符一致性 ----
  const PLACEHOLDER = /\{(\w+)\}/g
  for (const [key, value] of Object.entries(packs.get(base))) {
    if (typeof value !== 'string') errors.push(`${base}: ${key} 的值不是字符串（语言包必须是扁平 key → string）`)
    else if (value.trim() === '') errors.push(`${base}: ${key} 的值为空字符串`)

    const basePh = [...String(value).matchAll(PLACEHOLDER)].map((m) => m[1]).sort()
    for (const locale of declared) {
      const pack = packs.get(locale)
      if (!pack || locale === base) continue
      const other = pack[key]
      if (typeof other !== 'string') continue
      const otherPh = [...other.matchAll(PLACEHOLDER)].map((m) => m[1]).sort()
      if (basePh.join(',') !== otherPh.join(',')) {
        errors.push(`占位符不一致 ${key}：${base}=[${basePh.join(',')}] ${locale}=[${otherPh.join(',')}]`)
      }
    }
  }
}

// ==========================================================================
// 3. 扫描源码里的 t() 调用
// ==========================================================================

// 连同 tests/ 一起扫描：只扫 src/ 会把"仅被测试引用"的 key 误报成死文案，
// 照着删就会让用例红掉（真实事故：app.name 只在 i18n-gate.test.ts 里被断言，
// 却被判为未引用而清掉）。测试也是引用方 —— 它引用不到的 key 才真是死文案。
const srcFiles = [...walk(SRC), ...walk(join(ROOT, 'tests'))].filter((f) => f.endsWith('.ts'))

/** 语言包里所有 key，用于"字符串字面量即引用"的判定 */
const allKeys = new Set(Object.keys(packs.get(base) ?? {}))

const usedKeys = new Set()
/**
 * 仅由 src/ 引用的 key。
 * 与 usedKeys 分开设：测试里会故意调用不存在的 key 来断言"回落为键名"
 * （如 I18N-011 的 definitely.missing.key），这类引用不能算进"缺失 key"，
 * 否则门禁会因为一条负向断言而判定构建失败。
 */
const usedKeysSrc = new Set()
/** 每个文件里出现过的"key 形态字面量"，用于证明 t(var) 的取值来自常量表 */
const fileKeyLiterals = new Map()
/** 动态调用：{ file, line, text, kind: 'template' | 'identifier', prefix } */
const dynamicHits = []
/** 形如 'a.b.c' 的字符串字面量（常量表里的 labelKey / nameKey 等） */
const LITERAL_KEY = /^[a-z][a-zA-Z0-9]*(?:\.[a-zA-Z0-9]+)+$/
/** 注释行：块注释 * …、// …、/* … */
const isComment = (line) => /^\s*(\*|\/\/|\/\*)/.test(line)

// 模板字符串里的静态前缀：`office.kind.${kind}` → 'office.kind.'
const TEMPLATE_PREFIX = /\bt\(\s*`([^`$]*)\$\{/

for (const file of srcFiles) {
  const src = readFileSync(file, 'utf8').replace(/^﻿/, '')
  const lines = src.split(/\r?\n/)
  const rfile = rel(file)
  const literals = new Set()
  fileKeyLiterals.set(rfile, literals)
  const isTest = rfile.startsWith('tests/')
  /** 记录一次引用；src/ 的引用额外进 usedKeysSrc（参与缺失校验） */
  const markUsed = (k) => {
    usedKeys.add(k)
    if (!isTest) usedKeysSrc.add(k)
  }

  lines.forEach((line, i) => {
    // 常量表里的 key 字面量（labelKey: 'file.sortName' 等）
    for (const m of line.matchAll(/['"]([^'"]+)['"]/g)) {
      if (LITERAL_KEY.test(m[1]) && allKeys.has(m[1])) {
        markUsed(m[1])
        literals.add(m[1])
      }
    }
    if (isComment(line)) return

    // 静态：t('a.b')
    for (const m of line.matchAll(/\bt\(\s*['"]([^'"]+)['"]/g)) {
      stats.staticCalls++
      markUsed(m[1])
    }
    // 动态一：模板字符串 t(`a.b.${x}`) —— 静态前缀必须能命中语言包
    for (const m of line.matchAll(new RegExp(TEMPLATE_PREFIX, 'g'))) {
      stats.dynamicCalls++
      dynamicHits.push({ file: rfile, line: i + 1, text: line.trim().slice(0, 120), kind: 'template', prefix: m[1] })
    }
    // 动态二：变量 t(var)
    for (const m of line.matchAll(/\bt\(\s*([a-zA-Z_$][\w$]*)\s*[,)]/g)) {
      stats.dynamicCalls++
      dynamicHits.push({ file: rfile, line: i + 1, text: line.trim().slice(0, 120), kind: 'identifier' })
    }
  })
}

// ---- 动态 key 的可证性判定 ----
const allowlist = readJson(ALLOWLIST)
/**
 * 显式豁免：文件路径 → { reason, prefixes }。
 * prefixes 里的前缀对应的 key 视为"已使用"，避免后端驱动的动态键被误报成死文案。
 * 值写成字符串时等价于 { reason: 该字符串, prefixes: [] }。
 */
const waived = new Map(
  Object.entries(allowlist.exceptions ?? {}).map(([file, v]) => [
    file,
    typeof v === 'string' ? { reason: v, prefixes: [] } : { reason: v.reason ?? '', prefixes: v.prefixes ?? [] },
  ]),
)
for (const { prefixes } of waived.values()) {
  for (const key of allKeys) {
    if (prefixes.some((p) => key.startsWith(p))) {
      usedKeys.add(key)
      usedKeysSrc.add(key)
    }
  }
}

const uncovered = []
for (const hit of dynamicHits) {
  if (waived.has(hit.file)) continue
  if (hit.kind === 'template') {
    // 前缀为空（如 t(`${x}.title`)）或语言包里没有任何该前缀的 key → 真 bug
    const matched = hit.prefix ? [...allKeys].filter((k) => k.startsWith(hit.prefix)) : []
    if (!hit.prefix || matched.length === 0) {
      uncovered.push(`${hit.file}:${hit.line}  ${hit.text}   （前缀 "${hit.prefix}" 在语言包里无匹配）`)
    } else {
      for (const k of matched) usedKeys.add(k)
    }
  } else if ((fileKeyLiterals.get(hit.file) ?? new Set()).size === 0) {
    // t(var) 但本文件找不到任何 key 字面量 —— 取值来源不明
    uncovered.push(`${hit.file}:${hit.line}  ${hit.text}   （本文件无 key 字面量，取值来源不明）`)
  }
}
if (uncovered.length) {
  warnings.push(
    `有 ${uncovered.length} 处动态 t() 无法静态证明 key 存在（需人工确认或登记豁免）：\n` +
      uncovered.map((h) => `    ${h}`).join('\n'),
  )
}

// ---- 静态 key 是否都存在（只看 src/：测试里的负向断言不算缺失）----
const missingKeys = [...usedKeysSrc].filter((k) => !allKeys.has(k)).sort()
if (missingKeys.length) {
  errors.push(
    `源码引用了 ${missingKeys.length} 个语言包里不存在的 key：\n` +
      missingKeys.map((k) => `    ${k}`).join('\n'),
  )
}

// ---- 死文案 ----
const unused = [...allKeys].filter((k) => !usedKeys.has(k)).sort()
if (unused.length) {
  warnings.push(
    `语言包里有 ${unused.length} 个未被引用（疑似死文案）的 key：\n` +
      unused.slice(0, 30).map((k) => `    ${k}`).join('\n') +
      (unused.length > 30 ? `\n    …（共 ${unused.length} 个）` : ''),
  )
}

// ==========================================================================
// 4. 输出
// ==========================================================================

const problems = STRICT ? [...errors, ...warnings] : errors
const ok = problems.length === 0

if (AS_JSON) {
  console.log(
    JSON.stringify(
      { ok, strict: STRICT, stats, errors, warnings, missingKeys, unused, uncovered },
      null,
      2,
    ),
  )
} else {
  console.log(
    `i18n 门禁：${present.length} 个语言包 / ${stats.keys} 个 key / ` +
      `${stats.staticCalls} 处静态 t() / ${stats.dynamicCalls} 处动态 t()`,
  )
  if (STRICT) console.log('（--strict：警告同样阻断）')
  for (const e of errors) console.error(`\n[ERROR] ${e}`)
  for (const w of warnings) console.warn(`\n[WARN] ${w}`)
  console.log(ok ? '\ni18n 校验通过。' : `\ni18n 校验失败：${problems.length} 个问题。`)
}

process.exit(ok ? 0 : 1)
