/**
 * K23 播种仲裁（协议级）：并发打开同一文档时，**只有一个客户端拿到播种权**。
 *
 * 背景：房间为空时多个客户端几乎同时打开同一文档，会各自判定"该我播种"，
 * 各插一份正文 → CRDT 并列合并 → 正文翻倍。此前只有随机退避 + 二次确认
 * （概率缓解）。本轮改为服务端仲裁：客户端申请 `[4]`，服务端回 `[5, 0|1]`。
 *
 * 这里测的是仲裁本身，不是"碰巧没撞上"：
 *  1. 同时申请的两端，裁定必须是**恰好一个 granted、一个 denied**（不是两个 granted）；
 *  2. 只有 granted 那端播种，另一端必须收到内容且**只有一份**（不翻倍）；
 *  3. 租约被占期间，第三个客户端也拿不到权（不是"每人都能拿"）；
 *  4. 播种者断开后租约立即释放（不必等 TTL）—— 否则"播种者崩溃"会变成
 *     房间永久无人可播种的毒态。
 *
 * 前置：后端 :8080、office :8200 已启动，且 office 已加载含仲裁的新代码。
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

import { createSxlModelPublisher } from '@/components/office/collab-codec'
import { requestSeedGrant } from '@/components/office/seed-lease'
import type { SxlDoc } from '@/lib/office/sheet-model'
import {
  PERM,
  USER_A,
  USER_B,
  USER_C,
  buildSxl,
  collabSession,
  connectCollab,
  download,
  grantUser,
  login,
  mkdir,
  readContainer,
  searchUser,
  uploadFile,
  waitFor,
  waitForSync,
  type CollabClient,
  type Session,
} from './helpers/harness'

let a: Session
let b: Session
let c: Session
let sharedDir: string
const opened: CollabClient[] = []

/** 与 office/src/room.ts 的 SEED_LEASE_MS 一致 */
const SEED_LEASE_MS = 30_000
/** 租约 TTL 用例要实等 31s，默认关闭；设 SCLOUD_TEST_SEED_TTL=1 启用 */
const SEED_TTL = process.env.SCLOUD_TEST_SEED_TTL === '1'

/** 每轮唯一文件名：房间在最后一人断开后仍存活 ~30s，固定名会跨轮污染 */
const RUN = Date.now().toString(36)

async function upFixture(name: string, bytes: Uint8Array): Promise<string> {
  return uploadFile(a, sharedDir, `${name}-${RUN}.sxl`, bytes)
}

beforeAll(async () => {
  a = await login(USER_A.username, USER_A.password)
  b = await login(USER_B.username, USER_B.password)
  c = await login(USER_C.username, USER_C.password)
  sharedDir = await mkdir(a, '/home/' + USER_A.username, 'collab-seed-' + RUN)
  // 让 B / C 也能拿到票据（个人空间下的文件默认只有属主有权限）
  for (const who of [USER_B.username, USER_C.username]) {
    const hit = await searchUser(a, who)
    await grantUser(a, sharedDir, hit.id, PERM.readWrite)
  }
})

afterEach(() => {
  while (opened.length) opened.pop()!.close()
})

afterAll(() => {
  while (opened.length) opened.pop()!.close()
})

describe('播种仲裁（K23）', () => {
  it('并发申请：恰好一个 granted、一个 denied；只有一份内容落库', async () => {
    const path = await upFixture('seed-race', await buildSxl('并发播种基线'))

    // 两张票据先取好，保证"连 WS"这一步真的同时发生（中间不夹 await 网络往返）
    const [ta, tb] = await Promise.all([collabSession(a, path), collabSession(b, path)])
    const ca = connectCollab(ta, path, USER_A.username)
    const cb = connectCollab(tb, path, USER_B.username)
    opened.push(ca, cb)
    expect(await waitForSync(ca.provider)).toBe(true)
    expect(await waitForSync(cb.provider)).toBe(true)

    // 同时申请播种权 —— 这是修复前完全靠运气的一步
    const [va, vb] = await Promise.all([
      requestSeedGrant(ca.provider),
      requestSeedGrant(cb.provider),
    ])
    expect([va, vb].sort()).toEqual(['denied', 'granted'])

    // 只有拿到权的那端播种（与生产 seed-lease 的约定一致）
    const winner = va === 'granted' ? ca : cb
    const loser = va === 'granted' ? cb : ca
    const parsed = await readContainer(await download(a, path))
    winner.doc.transact(() => {
      createSxlModelPublisher().seed(winner.doc, parsed.content as never)
    })

    // 未拿到权的一端：收到内容，且**只有一份**（模型里只有一张表、一套单元格）
    await waitFor(
      () => !createSxlModelPublisher().isEmpty(loser.doc),
      '未播种端收到赢家的播种内容',
    )
    const loserModel = createSxlModelPublisher().read(loser.doc) as SxlDoc
    const winnerModel = createSxlModelPublisher().read(winner.doc) as SxlDoc
    expect(loserModel.sheets).toHaveLength(1)
    expect(winnerModel.sheets).toHaveLength(1)
    expect(loserModel.sheets[0]!.cells['0:0']?.v).toBe('项目')
    expect(loserModel).toEqual(winnerModel)
  })

  it('租约被占期间第三个客户端拿不到权；播种者断开后租约立即释放', async () => {
    const path = await upFixture('seed-lease', await buildSxl('租约'))

    const [ta, tb, tc] = await Promise.all([
      collabSession(a, path),
      collabSession(b, path),
      collabSession(c, path),
    ])
    const ca = connectCollab(ta, path, USER_A.username)
    opened.push(ca)
    expect(await waitForSync(ca.provider)).toBe(true)

    // 第一个拿到权
    expect(await requestSeedGrant(ca.provider)).toBe('granted')

    // 第二个：租约未释放 → 被拒（证明不是"人人都能拿"）
    const cb = connectCollab(tb, path, USER_B.username)
    opened.push(cb)
    expect(await waitForSync(cb.provider)).toBe(true)
    expect(await requestSeedGrant(cb.provider)).toBe('denied')

    // 播种者断开 → 租约立即释放，不必等 TTL（否则"播种者崩溃"= 永久毒状态）
    ca.close()
    opened.splice(opened.indexOf(ca), 1)
    let verdict = await requestSeedGrant(cb.provider)
    if (verdict !== 'granted') {
      // close 事件在服务端是异步落到房间的：给一个短窗口再试
      await new Promise((r) => setTimeout(r, 300))
      verdict = await requestSeedGrant(cb.provider)
    }
    expect(verdict).toBe('granted')

    // 第三个客户端：此时租约已被 B 持有 → 仍被拒
    const cc = connectCollab(tc, path, USER_C.username)
    opened.push(cc)
    expect(await waitForSync(cc.provider)).toBe(true)
    expect(await requestSeedGrant(cc.provider)).toBe('denied')
  })

  it('viewer（只读）拿不到播种权', async () => {
    // 单独建目录并只给 C 读权限：beforeAll 给的是共享目录的读写，不能复用
    const dir = await mkdir(a, '/home/' + USER_A.username, 'collab-viewer-' + RUN)
    const path = await uploadFile(a, dir, `seed-viewer-${RUN}.sxl`, await buildSxl('只读'))
    const hit = await searchUser(a, USER_C.username)
    // B2 后 ACL 只挂目录：授权独立目录 dir，而不是文件节点 path。
    await grantUser(a, dir, hit.id, PERM.read)

    const tc = await collabSession(c, path)
    // 先钉住前置条件：拿到的必须真是只读票据（office_handler.go 在无 PermWrite 时下发 viewer）
    expect(tc.role).toBe('viewer')

    const cc = connectCollab(tc, path, USER_C.username)
    opened.push(cc)
    expect(await waitForSync(cc.provider)).toBe(true)
    expect(await requestSeedGrant(cc.provider)).toBe('denied')
  })

  /**
   * 租约必须有过期时间。持有者若崩溃/卡住既不断开也不播种，租约不会自己消失，
   * 后续所有人一律被拒 → 房间永远空着（known-issues K23 明确警告过的新毒态）。
   * 该用例要实等 TTL(30s)，默认关闭；CI 或人工排查时设 SCLOUD_TEST_SEED_TTL=1。
   */
  it.runIf(SEED_TTL)('租约 TTL 到期自动释放：持有者不断开也不播种，房间不会永久毒化', async () => {
    const path = await upFixture('seed-ttl', await buildSxl('租约TTL'))

    const [ta, tb] = await Promise.all([collabSession(a, path), collabSession(b, path)])
    const ca = connectCollab(ta, path, USER_A.username)
    const cb = connectCollab(tb, path, USER_B.username)
    opened.push(ca, cb)
    expect(await waitForSync(ca.provider)).toBe(true)
    expect(await waitForSync(cb.provider)).toBe(true)

    expect(await requestSeedGrant(ca.provider)).toBe('granted')
    expect(await requestSeedGrant(cb.provider)).toBe('denied')

    // A 保持连接、不播种 —— 模拟"拿到权就崩了"
    await new Promise((r) => setTimeout(r, SEED_LEASE_MS + 1000))
    expect(await requestSeedGrant(cb.provider)).toBe('granted')
  }, 90_000)
})
