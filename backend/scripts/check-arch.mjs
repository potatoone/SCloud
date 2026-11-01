#!/usr/bin/env node
/**
 * K29 后端分层门禁：handler 层不得新增对 repository 的直接依赖。
 *
 * 背景：`internal/http/handler` 直接 import `internal/repository` 会让 HTTP 层
 * 绕过 service 的业务规则（权限、审计、配额），也让 handler 单测必须构造真实
 * 仓储。前端已有 `check-arch.mjs`，后端此前没有对应门禁。
 *
 * 现状是历史包袱：下列 5 个 handler 仍直连仓储。本门禁不要求一次性重构，
 * 而是用**显式例外清单**冻结存量，阻止新增违规。
 *
 * 用法：node scripts/check-arch.mjs
 * 退出码：0 = 通过；1 = 出现未登记的直连。
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const handlerDir = join(root, 'internal', 'http', 'handler')

/** 存量例外：只减不增。重构后请从清单删除，不要为新文件添加。 */
const ALLOW = new Set([
  'admin_handler.go',
  'favorite_handler.go',
  'file_handler.go',
  'recycle_handler.go',
  'share_handler.go',
])

const violations = []
for (const name of readdirSync(handlerDir)) {
  if (!name.endsWith('.go') || name.endsWith('_test.go')) continue
  const src = readFileSync(join(handlerDir, name), 'utf8')
  if (!src.includes('"scloud/internal/repository"')) continue
  if (!ALLOW.has(name)) violations.push(name)
}

if (violations.length > 0) {
  console.error('[check-arch] handler 层新增了对 repository 的直接依赖：')
  for (const f of violations) console.error(`  - internal/http/handler/${f}`)
  console.error('  请改为依赖 service 层接口；确属必要时更新 scripts/check-arch.mjs 的例外清单并说明理由。')
  process.exit(1)
}

console.log(`[check-arch] OK（存量例外 ${ALLOW.size} 个文件，无新增违规）`)
