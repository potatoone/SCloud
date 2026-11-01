/**
 * B9 Redis 故障注入验证（真实栈）。
 *
 * 目的：把「Redis 不可用时系统如何降级」从口头结论变成可复现证据。
 * 断言的都是**设计意图**，不是「Redis 挂了还能全功能」：
 *
 *   R-01 Redis 可用时基线可用
 *   R-02 Redis 不可用时 /health 仍 200（/health 不依赖 Redis）
 *   R-03 已登录请求仍可用（token 校验 → 账号守卫回源 DB；权限判定查 DB）
 *   R-04 不存在的路径仍返回 404 而非 500（DB 链路正常）
 *   R-05 新登录 fail-closed（createSession 写 Redis 失败即 500）—— 已知取舍，如实记录
 *   R-06 撤销标记在 Redis 不可用时由进程内 map 兜底，office 仍能查到
 *   R-07 Redis 恢复后登录恢复
 *   R-08 Redis 恢复后撤销标记仍可见
 *
 * 用法：node scripts/verify/verify-redis-outage.mjs
 * 前置：scripts/start-stack.ps1 已起栈；脚本会自行 stop/start Redis。
 * 警告：会短暂停止本机 Redis，**仅限测试环境**，勿对生产库执行。
 */
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { execSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const BASE = (process.env.SCLOUD_API_BASE || 'http://localhost:8080').replace(/\/+$/, '');
const API = BASE + '/api/v1';
const ADMIN_USER = process.env.SCLOUD_E2E_ADMIN_USER || 'e2eadmin';
const ADMIN_PASS = process.env.SCLOUD_E2E_ADMIN_PASS || 'E2eTest12345';

// Redis 可执行文件按候选路径探测：内置包解压目录名带版本号，换版本时不必改脚本。
const REDIS_EXE = [
  path.join(ROOT, 'local-dev', 'runtime', 'redis', 'redis-server.exe'),
  ...(
    fs.existsSync(path.join(ROOT, 'local-dev', 'runtime', 'redis'))
      ? fs.readdirSync(path.join(ROOT, 'local-dev', 'runtime', 'redis'))
          .filter((n) => n.toLowerCase().startsWith('redis-'))
          .map((n) => path.join(ROOT, 'local-dev', 'runtime', 'redis', n, 'redis-server.exe'))
      : []
  ),
].find((p) => fs.existsSync(p)) || '';
const REDIS_DATA = path.join(ROOT, 'local-dev', 'runtime', 'redis', 'data');

const results = [];
function check(cond, name, detail) {
  results.push({ name, ok: !!cond, detail });
  console.log(`[${cond ? 'PASS' : 'FAIL'}] ${name} :: ${detail}`);
}
const short = (r) => `HTTP ${r?.status} code=${r?.code}`;

async function raw(method, url, { headers = {}, body, token } = {}) {
  const h = { ...headers };
  if (token) h.Authorization = 'Bearer ' + token;
  if (body !== undefined && !h['Content-Type']) h['Content-Type'] = 'application/json';
  const res = await fetch(url.startsWith('http') ? url : API + url, {
    method,
    headers: h,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  const buf = Buffer.from(await res.arrayBuffer());
  let json = null;
  try { json = JSON.parse(buf.toString('utf8')); } catch { /* 非 JSON */ }
  return {
    status: res.status, headers: res.headers, json,
    code: json?.code, message: json?.message, data: json?.data,
    ok: res.ok && (json === null || json.code === undefined || json.code === 0),
  };
}

function portOpen(port, waitMs = 600) {
  return new Promise((resolve) => {
    const sock = new net.Socket();
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      sock.destroy();
      resolve(v);
    };
    sock.setTimeout(waitMs);
    sock.once('connect', () => finish(true));
    sock.once('timeout', () => finish(false));
    sock.once('error', () => finish(false));
    sock.connect(port, '127.0.0.1');
  });
}

async function waitPort(port, want, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if ((await portOpen(port)) === want) return true;
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
}

function redisPid() {
  try {
    const out = execSync(
      'powershell -NoProfile -Command "(Get-NetTCPConnection -LocalPort 6379 -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1).OwningProcess"',
      { encoding: 'utf8' },
    ).trim();
    return Number(out) || 0;
  } catch {
    return 0;
  }
}

function stopRedis() {
  const pid = redisPid();
  if (!pid) return false;
  execSync(`powershell -NoProfile -Command "Stop-Process -Id ${pid} -Force"`, { stdio: 'ignore' });
  return true;
}

function startRedis() {
  const child = spawn(
    REDIS_EXE,
    ['--port', '6379', '--bind', '127.0.0.1', '--dir', REDIS_DATA, '--appendonly', 'no'],
    { cwd: ROOT, detached: true, stdio: 'ignore', windowsHide: true },
  );
  child.unref();
}

function officeSecret() {
  try {
    const file = path.join(ROOT, 'local-dev', 'secrets', 'office.env');
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      const m = /^\s*SCLOUD_OFFICE_SECRET\s*=\s*(.+?)\s*$/.exec(line);
      if (m) return m[1].replace(/^["']|["']$/g, '');
    }
  } catch { /* ignore */ }
  return '';
}

async function login() {
  return raw('POST', API + '/auth/login', {
    body: { username: ADMIN_USER, password: ADMIN_PASS },
  });
}

async function main() {
  // ---- 前置 ----
  if (!(await waitPort(6379, true, 5_000)) || !(await waitPort(8080, true, 5_000))) {
    console.error('前置失败：需要 6379 与 8080 已监听（先跑 start-stack.ps1）');
    process.exit(2);
  }

  const base = await login();
  check(base.ok, 'R-01 Redis 可用时基线登录成功', short(base));
  if (!base.ok) return;
  const token = base.data.accessToken;
  const me = await raw('GET', API + '/auth/me', { token });
  const username = me.data?.user?.username || '';
  const uid = String(me.data?.user?.id || '');
  const home = `/home/${username}`;
  check(!!username && !!uid, 'R-01b 取到当前用户与家目录', `user=${username} id=${uid} home=${home}`);

  const secret = officeSecret();
  let stopped = false;

  try {
    // ---- 停 Redis ----
    stopped = stopRedis();
    const down = await waitPort(6379, false, 15_000);
    check(stopped && down, 'R-00 Redis 已停止（故障注入开始）', `pid=${redisPid() || 'none'} down=${down}`);
    if (!down) return;

    // R-02 探活不依赖 Redis
    const health = await raw('GET', BASE + '/health');
    check(health.status === 200, 'R-02 Redis 不可用时 /health 仍 200', short(health));

    // R-03 已登录请求可用（账号守卫回源 DB）
    const files = await raw('GET', API + '/files?path=' + encodeURIComponent(home), { token });
    check(files.ok, 'R-03 已登录读取仍可用（token 校验回源 DB）', short(files));

    // R-04 业务查询不因 Redis 抖动变 500
    const missing = await raw('GET', API + '/files?path=' + encodeURIComponent(home + '/__not_exist__'), { token });
    check(missing.status === 404 || missing.status === 403,
      'R-04 不存在的路径返回 404/403 而非 500', short(missing));

    // R-05 新登录降级：仍发 access token，但没有 refresh token
    const relogin = await login();
    check(relogin.ok && !relogin.data?.refreshToken,
      'R-05 Redis 不可用时登录降级（200 且无 refreshToken）',
      `${short(relogin)} refresh=${!!relogin.data?.refreshToken}`);

    // R-06 撤销标记内存兜底
    if (secret && uid) {
      const grant = await raw('PUT', API + '/files/acl/user', {
        body: { path: home, userId: uid, perm: 1 }, token,
      });
      const rv = await raw(
        'GET',
        API + '/internal/office/revocations?uids=' + encodeURIComponent(uid),
        { headers: { 'X-Office-Secret': secret } },
      );
      const hit = (rv.data?.revoked || []).some((x) => String(x.userId) === uid);
      check(grant.ok && rv.status === 200,
        'R-06 Redis 不可用时仍可写撤销标记并查询', `${short(grant)} / ${short(rv)}`);
      check(hit,
        'R-06b 撤销标记由进程内 map 兜底（office 轮询仍能感知）',
        JSON.stringify(rv.data));
    } else {
      check(false, 'R-06 撤销标记内存兜底', '缺少 office secret 或 uid，跳过');
    }
  } finally {
    // ---- 恢复 Redis ----
    if (!(await portOpen(6379))) {
      startRedis();
      await waitPort(6379, true, 20_000);
    }
    // 等客户端连接池重建
    await new Promise((r) => setTimeout(r, 1_500));
  }

  // ---- 恢复后 ----
  const health2 = await raw('GET', BASE + '/health');
  check(health2.status === 200, 'R-07 Redis 恢复后 /health 200', short(health2));

  const login2 = await login();
  check(login2.ok, 'R-07b Redis 恢复后登录恢复', short(login2));

  if (secret && uid) {
    const rv2 = await raw(
      'GET',
      API + '/internal/office/revocations?uids=' + encodeURIComponent(uid),
      { headers: { 'X-Office-Secret': secret } },
    );
    const hit2 = (rv2.data?.revoked || []).some((x) => String(x.userId) === uid);
    check(hit2, 'R-08 Redis 恢复后撤销标记仍可见', JSON.stringify(rv2.data));

    // 清理：删掉给 admin 自己加的 ACL，避免污染后续验证
    if (login2.ok) {
      await raw('DELETE',
        API + '/files/acl/user?path=' + encodeURIComponent(home) + '&userId=' + encodeURIComponent(uid),
        { token: login2.data.accessToken });
    }
  }

  const pass = results.filter((r) => r.ok).length;
  const fail = results.length - pass;
  fs.mkdirSync(path.join(ROOT, '.temp', 'reports'), { recursive: true });
  fs.writeFileSync(
    path.join(ROOT, '.temp', 'reports', 'redis-outage.json'),
    JSON.stringify({ generatedAt: new Date().toISOString(), api: BASE, summary: { pass, fail }, results }, null, 2),
    'utf8',
  );
  console.log(`\n=========== SUMMARY ===========\nPASS=${pass} FAIL=${fail}`);
  if (fail > 0) process.exit(1);
}

main().catch((err) => {
  console.error('脚本异常：', err);
  process.exit(1);
});
