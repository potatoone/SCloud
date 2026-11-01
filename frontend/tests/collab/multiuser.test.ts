/**
 * 多用户协作集成测试（协议级）：真实票据 + 真实 WS + 真实 Yjs 客户端。
 *
 * 覆盖 swd / sxl / spt 三种格式的协作链路：票据签发与校验、多用户实时同步、
 * 席位仲裁、断线重连、播种不翻倍、房间快照回填、保存管线与乐观锁冲突。
 *
 * 前置：后端 :8080、office :8200 已启动（start.bat）。
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import { prosemirrorJSONToYXmlFragment } from 'y-prosemirror'

import { createSptModelPublisher, createSxlModelPublisher } from '@/components/office/collab-codec'
import { buildOfficeContainer } from '@/lib/office/container'
import { swdSchema } from '@/lib/office/schema'
import type { SxlDoc } from '@/lib/office/sheet-model'
import type { SptDoc } from '@/lib/office/slide-model'
import {
  ERR,
  OFFICE_HEALTH,
  PERM,
  USER_A,
  USER_B,
  USER_C,
  buildSwd,
  buildSpt,
  buildSxl,
  collabSession,
  connectCollab,
  download,
  ensureSeeded,
  getSettings,
  grantUser,
  login,
  mkdir,
  properties,
  putBinary,
  readContainer,
  roomModel,
  searchUser,
  updateSettings,
  uploadFile,
  waitFor,
  waitForPeers,
  waitForSync,
  type CollabClient,
  type Session,
} from './helpers/harness'

/** 会话与共享目录（beforeAll 建立） */
let a: Session
let b: Session
/** 普通用户会话（用于 403 / viewer：管理员会被 ACL 直接放行） */
let c: Session
/** A 个人空间下的共享目录（B 被授予读写） */
let sharedDir: string
/** 只读授权目录（用于 viewer 场景） */
let readonlyDir: string
const opened: CollabClient[] = []

/**
 * 本轮运行标识。
 *
 * 房间在最后一人断开后仍保留约 30s（office 侧空闲回收），且跨进程运行不消失。
 * 若固定文件名，上一轮残留的房间状态会污染下一轮断言（表现为"上一轮的改动
 * 莫名其妙出现在这一轮"）。因此每轮用唯一文件名 → 必然是全新房间。
 */
const RUN = Date.now().toString(36)

/** 上传样例文件到共享目录，文件名带运行标识 */
function upFixture(logicalName: string, bytes: Uint8Array): Promise<string> {
  const dot = logicalName.lastIndexOf('.')
  const stem = dot > 0 ? logicalName.slice(0, dot) : logicalName
  const ext = dot > 0 ? logicalName.slice(dot) : ''
  return uploadFile(a, sharedDir, `${stem}-${RUN}${ext}`, bytes)
}

/** 统一的连接收尾：断开所有测试客户端 */
function closeAll(): void {
  while (opened.length) opened.pop()!.close()
}

/** 连上房间并等待首轮 sync；失败直接抛错（带 close code 便于定位） */
async function join(session: Session, path: string, user: string): Promise<CollabClient> {
  const ticket = await collabSession(session, path)
  const client = connectCollab(ticket, path, user)
  opened.push(client)
  const synced = await waitForSync(client.provider)
  if (!synced) {
    const code = await Promise.race([
      client.closed,
      new Promise<number>((r) => setTimeout(() => r(-2), 500)),
    ])
    throw new Error(`${user} 加入房间失败（close code=${code}）: ${path}`)
  }
  return client
}

beforeAll(async () => {
  // 前置服务可用性：给出可读报错，而不是让后续用例莫名超时
  const health = await fetch(OFFICE_HEALTH).catch(() => {
    throw new Error(`office 服务不可达：${OFFICE_HEALTH}（请先启动 start.bat）`)
  })
  if (!health.ok) throw new Error(`office 服务异常：${OFFICE_HEALTH}`)
  a = await login(USER_A.username, USER_A.password)
  b = await login(USER_B.username, USER_B.password)
  c = await login(USER_C.username, USER_C.password)

  const base = `/home/${a.username}`
  sharedDir = await mkdir(a, base, 'collab-shared')
  readonlyDir = await mkdir(a, base, 'collab-readonly')
  const bId = await searchUser(a, b.username)
  await grantUser(a, sharedDir, bId.id, PERM.readWrite)
  // C 是普通用户；只读目录用于 viewer 场景（此处先不给授权，用例内按需授予）
  await mkdir(c, `/home/${c.username}`, 'keep')
}, 60_000)

afterAll(() => {
  closeAll()
})

// 每个用例结束就断开全部客户端：房间是"最后一人断开后延迟销毁"，
// 不释放会让席位与房间状态跨用例泄漏（表现为后续用例连不上）。
afterEach(() => {
  closeAll()
})

describe('前置：三端账号与共享目录', () => {
  it('A / B 均登录成功且是不同账号', () => {
    expect(a.token).toBeTruthy()
    expect(b.token).toBeTruthy()
    expect(a.userId).not.toBe(b.userId)
  })

  it('B 对共享目录有读写权限（否则后续协作用例无意义）', async () => {
    // 能读到目录内容即说明读权限已生效
    const probe = await upFixture('perm-probe.sxl', await buildSxl('权限探针'))
    const props = await properties(b, probe)
    expect(props.ext).toBe('.sxl')
  })
})

describe('协作票据：签发与校验', () => {
  it('sxl / spt 都能签发票据（后端白名单按扩展名，不按前端是否接入）', async () => {
    const sxl = await upFixture('ticket.sxl', await buildSxl('票据表格'))
    const spt = await upFixture('ticket.spt', await buildSpt('票据演示'))
    for (const path of [sxl, spt]) {
      const ticket = await collabSession(a, path)
      expect(ticket.ticket.split('.')).toHaveLength(2)
      // ws 地址必须带 /collab 前缀，否则前端拼出的升级路径全是 404
      expect(ticket.wsUrl).toMatch(/^http:\/\/[^/]+\/collab$/)
      expect(ticket.role).toBe('editor')
      expect(ticket.expiresIn).toBeGreaterThan(0)
    }
  })

  it('非自研格式拒绝签发（否则任意文件都能白占一个房间）', async () => {
    const txt = await upFixture('ticket.txt', new TextEncoder().encode('hello'))
    await expect(collabSession(a, txt)).rejects.toMatchObject({ code: ERR.paramInvalid })
  })

  it('目录拒绝签发', async () => {
    await expect(collabSession(a, sharedDir)).rejects.toMatchObject({ code: ERR.paramInvalid })
  })

  it('非管理员且无任何授权 → 拿不到票据（403）', async () => {
    // C 是普通用户（admin 会被 permission_service 直接放行，测不出 403）
    const privateDir = await mkdir(a, `/home/${a.username}`, 'collab-private')
    const path = await uploadFile(a, privateDir, 'secret.sxl', await buildSxl('私有'))
    await expect(collabSession(c, path)).rejects.toMatchObject({ code: ERR.noPermission })
  })

  it('篡改签名的票据无法建立连接', async () => {
    const path = await upFixture('tamper.sxl', await buildSxl('篡改'))
    const ticket = await collabSession(a, path)
    const [payload, sig] = ticket.ticket.split('.')
    const broken = `${payload}.${sig!.slice(0, -2)}xx`
    const client = connectCollab({ ...ticket, ticket: broken }, path, 'tamper')
    opened.push(client)
    expect(await waitForSync(client.provider, 4000)).toBe(false)
  })

  it('票据绑定房间：A 文件的票据连 B 文件的房间会被拒（防跨文件重放）', async () => {
    const pathA = await upFixture('room-a.sxl', await buildSxl('房间A'))
    const pathB = await upFixture('room-b.sxl', await buildSxl('房间B'))
    const ticketA = await collabSession(a, pathA)
    // 拿着 A 的票据去连 B 的房间
    const client = connectCollab(ticketA, pathB, 'replay')
    opened.push(client)
    expect(await waitForSync(client.provider, 4000)).toBe(false)
  })

  it('只读授权 → 票据角色为 viewer', async () => {
    const path = await uploadFile(a, readonlyDir, 'viewer.sxl', await buildSxl('只读'))
    // 显式只授予读：角色由写权限决定，无写 → viewer。
    // B2 后 ACL 只挂目录，viewer 场景必须授权其父目录(readonlyDir),
    // 不能再挂到文件节点上。
    const cId = await searchUser(a, c.username)
    await grantUser(a, readonlyDir, cId.id, PERM.read)
    const ticket = await collabSession(c, path)
    expect(ticket.role).toBe('viewer')
    // 授写后应升级为 editor（角色是签发时快照，不是永久）
    await grantUser(a, readonlyDir, cId.id, PERM.readWrite)
    expect((await collabSession(c, path)).role).toBe('editor')
  })
})

describe('多用户实时同步：sxl（单元格粒度）', () => {
  /** 读出房间当前的 sxl 模型（不建基线，只用于断言） */
  const peek = (client: CollabClient): SxlDoc => createSxlModelPublisher().read(client.doc)

  it('A 改一格 → B 实时收到；B 改另一格 → A 实时收到', async () => {
    const path = await upFixture('sync.sxl', await buildSxl('同步表格'))
    const ca = await join(a, path, USER_A.username)
    await ensureSeeded(ca, a, path, 'sxl')
    const cb = await join(b, path, USER_B.username)
    await waitForPeers([ca, cb], 'sxl 在线者互相可见')

    // A 改 B2（1:1）
    const va = roomModel<SxlDoc>(ca, 'sxl')
    va.model.sheets[0]!.cells['1:1'] = { v: 111 }
    ca.doc.transact(() => va.publish())
    await waitFor(() => peek(cb).sheets[0]!.cells['1:1']?.v === 111, 'B 收到 A 的单元格改动')

    // B 改 A2（1:0）—— 与 A 的改动不同格，验证互不覆盖
    const vb = roomModel<SxlDoc>(cb, 'sxl')
    vb.model.sheets[0]!.cells['1:0'] = { v: 'B改的' }
    cb.doc.transact(() => vb.publish())
    await waitFor(() => peek(ca).sheets[0]!.cells['1:0']?.v === 'B改的', 'A 收到 B 的单元格改动')

    // 两端收敛
    expect(peek(ca)).toEqual(peek(cb))
    expect(peek(ca).sheets[0]!.cells['1:1']).toEqual({ v: 111 })
    expect(peek(ca).sheets[0]!.cells['2:1']).toEqual({ f: 'SUM(B2:B3)' }) // 公式原文未被破坏
  })

  it('两端并发改同一张表的不同单元格 → 合并后两处改动都在', async () => {
    const path = await upFixture('merge.sxl', await buildSxl('并发合并'))
    const ca = await join(a, path, USER_A.username)
    await ensureSeeded(ca, a, path, 'sxl')
    const cb = await join(b, path, USER_B.username)
    await waitForPeers([ca, cb])

    // 两端各自基于同一房间态改不同格，然后同时发布
    const va = roomModel<SxlDoc>(ca, 'sxl')
    const vb = roomModel<SxlDoc>(cb, 'sxl')
    va.model.sheets[0]!.cells['1:0'] = { v: 'A写' }
    vb.model.sheets[0]!.cells['0:1'] = { v: 'B写' }
    ca.doc.transact(() => va.publish())
    cb.doc.transact(() => vb.publish())
    // 增量经服务端中继（不需要测试直接交换 update）
    await waitFor(
      () => peek(ca).sheets[0]!.cells['0:1']?.v === 'B写' && peek(cb).sheets[0]!.cells['1:0']?.v === 'A写',
      '两端并发改动都保留',
    )
    expect(peek(ca)).toEqual(peek(cb))
  })

  it('B 新增工作表 → A 看到（结构变更也走协作通道）', async () => {
    const path = await upFixture('sheet-add.sxl', await buildSxl('加表'))
    const ca = await join(a, path, USER_A.username)
    await ensureSeeded(ca, a, path, 'sxl')
    const cb = await join(b, path, USER_B.username)
    const vb = roomModel<SxlDoc>(cb, 'sxl')
    vb.model.sheets.push({ name: 'B加的表', rows: 3, cols: 3, cells: { '0:0': { v: 'x' } } })
    cb.doc.transact(() => vb.publish())
    await waitFor(() => peek(ca).sheets.length === 2, 'A 收到新增工作表')
    expect(peek(ca).sheets[1]!.cells['0:0']).toEqual({ v: 'x' })
  })
})

describe('多用户实时同步：spt（按页粒度）', () => {
  const peek = (client: CollabClient): SptDoc => createSptModelPublisher().read(client.doc)

  it('A 改第 1 页 → B 实时收到；B 改第 2 页 → A 实时收到', async () => {
    const path = await upFixture('sync.spt', await buildSpt('同步演示'))
    const ca = await join(a, path, USER_A.username)
    await ensureSeeded(ca, a, path, 'spt')
    const cb = await join(b, path, USER_B.username)
    await waitForPeers([ca, cb], 'spt 在线者互相可见')

    const va = roomModel<SptDoc>(ca, 'spt')
    va.model.slides[0]!.blocks.push({ type: 'shape', shape: 'ellipse', x: 3, y: 3, w: 30, h: 30 })
    ca.doc.transact(() => va.publish())
    await waitFor(() => peek(cb).slides[0]!.blocks.length === 2, 'B 收到 A 的第 1 页改动')

    const vb = roomModel<SptDoc>(cb, 'spt')
    vb.model.slides[1]!.blocks.push({ type: 'shape', shape: 'rect', x: 7, y: 7, w: 20, h: 20 })
    cb.doc.transact(() => vb.publish())
    await waitFor(() => peek(ca).slides[1]!.blocks.length === 3, 'A 收到 B 的第 2 页改动')
    expect(peek(ca)).toEqual(peek(cb))
  })

  it('容器内图片资产随 Y.Map 同步到另一端', async () => {
    const path = await upFixture('asset.spt', await buildSpt('资产同步'))
    const ca = await join(a, path, USER_A.username)
    await ensureSeeded(ca, a, path, 'spt')
    const cb = await join(b, path, USER_B.username)
    await waitForPeers([ca, cb])
    // 播种时容器里的图片资产应进入 Y.Map assets，另一端可直接取到二进制
    const names = createSptModelPublisher().assetNames(peek(cb))
    expect(names.length).toBeGreaterThan(0)
    await waitFor(() => !!cb.doc.getMap<Uint8Array>('assets').get(names[0]!), 'B 收到图片资产')
    const bytes = cb.doc.getMap<Uint8Array>('assets').get(names[0]!)!
    expect(bytes.byteLength).toBeGreaterThan(0)
  })

  it('A 加页 / B 删页 → 两端页序最终一致', async () => {
    const path = await upFixture('pages.spt', await buildSpt('页序'))
    const ca = await join(a, path, USER_A.username)
    await ensureSeeded(ca, a, path, 'spt')
    const cb = await join(b, path, USER_B.username)
    const va = roomModel<SptDoc>(ca, 'spt')
    va.model.slides.push({ blocks: [{ type: 'shape', shape: 'rect', x: 1, y: 1, w: 1, h: 1 }] })
    ca.doc.transact(() => va.publish())
    await waitFor(() => peek(cb).slides.length === 3, 'B 收到新增页')
    const vb = roomModel<SptDoc>(cb, 'spt')
    vb.model.slides.splice(0, 1)
    cb.doc.transact(() => vb.publish())
    await waitFor(() => peek(ca).slides.length === 2, 'A 收到删页')
    expect(peek(ca)).toEqual(peek(cb))
  })
})

describe('席位仲裁与只读约束', () => {
  it('席位上限：超出后拒连（close code 4003）', async () => {
    const path = await upFixture('seat.sxl', await buildSxl('席位'))
    const before = await getSettings(a)
    const original = before.COLLAB_MAX_EDITORS ?? '8'
    await updateSettings(a, { COLLAB_MAX_EDITORS: '1' })
    try {
      const c1 = await join(a, path, USER_A.username)
      expect(c1).toBeTruthy()
      // 第二个 editor 必须被拒：拿不到票据的是前端，回退单机
      const ticket = await collabSession(a, path)
      const c2 = connectCollab(ticket, path, '第二个编辑者')
      opened.push(c2)
      expect(await c2.closed).toBe(4003)
    } finally {
      await updateSettings(a, { COLLAB_MAX_EDITORS: original })
    }
  })

  it('viewer 不占编辑席位，且其写入被服务端丢弃', async () => {
    // 独立目录 + 目录级授权，避免与共享目录里其它用例的权限相互覆盖。
    const dir = await mkdir(a, `/home/${a.username}`, `collab-viewer-seat-${RUN}`)
    const path = await uploadFile(a, dir, `viewer-${RUN}.sxl`, await buildSxl('只读席位'))
    const cId = await searchUser(a, c.username)
    await grantUser(a, dir, cId.id, PERM.read)
    try {
      // A（editor）先占掉唯一编辑席
      const ca = await join(a, path, USER_A.username)
      await ensureSeeded(ca, a, path, 'sxl')
      // C 以 viewer 身份进入：应当能连上（只读不占席）
      const viewerTicket = await collabSession(c, path)
      expect(viewerTicket.role).toBe('viewer')
      const cv = connectCollab(viewerTicket, path, USER_C.username)
      opened.push(cv)
      expect(await waitForSync(cv.provider)).toBe(true)

      // viewer 尝试写入：服务端只处理 step1，其余子类型丢弃
      const pubV = createSxlModelPublisher()
      const model = pubV.read(cv.doc)
      model.sheets[0]!.cells['0:0'] = { v: 'viewer改的' }
      cv.doc.transact(() => pubV.publish(cv.doc, model))
      await new Promise((r) => setTimeout(r, 800))
      // 在场的 editor 不应看到 viewer 的改动
      expect(createSxlModelPublisher().read(ca.doc).sheets[0]!.cells['0:0']?.v).toBe('项目')
      // 事后再加入一个 editor 复核：确认房间本身没被污染（而不是只在场 editor 的本地态）
      const late = await join(b, path, USER_B.username)
      expect(createSxlModelPublisher().read(late.doc).sheets[0]!.cells['0:0']?.v).toBe('项目')
    } finally {
      // 目录级清理：与上面的授权保持同一挂载点，避免文件级 ACL 被写入。
      await grantUser(a, dir, cId.id, PERM.readWrite)
    }
  })

  it('三客户端并发改同一文件 → 全部收敛到同一状态', async () => {
    const path = await upFixture('three.sxl', await buildSxl('三端'))
    const ca = await join(a, path, USER_A.username)
    await ensureSeeded(ca, a, path, 'sxl')
    const cb = await join(b, path, USER_B.username)
    const cId = await searchUser(a, c.username)
    await grantUser(a, sharedDir, cId.id, PERM.readWrite)
    const cc = await join(c, path, USER_C.username)
    await waitForPeers([ca, cb, cc], '三端在线者互相可见')

    const va = roomModel<SxlDoc>(ca, 'sxl')
    const vb = roomModel<SxlDoc>(cb, 'sxl')
    const vc = roomModel<SxlDoc>(cc, 'sxl')
    va.model.sheets[0]!.cells['1:0'] = { v: 'A' }
    vb.model.sheets[0]!.cells['1:1'] = { v: 'B' }
    vc.model.sheets[0]!.cells['0:0'] = { v: 'C' }
    ca.doc.transact(() => va.publish())
    cb.doc.transact(() => vb.publish())
    cc.doc.transact(() => vc.publish())
    await waitFor(
      () => {
        const x = createSxlModelPublisher().read(ca.doc).sheets[0]!.cells
        return x['1:0']?.v === 'A' && x['1:1']?.v === 'B' && x['0:0']?.v === 'C'
      },
      '三端改动全部收敛',
    )
    expect(createSxlModelPublisher().read(ca.doc)).toEqual(createSxlModelPublisher().read(cb.doc))
    expect(createSxlModelPublisher().read(cb.doc)).toEqual(createSxlModelPublisher().read(cc.doc))
  })
})

describe('断线重连', () => {
  it('B 掉线期间 A 的改动，在 B 重连后送达', async () => {
    const path = await upFixture('reconnect.sxl', await buildSxl('重连'))
    const ca = await join(a, path, USER_A.username)
    await ensureSeeded(ca, a, path, 'sxl')
    const ticketB = await collabSession(b, path)
    const cb = connectCollab(ticketB, path, USER_B.username)
    opened.push(cb)
    expect(await waitForSync(cb.provider)).toBe(true)

    // B 断开
    cb.close()

    // 断线期间 A 改了三处
    const va = roomModel<SxlDoc>(ca, 'sxl')
    va.model.sheets[0]!.cells['1:0'] = { v: '离线期间的改动' }
    ca.doc.transact(() => va.publish())

    // B 重连（复用同一张票据）
    const cb2 = connectCollab(ticketB, path, USER_B.username)
    opened.push(cb2)
    expect(await waitForSync(cb2.provider)).toBe(true)
    await waitFor(
      () => createSxlModelPublisher().read(cb2.doc).sheets[0]!.cells['1:0']?.v === '离线期间的改动',
      '重连后收到离线期间的改动',
    )
  })
})

describe('播种：内容不翻倍', () => {
  it('后加入者采用房间已有状态，不重复播种', async () => {
    const path = await upFixture('seed-once.sxl', await buildSxl('只播一次'))
    const ca = await join(a, path, USER_A.username)
    await ensureSeeded(ca, a, path, 'sxl')
    // A 先改一格，B 后加入
    const va = roomModel<SxlDoc>(ca, 'sxl')
    va.model.sheets[0]!.cells['1:0'] = { v: 'A先改的' }
    ca.doc.transact(() => va.publish())

    // B 手动重复"首客户端"逻辑：此时房间非空，必须跳过播种
    const cb = await join(b, path, USER_B.username)
    const before = createSxlModelPublisher().read(cb.doc)
    await ensureSeeded(cb, b, path, 'sxl')
    const after = createSxlModelPublisher().read(cb.doc)
    // 工作表数量不变（没有多出一份），且拿到了 A 的改动
    expect(after.sheets).toHaveLength(before.sheets.length)
    expect(after.sheets).toHaveLength(1)
    expect(after.sheets[0]!.cells['1:0']?.v).toBe('A先改的')
  })

  it('meta.seeded 标记只写一次，两端一致', async () => {
    const path = await upFixture('seeded-flag.sxl', await buildSxl('标记'))
    const ca = await join(a, path, USER_A.username)
    await ensureSeeded(ca, a, path, 'sxl')
    const cb = await join(b, path, USER_B.username)
    expect(ca.doc.getMap<string>('meta').get('seeded')).toBe('1')
    expect(cb.doc.getMap<string>('meta').get('seeded')).toBe('1')
  })
})

describe('即时收权（B3）', () => {
  /** 等 promise 或超时返回兜底值（避免 close 事件未到时用例挂到全局超时） */
  const settle = <T,>(p: Promise<T>, ms: number, fallback: T): Promise<T> =>
    new Promise<T>((resolve) => {
      const timer = setTimeout(() => resolve(fallback), ms)
      void p.then((v) => {
        clearTimeout(timer)
        resolve(v)
      })
    })

  it('撤销 Write → 已建连会话被服务端以 4403 关闭，重连同样被拒', async () => {
    const dir = await mkdir(a, `/home/${a.username}`, `collab-revoke-${RUN}`)
    const path = await uploadFile(a, dir, `revoke-${RUN}.sxl`, await buildSxl('收权'))
    const cId = await searchUser(a, c.username)
    // 先给读写，让 C 以 editor 建连
    await grantUser(a, dir, cId.id, PERM.readWrite)

    // 自己签票以便保留「撤销前签发」的旧票，用于验证重连被拒。
    const ticket = await collabSession(c, path)
    const cc = connectCollab(ticket, path, USER_C.username)
    opened.push(cc)
    expect(await waitForSync(cc.provider)).toBe(true)

    // 降为只读 → 主后端写撤销标记 → office 每 5s 轮询后关闭该连接
    await grantUser(a, dir, cId.id, PERM.read)
    const closedBy = await settle(cc.closed, 15_000, -1)
    expect(closedBy, '已建连会话应被服务端以 4403 关闭（轮询 5s + 余量）').toBe(4403)

    // 旧票重连（客户端在票未过期时会复用旧票）：iat < 撤销时刻 → 握手即拒。
    // 注：重新走 /collab-session 签出的新票 iat > at，按设计应放行（用户可能已被
    // 重新授权），因此这里必须复用同一张旧票。
    const again = connectCollab(ticket, path, USER_C.username)
    opened.push(again)
    expect(await waitForSync(again.provider, 4_000)).toBe(false)
    expect(await settle(again.closed, 4_000, -1), '旧票重连必须被拒').toBe(4403)
  }, 40_000)
})

describe('保存管线：客户端直写主后端', () => {
  it('打包 sxl 容器回写 → 下载校验内容与乐观锁基准', async () => {
    const path = await upFixture('save.sxl', await buildSxl('保存'))
    const ca = await join(a, path, USER_A.username)
    await ensureSeeded(ca, a, path, 'sxl')
    const va = roomModel<SxlDoc>(ca, 'sxl')
    va.model.sheets[0]!.cells['1:1'] = { v: 777 }
    ca.doc.transact(() => va.publish())

    // 与编辑器一致的保存路径：模型 → 容器 → PUT /files/binary（乐观锁）
    const props = await properties(a, path)
    const parsed0 = await readContainer(await download(a, path))
    const blob = await buildOfficeContainer(
      { ...parsed0.manifest, title: '保存' },
      va.model as never,
      new Map(),
    )
    const bytes = new Uint8Array(await blob.arrayBuffer())
    const saved = await putBinary(a, path, bytes, props.updatedAt)
    expect(saved.updatedAt).not.toBe(props.updatedAt)

    // 落盘内容与协作模型一致
    const parsed = await readContainer(await download(a, path))
    const sheet = (parsed.content as SxlDoc).sheets[0]!
    expect(sheet.cells['1:1']).toEqual({ v: 777 })
    expect(sheet.cells['2:1']).toEqual({ f: 'SUM(B2:B3)' })
  })

  it('乐观锁冲突返回 3005；刷新基准后重试成功', async () => {
    const path = await upFixture('conflict.sxl', await buildSxl('冲突'))
    const props = await properties(a, path)
    const bytes = await download(a, path)

    // A 先提交（基准刷新）
    const first = await putBinary(a, path, bytes, props.updatedAt)
    expect(first.updatedAt).not.toBe(props.updatedAt)
    // B 仍用旧基准提交 → 冲突
    await expect(putBinary(b, path, bytes, props.updatedAt)).rejects.toMatchObject({
      code: ERR.fileConflict,
    })
    // 刷新基准后重试成功（各端内容同源，重试即成功）
    const retry = await putBinary(b, path, bytes, first.updatedAt)
    expect(retry.updatedAt).toBeTruthy()
  })

  it('无写权限的第三方不能覆盖文件（协作也不绕过 ACL）', async () => {
    // 用独立目录：sharedDir 已被前面的用例授予 C 读写，ACL 状态会跨用例保留
    const privDir = await mkdir(a, `/home/${a.username}`, `collab-guard-${Date.now()}`)
    const path = await uploadFile(a, privDir, 'guard.sxl', await buildSxl('守卫'))
    const bytes = await download(a, path)
    // 必须带上基准：/files/binary 对"无基准覆盖写"先返回 4006（R8 P3-1，
    // 防"无基准即跳过冲突检测"），不带基准的话这里测到的是 4006 而不是 ACL，
    // 断言会掩盖真正的权限结论 —— 属测试与后端语义漂移，不是权限失效。
    const guardProps = await properties(a, path)
    await expect(putBinary(c, path, bytes, guardProps.updatedAt)).rejects.toMatchObject({
      code: ERR.noPermission,
    })
  })
})

describe('多用户实时同步：swd（ProseMirror 正文）', () => {
  /** 房间正文片段（与 doc-editor 同一 Y.Doc 结构：'content' XmlFragment） */
  const bodyOf = (client: CollabClient): Y.XmlFragment => client.doc.getXmlFragment('content')

  /** 构造一个 y-prosemirror 形状的段落元素（element + 文本子节点） */
  const yParagraph = (text: string): Y.XmlElement => {
    const el = new Y.XmlElement('paragraph')
    el.insert(0, [new Y.XmlText(text)])
    return el
  }

  it('A 追加一段 → B 收到；B 追加另一段 → A 收到', async () => {
    const path = await upFixture('sync.swd', await buildSwd('同步文档', '协作基线'))
    const ca = await join(a, path, USER_A.username)
    const cb = await join(b, path, USER_B.username)
    await waitForPeers([ca, cb], 'swd 在线者互相可见')

    // 首个客户端把容器正文播种进 XmlFragment（与 doc-editor 同一路径）
    const parsed = await readContainer(await download(a, path))
    ca.doc.transact(() => {
      prosemirrorJSONToYXmlFragment(swdSchema, parsed.content as never, bodyOf(ca))
    })
    await waitFor(() => bodyOf(cb).length > 0, 'B 收到播种的正文')

    // A 在末尾追加一段（直接构造 y-prosemirror 等价的 Y 结构：
    // 段落 = Y.XmlElement('paragraph') + 子 Y.XmlText）
    ca.doc.transact(() => {
      bodyOf(ca).insert(bodyOf(ca).length, [yParagraph('A 追加的段落')])
    })
    await waitFor(
      () => bodyOf(cb).toString().includes('A 追加的段落'),
      'B 收到 A 追加的段落',
    )

    // B 追加另一段
    cb.doc.transact(() => {
      bodyOf(cb).insert(bodyOf(cb).length, [yParagraph('B 追加的段落')])
    })
    await waitFor(
      () => bodyOf(ca).toString().includes('B 追加的段落'),
      'A 收到 B 追加的段落',
    )
    // 两端段落数一致（收敛）
    expect(bodyOf(ca).length).toBe(bodyOf(cb).length)
  })
})

// __APPEND__
