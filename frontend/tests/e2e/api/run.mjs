/**
 * API 级端到端用例的入口：依次执行同目录下所有 `*.spec.mjs` 并汇总。
 *
 *   cd frontend
 *   SCLOUD_E2E_ADMIN_PASS=... node tests/e2e/api/run.mjs
 *   # 或：pnpm test:e2e
 *
 * 每个 spec 自己 import harness 里的 `results`（ESM 单例，跨文件累计），
 * 所以汇总只需读同一个数组。
 *
 * **不进 CI**：这类用例要一套真实栈（后端 + Postgres + Redis），CI 里只有
 * `collab` job 起得起；它们是"排查时手动跑"的资产，不是门禁。
 */
import { readdir } from 'node:fs/promises';

import { results } from './harness.mjs';

const dir = new URL('.', import.meta.url);
const files = (await readdir(dir)).filter((f) => f.endsWith('.spec.mjs')).sort();

if (files.length === 0) {
  console.error('没有找到 *.spec.mjs');
  process.exit(1);
}

let crashed = 0;
for (const f of files) {
  console.log(`\n===== ${f} =====`);
  const before = results.length;
  try {
    // 直接用 file: URL —— 不要用 .pathname 再转一次（Windows 会拼出 C:\C:\...）
    await import(new URL(f, dir).href);
  } catch (err) {
    crashed++;
    console.log(`[ERROR] ${f} 执行中断: ${err instanceof Error ? err.message : err}`);
    results.push({ suite: f, kind: 'FAIL', name: 'spec 执行中断', detail: String(err?.message ?? err) });
    continue;
  }
  console.log(`  (${results.length - before} 条断言)`);
}

const p = results.filter((x) => x.kind === 'PASS').length;
const fl = results.filter((x) => x.kind === 'FAIL').length;
const w = results.filter((x) => x.kind === 'WARN').length;

console.log('\n================ SUMMARY ================');
console.log(`specs=${files.length}  PASS=${p}  FAIL=${fl}  WARN=${w}`);
if (fl) {
  console.log('\n---- FAILURES ----');
  for (const x of results.filter((x) => x.kind === 'FAIL')) {
    console.log(`  [${x.suite}] ${x.name} :: ${x.detail}`);
  }
}
process.exit(fl || crashed ? 1 : 0);
