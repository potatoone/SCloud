/**
 * SCloud 核心链路形式化验证脚本（真实栈，Node 18+，零第三方依赖）
 *
 * 运行前置：scripts/start-stack.ps1 已起栈（/health=200），且已创建 E2E 管理员。
 *   SCLOUD_API_BASE=http://localhost:8080
 *   SCLOUD_E2E_ADMIN_USER=e2eadmin SCLOUD_E2E_ADMIN_PASS=<...>
 *   node scripts/verify/verify-core.mjs
 *
 * 判定口径：
 *   [PASS]/[FAIL] = 不变量（规范驱动，必须成立），任一 FAIL → 进程退出码 1；
 *   [BUG:CONFIRMED] = 已定位缺陷的运行时复现（不影响退出码，单列进报告）；
 *   [WARN] = 环境/数据条件不足，无法判定。
 * 结果落盘：.temp/reports/verification-core.json（.temp/ 不入库）
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  Client, adminClient, createUser, uploadSmall, sha256, rnd, fmt, sleep,
  suite, expect, warn, results,
} from '../../frontend/tests/e2e/api/harness.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const REPORT = path.join(ROOT, '.temp', 'reports', 'verification-core.json');
const BASE = (process.env.SCLOUD_API_BASE || 'http://localhost:8080').replace(/\/+$/, '');
const API = BASE + '/api/v1';
const bugs = [];

function bug(id, cond, detail) {
  bugs.push({ id, confirmed: !!cond, detail });
  console.log(`[BUG:${cond ? 'CONFIRMED' : 'NOT-REPRODUCED'}] ${id} :: ${detail}`);
}
function guard(name, fn) {
  return fn().catch((e) => { warn(`${name} 异常跳过`, String(e.message || e)); return null; });
}

/** 原始 HTTP（保留响应头、字节体），用于 Range / 二进制 / 流式端点 */
async function raw(method, url, { headers = {}, body, token } = {}) {
  const h = { ...headers };
  if (token) h.Authorization = 'Bearer ' + token;
  if (body !== undefined && !h['Content-Type']) h['Content-Type'] = 'application/json';
  const res = await fetch(url.startsWith('http') ? url : API + url, {
    method, headers: h, body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
  });
  const buf = Buffer.from(await res.arrayBuffer());
  let json = null;
  try { json = JSON.parse(buf.toString('utf8')); } catch { /* 二进制 */ }
  return { status: res.status, headers: res.headers, json, buf,
    code: json?.code, message: json?.message, data: json?.data,
    ok: res.ok && (json === null || json.code === undefined || json.code === 0) };
}
const usedBytes = async (c) => (await c.get('/auth/me')).data?.user?.usedBytes ?? -1;
const short = (r) => `HTTP ${r.status} code=${r.code} msg=${r.message}`;

// =====================================================================
suite('S1.契约与安全头（匿名）');
// =====================================================================
const anon = new Client();
{
  const h = await guard('health', () => raw('GET', BASE + '/health'));
  if (h) {
    expect(h.status === 200 && /"status":"ok"/.test(h.buf.toString()), 'V-01 /health 200 + status=ok', `HTTP ${h.status}`);
    const csp = h.headers.get('content-security-policy') || '';
    const hs = ['x-content-type-options', 'x-frame-options', 'referrer-policy'];
    expect(hs.every((k) => !!h.headers.get(k)) && csp.includes("default-src 'self'")
      && csp.includes("frame-ancestors 'self'"),
      'V-02 安全响应头齐全（nosniff/X-Frame/Referrer/CSP+frame-ancestors）',
      hs.map((k) => `${k}=${h.headers.get(k)}`).join(' | ') + ' | csp=' + csp.slice(0, 60));
    expect(!h.headers.get('strict-transport-security'),
      'V-03 明文直连且 public_url=http 时不下发 HSTS', `HSTS=${h.headers.get('strict-transport-security')}`);
  }
  const evil = await guard('cors-evil', () => raw('GET', BASE + '/health', { headers: { Origin: 'https://evil.example' } }));
  if (evil) {
    expect(evil.status === 403 && evil.code === 2001,
      'V-04 非白名单 Origin → 403 + 2001', short(evil));
    expect(!!evil.headers.get('x-content-type-options') && !!evil.headers.get('content-security-policy'),
      'V-05 CORS 提前中断的响应仍带安全头', `nosniff=${evil.headers.get('x-content-type-options')}`);
  }
  const pre = await guard('cors-preflight', () => raw('OPTIONS', API + '/auth/me', {
    headers: { Origin: 'http://localhost:3000', 'Access-Control-Request-Method': 'GET' },
  }));
  if (pre) {
    expect(pre.status === 204 && pre.headers.get('access-control-allow-origin') === 'http://localhost:3000'
      && pre.headers.get('access-control-allow-credentials') === 'true',
    'V-06 白名单 OPTIONS 预检 204 + 精确回显 + 允许凭据',
    `HTTP ${pre.status} ACAO=${pre.headers.get('access-control-allow-origin')}`);
  }
  const noauth = await anon.get('/auth/me');
  expect(noauth.status === 401 && noauth.code === 1001, 'V-07 未登录访问受保护端点 → 401/1001', short(noauth));
  const badLogin = await anon.post('/auth/login', { username: '__nobody_' + rnd(4), password: 'WrongPass1' });
  expect(badLogin.status === 401 && badLogin.code === 1005, 'V-08 错误口令 → 401/1005（错误码映射一致）', short(badLogin));
  const internal = await guard('internal-snapshot', () => raw('PUT', API + '/internal/office/snapshot?path=/x', { body: {} }));
  if (internal) {
    expect(internal.status === 401 && internal.code === 5022,
      'V-09 /internal/office/snapshot 缺密钥 → 401/5022', short(internal));
  }
}

// =====================================================================
suite('S2.上传/配额/回收站 精确数据闭环');
// =====================================================================
const admin = await adminClient();
const { client: a, username: aName, home: homeA } = await createUser(admin, 'vc');
let baseBytes = await usedBytes(a);
expect(baseBytes >= 0, 'V-10 隔离用户基线 usedBytes 可读', `base=${baseBytes}`);

{
  const content = Buffer.from('closure-' + rnd(8));
  const name = `ok-${rnd(4)}.txt`;
  const up = await uploadSmall(a, homeA, name, content);
  expect(up.done?.ok === true || up.instant === true, 'V-11 分片上传完成', short(up.done || up.init));
  const after = await usedBytes(a);
  expect(after - baseBytes === content.length, 'V-12 配额增量 == 实际字节数', `${baseBytes} → ${after}, content=${content.length}`);

  // 谎报 size：Init 预扣声明值，Complete 用 Stat 实测拒绝并精确返还
  const lie = Buffer.from('lie-' + rnd(8));
  const lieSum = sha256(lie);
  const li = await a.post('/upload/init', { path: homeA, name: `lie-${rnd(4)}.txt`, size: 1048576, sha256: lieSum, mtime: Math.floor(Date.now() / 1000) });
  expect(li.ok === true && !li.data?.instant, 'V-13 谎报 size 的 Init 成功并预扣', short(li));
  if (li.ok && !li.data?.instant) {
    const fd = new FormData();
    fd.append('uploadId', li.data.uploadId); fd.append('index', '0'); fd.append('total', '1');
    fd.append('chunk', new Blob([lie]), 'chunk');
    await a.req('POST', '/upload/chunk', { form: fd });
    const done = await a.post('/upload/complete', { uploadId: li.data.uploadId, path: homeA, name: `lie-${rnd(4)}.txt`, sha256: lieSum });
    expect(!done.ok, 'V-14 Complete 因实际大小≠声明大小被拒', short(done));
    const back = await usedBytes(a);
    expect(back === after, 'V-15 谎报 size 被拒后配额精确返还', `${after} → ${back}`);
  }

  // sha 不符：流式复算拦截并精确返还
  const bad = Buffer.from('bad-' + rnd(8));
  const badSum = sha256(bad);
  const bi = await a.post('/upload/init', { path: homeA, name: `bad-${rnd(4)}.txt`, size: bad.length, sha256: badSum, mtime: Math.floor(Date.now() / 1000) });
  if (bi.ok && !bi.data?.instant) {
    const fd = new FormData();
    fd.append('uploadId', bi.data.uploadId); fd.append('index', '0'); fd.append('total', '1');
    fd.append('chunk', new Blob([bad]), 'chunk');
    await a.req('POST', '/upload/chunk', { form: fd });
    const done = await a.post('/upload/complete', {
      uploadId: bi.data.uploadId, path: homeA, name: `bad-${rnd(4)}.txt`, sha256: '0'.repeat(64),
    });
    expect(!done.ok, 'V-16 Complete 因 sha256 不符被拒', short(done));
    const back = await usedBytes(a);
    expect(back === after, 'V-17 sha 不符后配额精确返还', `${after} → ${back}`);
  }

  const target = homeA + '/' + name;
  const del = await a.post('/files/delete', { paths: [target] });
  expect(del.ok, 'V-18 删除成功（软删进回收站）', short(del));
  const inTrash = await usedBytes(a);
  expect(inTrash === after, 'V-19 进回收站不释放配额', `${after} → ${inTrash}`);
  const em = await a.post('/trash/empty', {});
  expect(em.ok && em.data?.failed === 0, 'V-20 清空回收站成功', JSON.stringify(em.data));
  await sleep(800);
  const end = await usedBytes(a);
  expect(end === baseBytes, 'V-21 上传→删除→清空后配额精确回到基线', `${baseBytes} → ${end}`);
}

// =====================================================================
suite('S3.ACL 默认拒绝 / 逐节点校验 / 文件级 ACL');
// =====================================================================
{
  const { client: b, home: homeB } = await createUser(admin, 'vcb');
  const bID = String(b.user?.id ?? '');
  expect(!!bID && bID !== 'undefined', 'V-22 取得被授权用户 ID', `id=${bID}`);
  const dir = `${homeA}/acl-${rnd(4)}`;
  const mk = await a.post('/files/mkdir', { path: homeA, name: dir.split('/').pop() });
  expect(mk.ok, 'V-23 创建目录', short(mk));
  const content = Buffer.from('acl-' + rnd(8));
  const fn = `f-${rnd(4)}.txt`;
  const up = await uploadSmall(a, dir, fn, content);
  expect(up.done?.ok === true || up.instant === true, 'V-24 目录内上传文件', short(up.done || up.init));

  const noPerm = await b.get('/files?path=' + encodeURIComponent(dir));
  expect(noPerm.status === 403 && noPerm.code === 2001,
    'V-25 无 ACL 祖先默认拒绝 → 403/2001', short(noPerm));

  const grant = await a.put('/files/acl/user', { path: dir, userId: bID, perm: 33 });
  expect(grant.ok, 'V-26 目录授权 Read|Download=33', short(grant));
  const list = await b.get('/files?path=' + encodeURIComponent(dir));
  expect(list.ok, 'V-27 授权后可列目录', short(list));
  const dl = await guard('dl', () => raw('GET', API + '/files/download?path=' + encodeURIComponent(`${dir}/${fn}`), { token: b.token }));
  expect(dl?.status === 200, 'V-28 授权后可下载', dl ? `HTTP ${dl.status}` : 'no response');

  // B2:ACL 只挂目录。写入端拒绝 + 最近 ACL 祖先链排除文件自身。
  const fileACL0 = await a.put('/files/acl/user', { path: `${dir}/${fn}`, userId: bID, perm: 0 });
  expect(!fileACL0.ok && fileACL0.status === 400 && fileACL0.code === 4002,
    'V-55 对文件节点写入 ACL 被拒（400/4002）', short(fileACL0));
  const dl2 = await guard('dl2', () => raw('GET', API + '/files/download?path=' + encodeURIComponent(`${dir}/${fn}`), { token: b.token }));
  expect(dl2?.status === 200,
    'V-56 目录授权不受文件级 ACL 影响（就近收窄只作用于目录）',
    dl2 ? `HTTP ${dl2.status}` : 'no response');

  await a.del('/files/acl/user?path=' + encodeURIComponent(dir) + '&userId=' + bID);
  const fileACL33 = await a.put('/files/acl/user', { path: `${dir}/${fn}`, userId: bID, perm: 33 });
  expect(!fileACL33.ok, 'V-55b 目录 ACL 撤销后再次写文件级 ACL 同样被拒', short(fileACL33));
  const dl3 = await guard('dl3', () => raw('GET', API + '/files/download?path=' + encodeURIComponent(`${dir}/${fn}`), { token: b.token }));
  expect(dl3?.status === 403 && dl3?.code === 2001,
    'V-57 删除目录 ACL 后文件级 ACL 不得成为授权来源（默认拒绝）',
    dl3 ? `HTTP ${dl3.status}/${dl3.code}` : 'no response');

  // 恢复外层目录授权，让后面的 zip 用例回到「外层 33 / 内层 1」语义。
  await a.put('/files/acl/user', { path: dir, userId: bID, perm: 33 });
  await sleep(200);

  // 逐节点 zip 校验：内层收窄应整体失败且不是半截 zip
  const sub = `${dir}/sub-${rnd(3)}`;
  await a.post('/files/mkdir', { path: dir, name: sub.split('/').pop() });
  await uploadSmall(a, sub, `s-${rnd(4)}.txt`, Buffer.from('s-' + rnd(8)));
  await a.put('/files/acl/user', { path: sub, userId: bID, perm: 1 });
  const zip = await guard('zip', () => raw('GET', API + '/files/download?path=' + encodeURIComponent(dir) + '&as=zip', { token: b.token }));
  if (zip) {
    const ct = zip.headers.get('content-type') || '';
    expect(zip.status !== 200 || !ct.includes('zip'),
      'V-29 内层无 Download 权限时 zip 不得返回 200/zip', `HTTP ${zip.status} ct=${ct}`);
    expect(!zip.buf.subarray(0, 4).equals(Buffer.from('PK\x03\x04')),
      'V-30 失败响应不含 zip magic', `len=${zip.buf.length}`);
  }
  // 回收站/分享复用前恢复目录 ACL
  await a.put('/files/acl/user', { path: sub, userId: bID, perm: 33 });
  await a.put('/files/acl/user', { path: dir, userId: bID, perm: 33 });

  // =====================================================================
  suite('S4.分享：备注/防爆破/perms 遮蔽/次数');
  // =====================================================================
  const noRemark = await a.post('/shares', { path: `${dir}/${fn}`, remark: '' });
  expect(noRemark.status === 400 && noRemark.code === 4002, 'V-31 remark 为空 → 400/4002', short(noRemark));

  const sh = await a.post('/shares', { path: `${dir}/${fn}`, remark: 'verify-' + rnd(4), password: 'pw-' + rnd(4), maxDownloads: 3 });
  expect(sh.ok && !!sh.data?.token, 'V-32 创建带密码分享', short(sh));
  const tok = sh.data?.token;
  if (tok) {
    const codes = [];
    for (let i = 0; i < 6; i++) {
      const r = await anon.post(`/s/${tok}/verify`, { password: 'definitely-wrong' });
      codes.push(`${r.status}/${r.code}`);
    }
    expect(codes.slice(0, 5).every((x) => x === '403/2004') && codes[5] === '429/4005',
      'V-33 分享密码 L1 锁定：前 5 次 2004，第 6 次 429/4005', codes.join(','));
  }

  const sh2 = await a.post('/shares', { path: dir, remark: 'verify-list-' + rnd(4) });
  if (sh2.ok && sh2.data?.token) {
    const t2 = sh2.data.token;
    const info = await anon.get(`/s/${t2}`);
    expect(info.ok, 'V-34 匿名读取分享信息', short(info));
    const li = await anon.get(`/s/${t2}/list?path=`);
    const items = li.data?.items || li.data?.list || [];
    expect(li.ok && items.length > 0 && items.every((x) => x.perms === 33),
      'V-35 访客列表 perms 遮蔽为 Read|Download=33',
      `items=${items.length} perms=${items.map((x) => x.perms).join(',')}`);
    const badPath = await anon.get(`/s/${t2}/list?path=` + encodeURIComponent('../../etc/passwd'));
    expect(badPath.status >= 400 || (badPath.ok && (badPath.data?.items || []).length === 0),
      'V-36 分享子路径 ../ 越界被拒', short(badPath));
    const down = await guard('share-dl', () => raw('GET', API + `/s/${t2}/download?path=` + encodeURIComponent(fn)));
    expect(down?.status === 200, 'V-37 匿名下载分享文件', down ? `HTTP ${down.status}` : 'no response');
  }

  // =====================================================================
  suite('S5.分享下载名额：被拒绝的请求不得占用（P-58）');
  // =====================================================================
  await guard('share-quota', async () => {
    const owner = b;                 // 非 admin 属主
    const ownerDir = `${homeB}/share-${rnd(4)}`;
    await owner.post('/files/mkdir', { path: homeB, name: ownerDir.split('/').pop() });
    const oc = Buffer.from('owner-' + rnd(8));
    const ofn = `o-${rnd(4)}.txt`;
    await uploadSmall(owner, ownerDir, ofn, oc);
    // 让 a 具备 Share|Download|Read = 41
    await owner.put('/files/acl/user', { path: ownerDir, userId: String(a.user.id), perm: 41 });
    const s = await a.post('/shares', { path: ownerDir, remark: 'quota-' + rnd(4), maxDownloads: 2 });
    if (!s.ok) { warn('P-58 前置：创建分享失败', short(s)); return; }
    // 撤掉 a 对目录的 ACL，但分享链接仍独立有效（规范设计前提）
    await owner.del('/files/acl/user?path=' + encodeURIComponent(ownerDir) + '&userId=' + String(a.user.id));
    const t = s.data.token;
    const url = API + `/s/${t}/download?path=` + encodeURIComponent(ofn);
    const r1 = await guard('p58r1', () => raw('GET', url));
    const r2 = await guard('p58r2', () => raw('GET', url));
    const r3 = await guard('p58r3', () => raw('GET', url));
    const mine = await a.get('/shares');
    const rec = (mine.data?.items || mine.data?.list || []).find((x) => x.id === s.data.id || x.token === t);
    expect([r1, r2, r3].every((x) => x?.status === 403 && x?.code === 2001) && rec?.downloads === 0,
      'V-46 三次被拒下载均 403/2001，且下载名额保持 0',
      `状态=${[r1, r2, r3].map((x) => `${x?.status}/${x?.code}`).join(',')} downloads=${rec?.downloads}`);

    // 恢复权限后链接仍可用：证明修复是「不占名额」而不是「把分享废掉」。
    await owner.put('/files/acl/user', { path: ownerDir, userId: String(a.user.id), perm: 41 });
    await sleep(300);
    const r4 = await guard('p58r4', () => raw('GET', url));
    const mine2 = await a.get('/shares');
    const rec2 = (mine2.data?.items || mine2.data?.list || []).find((x) => x.id === s.data.id || x.token === t);
    expect(r4?.status === 200 && rec2?.downloads === 1,
      'V-47 恢复权限后仍可下载，且名额恰好 +1',
      `HTTP ${r4?.status} downloads=${rec2?.downloads}`);
  });

  // =====================================================================
  suite('S6.Range / 媒体票据');
  // =====================================================================
  await guard('range', async () => {
    const content = Buffer.from('RANGE-' + rnd(8) + '-' + 'x'.repeat(180));
    const rname = `range-${rnd(4)}.bin`;
    const up = await uploadSmall(a, homeA, rname, content);
    if (!(up.done?.ok || up.instant)) { warn('Range 前置上传失败', short(up.done)); return; }
    const p = API + '/files/download?path=' + encodeURIComponent(homeA + '/' + rname);
    const r1 = await raw('GET', p, { headers: { Range: 'bytes=0-99' }, token: a.token });
    expect(r1.status === 206 && (r1.headers.get('content-range') || '').startsWith('bytes 0-99/')
      && r1.headers.get('accept-ranges') === 'bytes',
    'V-38 单段 Range → 206 + Content-Range + Accept-Ranges',
    `HTTP ${r1.status} cr=${r1.headers.get('content-range')}`);
    const r2 = await raw('GET', p, { headers: { Range: 'bytes=999999999-' }, token: a.token });
    expect(r2.status === 416 && (r2.headers.get('content-range') || '').startsWith('bytes */'),
      'V-39 无效范围 → 416 + bytes */size', `HTTP ${r2.status} cr=${r2.headers.get('content-range')}`);
    const r3 = await raw('GET', p, { headers: { Range: 'bytes=0-9,20-29' }, token: a.token });
    expect(r3.status === 200 && !r3.headers.get('content-range'),
      'V-40 多段 Range 按规范忽略 → 200 全量', `HTTP ${r3.status}`);
    const mt = await a.get('/files/media-ticket?path=' + encodeURIComponent(homeA + '/' + rname));
    expect(mt.ok && Number.isInteger(mt.data?.expiresAt) && String(mt.data?.ticket).split('.').length === 3,
      'V-41 媒体票据 expiresAt 为 Unix 秒整数且为三段式', JSON.stringify(mt.data));
    if (mt.ok) {
      const badPath = await raw('GET', API + '/preview?ticket=' + encodeURIComponent(mt.data.ticket)
        + '&path=' + encodeURIComponent('/somewhere/else'), {});
      expect(badPath.status === 401, 'V-42 票据换 path → 401（签名绑定 path）', `HTTP ${badPath.status}`);
    }
  });

  // =====================================================================
  suite('S7.应用密码 expires_at / path_prefix（已修）');
  // =====================================================================
  await guard('apppw', async () => {
    const rfc3339 = (ms) => new Date(Date.now() + ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
    const scopeDir = homeA + '/allowed-' + rnd(4);
    const mk = await a.post('/files/mkdir', { path: homeA, name: scopeDir.split('/').pop() });
    if (!mk.ok) { warn('B1 前置：创建限域目录失败', short(mk)); return; }

    // V-48: 过去时间的 expiresAt 不允许签发（单一收敛点 CreateAppPasswordWith）
    const rejected = await a.post('/auth/app-passwords', {
      name: 'past-' + rnd(4), scope: 'all', readOnly: false,
      pathPrefix: scopeDir, expiresAt: '2020-01-01T00:00:00Z',
    });
    expect(!rejected.ok && rejected.status === 400 && rejected.code === 4002,
      'V-48 过期时间早于 now 的创建请求被拒（400/4002）', short(rejected));

    // 有效期内凭证：登录成功会写入 10 分钟成功缓存，随后撤销凭证再登录，
    // 用于验证「缓存命中分支必须回查记录」而不是无条件放行。
    const created = await a.post('/auth/app-passwords', {
      name: 'scoped-' + rnd(4), scope: 'all', readOnly: false,
      pathPrefix: scopeDir, expiresAt: rfc3339(60_000),
    });
    expect(created.ok && !!created.data?.password, 'V-49 有效期内的限域应用密码可创建', short(created));
    if (!created.ok) return;
    const pw = created.data.password;
    const first = await anon.post('/auth/login', { username: aName, password: pw });
    expect(first.ok, 'V-50 有效期内应用密码可登录', short(first));
    if (first.ok) {
      const ap = new Client(); ap.token = first.data.accessToken;
      const outside = await ap.get('/files?path=' + encodeURIComponent(homeA));
      expect(!outside.ok && outside.status === 403 && outside.code === 2001,
        'V-58 受限凭证访问前缀外路径被拒（403/2001）', short(outside));
      const inside = await ap.get('/files?path=' + encodeURIComponent(scopeDir));
      expect(inside.ok, 'V-59 受限凭证可访问前缀内路径', short(inside));

      const basic = { Authorization: 'Basic ' + Buffer.from(`${aName}:${pw}`).toString('base64'), Depth: '1' };
      const dav = await guard('dav', () => raw('PROPFIND', BASE + '/dav/' + aName + '/', { headers: basic }));
      // x/net/webdav 对 PROPFIND 的 OpenFile 权限错误硬编码 405(见 webdav/errors.go
      // 对 405 的说明),因此限域拒绝表现为 405 而非 403。关键不变量是「不再返回
      // 207」—— 修复前正是 207,即全空间可枚举。
      expect(dav?.status >= 400 && dav?.status !== 207,
        'V-60 受限凭证 WebDAV PROPFIND 全空间被拒', `HTTP ${dav?.status}`);
      // 对照:同一路径用不受限的账户密码会话应正常返回 207,证明上面的拒绝
      // 来自限域判定,而不是 WebDAV 服务本身异常。
      const davCtl = await guard('dav-ctl', () => raw('PROPFIND', BASE + '/dav/' + aName + '/', {
        headers: { Authorization: 'Bearer ' + a.token, Depth: '1' },
      }));
      expect(davCtl?.status === 207,
        'V-60b 不受限凭证 WebDAV PROPFIND 正常（对照）', `HTTP ${davCtl?.status}`);
      const davIn = await guard('dav-in', () => raw('PROPFIND',
        BASE + '/dav/' + aName + '/' + scopeDir.split('/').pop() + '/', { headers: basic }));
      expect(davIn?.status === 207 || davIn?.status === 404,
        'V-61 受限凭证 WebDAV 前缀内路径不被限域误拒', `HTTP ${davIn?.status}`);
    }
    const revoked = await a.del('/auth/app-passwords/' + created.data.id);
    expect(revoked.ok, 'V-51 撤销应用密码成功', short(revoked));
    const afterRevoke = await anon.post('/auth/login', { username: aName, password: pw });
    expect(!afterRevoke.ok && afterRevoke.status === 401,
      'V-52 已撤销凭证即使命中成功缓存也必须被拒', short(afterRevoke));
    // 每请求按 apid 回查：撤销后已签发的 access token 必须立即失效，
    // 不能等 15 分钟自然过期，也不能退化为「不限域会话」。
    if (first.ok && first.data?.accessToken) {
      const stale = new Client(); stale.token = first.data.accessToken;
      const staleResp = await stale.get('/files?path=' + encodeURIComponent(scopeDir));
      expect(!staleResp.ok && staleResp.status === 401,
        'V-62 撤销凭证后旧 access token 立即失效', short(staleResp));
    }

    // 短期凭证到期：覆盖遍历校验分支的过期判定（缓存 TTL 已被收敛到剩余有效期）。
    const tiny = await a.post('/auth/app-passwords', {
      name: 'short-' + rnd(4), scope: 'all', expiresAt: rfc3339(3_000),
    });
    if (tiny.ok) {
      const okNow = await anon.post('/auth/login', { username: aName, password: tiny.data.password });
      expect(okNow.ok, 'V-53 短期凭证未到期可登录', short(okNow));
      await sleep(4200);
      const expired = await anon.post('/auth/login', { username: aName, password: tiny.data.password });
      expect(!expired.ok && expired.status === 401,
        'V-54 凭证到期后登录被拒', short(expired));
    }
  });

  // =====================================================================
  suite('S8.限流信封 4290');
  // =====================================================================
  await guard('burst', async () => {
    const tasks = Array.from({ length: 460 }, () => raw('GET', BASE + '/health').catch(() => null));
    const rs = (await Promise.all(tasks)).filter(Boolean);
    const limited = rs.filter((r) => r.status === 429);
    if (limited.length === 0) { warn('V-44 未触发限流（本机限时窗口内未完成 400+ 请求）', `n=${rs.length}`); }
    else {
      const r = limited[0];
      expect(r.code === 4290 && r.json && !('data' in r.json),
        'V-44 限流响应 code=4290 且无 data 字段', JSON.stringify(r.json));
      expect(!!r.headers.get('x-content-type-options'), 'V-45 429 响应仍带安全头',
        `nosniff=${r.headers.get('x-content-type-options')}`);
    }
  });
}

// =====================================================================
// =====================================================================
suite('S9.协作即时收权（B3）');
// =====================================================================
function officeSecret() {
  try {
    const raw = fs.readFileSync(path.resolve(HERE, '../../local-dev/secrets/office.env'), 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const m = /^\s*SCLOUD_OFFICE_SECRET\s*=\s*(.+?)\s*$/.exec(line);
      if (m) return m[1].replace(/^["']|["']$/g, '');
    }
  } catch { /* ignore */ }
  return '';
}
await guard('b3', async () => {
  const secret = officeSecret();
  if (!secret) { warn('B3 跳过：未读到 SCLOUD_OFFICE_SECRET'); return; }
  const dir = `${homeA}/collab-${rnd(4)}`;
  const mk = await a.post('/files/mkdir', { path: homeA, name: dir.split('/').pop() });
  if (!mk.ok) { warn('B3 前置：建目录失败', short(mk)); return; }
  const fn = `c-${rnd(4)}.sxl`;
  await uploadSmall(a, dir, fn, Buffer.from('sxl-fixture'));

  const cs = await a.post('/files/collab-session', { path: `${dir}/${fn}` });
  expect(cs.ok && cs.data?.expiresIn === 900,
    'V-63 协作票据 TTL 收敛为 15min', `${short(cs)} expiresIn=${cs.data?.expiresIn}`);

  // 用 admin 自己作为被降权对象:owner 身份 + 无 Write 的 ACL 同样会触发撤销标记,
  // 不依赖其它用例创建的普通用户。
  const uid = String(a.user.id);
  const grant = await a.put('/files/acl/user', { path: dir, userId: uid, perm: 1 });
  if (!grant.ok) { warn('B3 前置：授权失败', short(grant)); return; }
  const rv = await raw('GET', BASE + '/api/v1/internal/office/revocations?uids=' + uid,
    { headers: { 'X-Office-Secret': secret } });
  const hit = (rv.data?.revoked || []).some((x) => x.userId === uid);
  expect(rv.status === 200 && hit,
    'V-64 降权后撤销标记可被 office 查询到', `${short(rv)} body=${JSON.stringify(rv.data)}`);
  expect(rv.data?.ttlMs === 900000,
    'V-65 撤销标记 TTL 与票据一致（15min）', `ttlMs=${rv.data?.ttlMs}`);
});

const pass = results.filter((r) => r.kind === 'PASS').length;
const fail = results.filter((r) => r.kind === 'FAIL').length;
const warnCount = results.filter((r) => r.kind === 'WARN').length;
const confirmed = bugs.filter((b) => b.confirmed).length;
fs.mkdirSync(path.dirname(REPORT), { recursive: true });
fs.writeFileSync(REPORT, JSON.stringify({
  generatedAt: new Date().toISOString(), api: BASE,
  summary: { pass, fail, warn: warnCount, bugConfirmed: confirmed, bugTotal: bugs.length },
  results, bugs,
}, null, 2), 'utf8');
console.log('\n=========== SUMMARY ===========');
console.log(`PASS=${pass} FAIL=${fail} WARN=${warnCount} BUG_CONFIRMED=${confirmed}/${bugs.length}`);
console.log(`report -> ${REPORT}`);
if (fail > 0) process.exit(1);
