/**
 * 覆盖写必须带乐观锁基准（迁移自早期一次性探针）。
 *
 * 不变量：`PUT /files/content` 缺 `baseUpdatedAt` 或用过期基准都必须被拒。
 * 少了它，两个客户端同时编辑同一文件会**静默互相覆盖**（后写的赢、先写的丢），
 * 且没有任何冲突提示。
 *
 * 错误码：缺基准 = ErrCodeMissingWriteBase(4006)，基准过期 = ErrCodeFileConflict(3005)；
 * 这里只断言"没写进去"——两种被拒都算数。
 */
import { adminClient, createUser, expect, fmt, suite, uploadSmall } from './harness.mjs';

const admin = await adminClient();
const { client: c, home } = await createUser(admin, 'e2elock');

suite('content.optimistic-lock');
await uploadSmall(c, home, 'lock.txt', 'v1-content');

const meta0 = await c.get(`/files/meta?path=${encodeURIComponent(home + '/lock.txt')}`);
console.log('  meta =>', JSON.stringify(meta0.data)?.slice(0, 160));

// 1. 完全不带 baseUpdatedAt
const noBase = await c.put('/files/content', { path: home + '/lock.txt', content: 'v2-no-base' });
expect(!noBase.ok, '缺失 baseUpdatedAt 被拒', fmt(noBase));

// 2. 带过期的 baseUpdatedAt
const stale = new Date(Date.now() - 10 * 60 * 1000).toISOString();
const staleReq = await c.put('/files/content', {
  path: home + '/lock.txt',
  content: 'v3-stale-base',
  baseUpdatedAt: stale,
});
expect(!staleReq.ok, '过期 baseUpdatedAt 被拒(冲突检测生效)', fmt(staleReq));

// 3. 内容必须仍是 v1 —— 被拒的请求不能留下副作用
const res = await c.get(`/files/content?path=${encodeURIComponent(home + '/lock.txt')}`);
const final = String(res.data?.content ?? res.data ?? '');
expect(final.includes('v1-content'), '被拒的两次写入都没改动内容', final.slice(0, 40));
