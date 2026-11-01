/**
 * 彻底删除后配额必须归还（迁移自早期一次性探针）。
 *
 * 不变量：上传 → 删除 → 清空回收站后，`usedBytes` 必须回落（最好归零）。
 * 这条最容易 silently 坏掉：删除只是打 deleted 标记，真正回收在清空/定时清理里，
 * 一旦漏掉配额归还，用户会看到"文件没了但空间也没还"，且随使用不断累积。
 *
 * 用**全新隔离用户**跑：配额是用户级累加量，复用老账号会被历史数据污染。
 */
import { adminClient, createUser, expect, fmt, sleep, suite, uploadSmall } from './harness.mjs';

const admin = await adminClient();
const { client: c, username, home } = await createUser(admin, 'e2equota');

await uploadSmall(c, home, 'one.txt', 'ONE-CONTENT');
const u1 = (await c.get('/auth/me')).data?.user?.usedBytes;
console.log('  usedBytes after upload =', u1);

suite('iso.delete');
const del = await c.post('/files/delete', { paths: [home + '/one.txt'] });
expect(del.ok, 'delete one.txt', fmt(del));
let tr = await c.get('/trash?page=1&pageSize=50');
let items = tr.data?.items || tr.data?.list || [];
expect(
  items.length === 1 && items[0].name === 'one.txt',
  '回收站里恰好 1 项',
  JSON.stringify(items.map((x) => x.name)),
);

suite('iso.empty');
const em = await c.post('/trash/empty', {});
expect(
  em.ok && em.data?.purged === 1 && em.data?.failed === 0,
  '清空回收站 purged=1 failed=0',
  JSON.stringify(em.data),
);
await sleep(1000);
tr = await c.get('/trash?page=1&pageSize=50');
items = tr.data?.items || tr.data?.list || [];
expect(items.length === 0, '清空后回收站为空', String(items.length));

const u2 = (await c.get('/auth/me')).data?.user?.usedBytes;
console.log(`  usedBytes: after-upload=${u1} after-purge=${u2} (user=${username})`);
expect(u2 < u1, '彻底删除后配额回收', `${u1} -> ${u2}`);
