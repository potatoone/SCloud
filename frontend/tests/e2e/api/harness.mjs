/**
 * API 级端到端用例的公共底座（零第三方依赖，Node 18+ 直跑）。
 *
 * 与早期一次性探针（作者本地 `_e2e/` 目录，未入库）的区别（也是迁移的目的）：
 *  1. **不硬编码账号**：只从环境变量取一个管理员，测试用户全部经
 *     `POST /admin/users` 现建（本环境 enable_register=false，注册不可用）；
 *  2. **不依赖本地路径**：不读 `local-dev/secrets/backend.env`、不连 `local-dev/runtime/pgsql`、不调 redis-cli，
 *     只依赖一个可达的后端地址；
 *  3. **可重复跑**：用户名带运行标识，不复用上一轮残留数据。
 *
 * 环境变量：
 *   SCLOUD_API_BASE      后端基址（默认 http://localhost:8080，不含 /api/v1）
 *   SCLOUD_E2E_ADMIN_USER    管理员账号（默认 admin）
 *   SCLOUD_E2E_ADMIN_PASS    管理员口令（或 SCLOUD_BOOTSTRAP_PASSWORD）
 *
 * 这些用例测的是**持久不变量**（乐观锁、配额归还……），不是某一轮缺陷的复现。
 * 一次性缺陷复现脚本不进本目录（会随缺陷修复一起失效）。
 *
 * 注意：块注释里不要写出"星号紧跟斜杠"这个结束序列（本文件曾因此提前闭合注释，
 * 把后续 import 变成代码、反引号错位，报错位置离真正原因隔了几十行）。
 */
import crypto from 'node:crypto';

const BASE = (process.env.SCLOUD_API_BASE || 'http://localhost:8080').replace(/\/+$/, '');
const API = BASE + '/api/v1';

/** 全局断言结果，由 run.mjs 汇总 */
export const results = [];
let currentSuite = 'default';

export function suite(name) {
  currentSuite = name;
}

function record(kind, name, detail) {
  results.push({ suite: currentSuite, kind, name, detail });
  console.log(`[${kind}] ${name}${detail ? ' :: ' + detail : ''}`);
  return kind === 'PASS';
}
export const pass = (n, d) => record('PASS', n, d);
export const fail = (n, d) => record('FAIL', n, d);
export const warn = (n, d) => record('WARN', n, d);
export const expect = (cond, n, d) => (cond ? pass(n, d) : fail(n, d));

/** HTTP 客户端（与 _e2e/lib.mjs 的 Client 语义一致） */
export class Client {
  constructor() {
    this.token = null;
    this.user = null;
  }

  get headers() {
    const h = { 'Content-Type': 'application/json' };
    if (this.token) h['Authorization'] = 'Bearer ' + this.token;
    return h;
  }

  async req(method, path, { body, form } = {}) {
    const h = { ...this.headers };
    if (form) delete h['Content-Type'];
    const init = { method, headers: h };
    if (form) init.body = form;
    else if (body !== undefined) init.body = JSON.stringify(body);
    const res = await fetch(API + path, init);
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* 非 JSON */
    }
    return {
      status: res.status,
      code: json ? json.code : undefined,
      message: json ? json.message : undefined,
      data: json ? json.data : undefined,
      text,
      res,
      ok: res.ok && !!json && json.code === 0,
    };
  }

  get(p, o) {
    return this.req('GET', p, o);
  }
  post(p, b, o) {
    return this.req('POST', p, { ...o, body: b });
  }
  put(p, b, o) {
    return this.req('PUT', p, { ...o, body: b });
  }
  del(p, b, o) {
    return this.req('DELETE', p, { ...o, body: b });
  }

  async login(username, password) {
    const r = await this.post('/auth/login', { username, password });
    if (r.ok && r.data) {
      this.token = r.data.accessToken;
      this.user = r.data.user;
    }
    return r;
  }
}

export const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const rnd = (n = 6) => crypto.randomBytes(n).toString('hex').slice(0, n);
export const fmt = (r) => `HTTP ${r.status} code=${r.code} msg=${r.message}`;

/** 登录管理员（唯一需要外部提供的凭据） */
export async function adminClient() {
  const user = process.env.SCLOUD_E2E_ADMIN_USER || 'admin';
  const password = process.env.SCLOUD_E2E_ADMIN_PASS || process.env.SCLOUD_BOOTSTRAP_PASSWORD;
  if (!password) {
    throw new Error(
      '未设置 SCLOUD_E2E_ADMIN_PASS（或 SCLOUD_BOOTSTRAP_PASSWORD）。' +
        '本环境关闭了公开注册，测试用户必须由管理员接口现建；' +
        '可用 `scloud.exe create-admin` 先建一个管理员。',
    );
  }
  const c = new Client();
  const r = await c.login(user, password);
  if (!r.ok) throw new Error(`管理员登录失败: ${fmt(r)}（SCLOUD_E2E_ADMIN_USER=${user}）`);
  return c;
}

/** 经管理员接口建一个隔离的普通用户并登录（避免硬编码账号） */
export async function createUser(admin, prefix = 'e2e') {
  const username = `${prefix}_${rnd(6)}${Date.now().toString(36).slice(-4)}`;
  const password = 'E2e@' + rnd(8);
  const cu = await admin.post('/admin/users', {
    username,
    password,
    email: `${username}@scloud.test`,
    role: 'user',
  });
  if (!cu.ok) throw new Error(`建号失败 ${username}: ${fmt(cu)}`);
  const c = new Client();
  const lg = await c.login(username, password);
  if (!lg.ok) throw new Error(`新用户登录失败 ${username}: ${fmt(lg)}`);
  return { client: c, username, password, home: '/home/' + username };
}

/** 走完整分片协议上传一个小文件（秒传命中时直接返回） */
export async function uploadSmall(c, path, name, content) {
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
  const sum = sha256(buf);
  const init = await c.post('/upload/init', {
    path,
    name,
    size: buf.length,
    sha256: sum,
    mtime: Math.floor(Date.now() / 1000),
  });
  if (!init.ok) return { init, done: null, size: buf.length };
  if (init.data && init.data.instant) return { init, done: init, size: buf.length, instant: true };

  const uploadId = init.data.uploadId;
  const chunkSize = init.data.chunkSize || 5 * 1024 * 1024;
  const total = Math.max(1, Math.ceil(buf.length / chunkSize));
  let chunk = null;
  for (let i = 0; i < total; i++) {
    const slice = buf.subarray(i * chunkSize, Math.min((i + 1) * chunkSize, buf.length));
    const fd = new FormData();
    fd.append('uploadId', uploadId);
    fd.append('index', String(i));
    fd.append('total', String(total));
    fd.append('chunk', new Blob([slice]), 'chunk');
    chunk = await c.req('POST', '/upload/chunk', { form: fd });
    if (!chunk.ok) break;
  }
  const done = await c.post('/upload/complete', { uploadId, path, name, sha256: sum });
  return { init, chunk, done, size: buf.length };
}
