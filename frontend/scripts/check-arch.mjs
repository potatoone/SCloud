#!/usr/bin/env node
/**
 * 架构门禁 — 分层依赖与循环依赖校验。
 *
 * 分层（序号越小越底层，只能依赖序号小于等于自己的层）：
 *   0 types        纯类型，无运行时依赖
 *   1 infra        core / lib / stores / i18n —— 基础设施带，带内允许互相依赖
 *   2 ui-primitive components/md、components/ui、components/widgets ——
 *                  被 80+ 模块当作原语使用的 UI 基础件，允许被 infra 引用
 *   3 components   其余业务组件
 *   4 pages        路由页面
 *   5 app          main.ts 等应用装配层，可引用任意层
 *   mock          演示数据旁路，任何层都可引用（运行时由 isMockDataEnabled 守卫）
 *
 * 检查项（全部为 error，会阻断构建）：
 *  1. 逆向依赖：低序号层引用了更高序号的层（如 lib → pages、components → pages）。
 *  2. 循环依赖：任意静态 import 环（type-only 导入不计，编译后被擦除）。
 *  3. 跨层相对路径：src 内部向上跨两级以上（../../）的相对导入必须改用 @/ 别名。
 *
 * 用法：
 *   node scripts/check-arch.mjs            # 门禁（有问题时非 0 退出）
 *   node scripts/check-arch.mjs --matrix   # 额外打印层间依赖矩阵
 *   node scripts/check-arch.mjs --json     # 机器可读输出
 */
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const SRC = join(ROOT, 'src')

const argv = process.argv.slice(2)
const SHOW_MATRIX = argv.includes('--matrix')
const AS_JSON = argv.includes('--json')

const rel = (p) => relative(ROOT, p).split('\\').join('/')

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) walk(p, out)
    else if (p.endsWith('.ts') && !p.endsWith('.d.ts')) out.push(p)
  }
  return out
}

/**
 * 被全仓当作"UI 原语"使用的 components 文件。
 * 它们只依赖 infra 层，允许被 infra 反向引用，否则 toast 一类基础能力
 * 要么下沉不动（依赖 createIcon），要么逼着 lib 去依赖整个 components 层。
 */
const UI_PRIMITIVES = new Set([
  'src/components/md.ts',
  'src/components/ui.ts',
  'src/components/widgets.ts',
])

/** 源码文件 → 分层名 */
function layerOf(file) {
  const r = rel(file)
  if (UI_PRIMITIVES.has(r)) return 'ui-primitive'
  const m = r.match(/^src\/([^/]+)\//)
  if (!m) return 'app'
  const seg = m[1]
  if (['core', 'lib', 'stores', 'i18n'].includes(seg)) return 'infra'
  if (['types', 'components', 'pages', 'mock'].includes(seg)) return seg
  return 'app'
}

/**
 * 层序号：越小越底层。
 * infra 与 ui-primitive 同为 1 —— 它们是同一条"基础设施带"，允许互相依赖
 * （toast 依赖 createIcon，而 lib/stores 又要弹 toast），强行分上下只会造假。
 */
const RANK = { types: 0, infra: 1, 'ui-primitive': 1, components: 2, pages: 3, mock: 4, app: 5 }
const rank = (l) => RANK[l] ?? 5

// ==========================================================================
// 1. 解析 import，构建依赖图
// ==========================================================================

const files = walk(SRC)
const nodes = new Map() // file -> { layer, imports: Set<file> }

/** 解析 import 说明符（只取静态 import/export … from） */
const IMPORT_RE = /(?:^|\n)\s*(?:import|export)\b[^'"\n]*?from\s*['"]([^'"]+)['"]/g
const BARE_IMPORT_RE = /(?:^|\n)\s*import\s*['"]([^'"]+)['"]/g
/** 纯类型导入：`import type … from` / `export type { … } from` —— 编译后被擦除，不构成运行时依赖 */
const isTypeOnlyStatement = (stmt) => /^\s*(?:import|export)\s+type\b/.test(stmt)

/** 把说明符解析成源码绝对路径；非源码依赖返回 null */
function resolveSpec(spec, fromFile) {
  if (spec.startsWith('@/')) return join(SRC, spec.slice(2))
  if (spec.startsWith('.')) {
    const base = resolve(dirname(fromFile), spec)
    return base.startsWith(SRC) ? base : null
  }
  return null
}

/** 补齐扩展名 / index */
function toFile(p) {
  const candidates = [p, `${p}.ts`, join(p, 'index.ts')]
  for (const c of candidates) {
    try {
      if (statSync(c).isFile()) return c
    } catch {
      /* 继续尝试下一个候选 */
    }
  }
  return null
}

const unresolved = []
for (const file of files) {
  const src = readFileSync(file, 'utf8').replace(/^﻿/, '')
  const imports = new Set()
  for (const m of src.matchAll(IMPORT_RE)) {
    if (isTypeOnlyStatement(m[0])) continue
    imports.add(m[1])
  }
  for (const m of src.matchAll(BARE_IMPORT_RE)) imports.add(m[1])

  const deps = new Set()
  for (const spec of imports) {
    const target = resolveSpec(spec, file)
    if (!target) continue // 第三方包 / 资源文件，不参与分层
    const resolved = toFile(target)
    if (!resolved) {
      unresolved.push(`${rel(file)} → ${spec}（无法解析到源码文件）`)
      continue
    }
    if (resolved === file) continue
    deps.add(resolved)
  }
  nodes.set(file, { layer: layerOf(file), imports: deps })
}

const errors = []
if (unresolved.length) {
  errors.push(`有 ${unresolved.length} 个 import 无法解析：\n` + unresolved.map((u) => `    ${u}`).join('\n'))
}

// ==========================================================================
// 2. 层间依赖矩阵 + 逆向依赖
// ==========================================================================

const matrix = new Map() // "from>to" -> count
const violations = []
for (const [file, node] of nodes) {
  for (const dep of node.imports) {
    const depNode = nodes.get(dep)
    if (!depNode) continue
    const key = `${node.layer}>${depNode.layer}`
    matrix.set(key, (matrix.get(key) ?? 0) + 1)

    // 同层允许；app 层（main.ts 等）允许引用任意层
    if (node.layer === depNode.layer || node.layer === 'app') continue
    // mock 是演示数据旁路，运行时由 isMockDataEnabled() 守卫，任何层都可引用
    if (depNode.layer === 'mock') continue
    if (rank(node.layer) < rank(depNode.layer)) {
      const hint = depNode.layer === 'pages' ? '（页面请用 windowManager 的异步 render 或 core/lazy-page 动态加载）' : ''
      violations.push(`逆向依赖：${rel(file)} [${node.layer}] → ${rel(dep)} [${depNode.layer}]${hint}`)
    }
  }
}

if (violations.length) {
  errors.push(
    `有 ${violations.length} 处违反分层：\n` + [...new Set(violations)].map((v) => `    ${v}`).join('\n'),
  )
}

// ==========================================================================
// 3. 循环依赖（DFS 求简单环）
// ==========================================================================

const cycles = []
const state = new Map() // 0 未访问 / 1 在栈 / 2 已完成
const stack = []

function dfs(node) {
  state.set(node, 1)
  stack.push(node)
  for (const dep of nodes.get(node)?.imports ?? []) {
    if (!nodes.has(dep)) continue
    const s = state.get(dep) ?? 0
    if (s === 1) {
      const start = stack.indexOf(dep)
      cycles.push(stack.slice(start).concat(dep).map(rel))
    } else if (s === 0) {
      dfs(dep)
    }
  }
  stack.pop()
  state.set(node, 2)
}
for (const file of nodes.keys()) if ((state.get(file) ?? 0) === 0) dfs(file)

if (cycles.length) {
  errors.push(
    `发现 ${cycles.length} 个 import 环：\n` +
      cycles
        .slice(0, 20)
        .map((c) => '    ' + c.join(' → '))
        .join('\n') +
      (cycles.length > 20 ? `\n    …（共 ${cycles.length} 个）` : ''),
  )
}

// ==========================================================================
// 4. 跨目录相对导入
// ==========================================================================

const relImportIssues = []
for (const file of nodes.keys()) {
  const src = readFileSync(file, 'utf8').replace(/^﻿/, '')
  for (const m of src.matchAll(IMPORT_RE)) {
    const spec = m[1]
    // 只拦"向上跨两级以上"的相对导入：同一特性目录内的 '../x' 是正常写法，
    // 但 '../../y' 会越过特性边界，移到别处就断链，必须走 @/ 别名。
    if (!/^\.\.[\\/]/.test(spec) || !spec.split(/[\\/]/).includes('..')) continue
    const depth = (spec.match(/\.\./g) ?? []).length
    if (depth < 2) continue
    relImportIssues.push(`${rel(file)} 用了跨两级以上的相对导入 '${spec}'，请改用 @/ 别名`)
  }
}
if (relImportIssues.length) {
  errors.push(
    `有 ${relImportIssues.length} 处跨两级以上相对导入：\n` +
      [...new Set(relImportIssues)].map((v) => `    ${v}`).join('\n'),
  )
}

// ==========================================================================
// 5. 输出
// ==========================================================================

const ok = errors.length === 0
const sortedMatrix = [...matrix.entries()].sort((a, b) => (b[1] - a[1]))

if (AS_JSON) {
  console.log(JSON.stringify({ ok, errors, cycles, matrix: sortedMatrix }, null, 2))
} else {
  if (SHOW_MATRIX) {
    console.log('层间依赖（from → to : 边数，仅列同层以外）：')
    for (const [key, count] of sortedMatrix) {
      const [from, to] = key.split('>')
      if (from !== to) console.log(`    ${from.padEnd(11)} → ${to.padEnd(11)} ${count}`)
    }
    console.log('')
  }
  console.log(`架构门禁：${nodes.size} 个模块 / ${files.length} 个文件`)
  for (const e of errors) console.error(`\n[ERROR] ${e}`)
  console.log(ok ? '\n架构校验通过。' : `\n架构校验失败：${errors.length} 组问题。`)
}

process.exit(ok ? 0 : 1)
