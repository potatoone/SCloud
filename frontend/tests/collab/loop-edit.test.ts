/**
 * 循环协作编辑（人在场可同时手动编辑）：用三个测试账号（collab_a/b/c）连上
 * 管理员桌面上的同一个已共享 sxl 文件，每轮三端各改一格，断言全部收敛；房间
 * 持续在线，人工在 UI 里同时编辑即可看到实时同步效果。
 *
 * 与 multiuser.test.ts 不同：本用例不打自己的 fixture，而是直接连一个已存在、
 * 已被共享的"生产"文件，用来验证真实协作链路 + 人在场扰动。
 *
 * 运行（CI / 快速验证，默认 20 轮）：
 *   cd frontend
 *   set SCLOUD_TEST_TARGET_PATH=/home/<管理员账号>/desktop/<文件名>.sxl
 *   npx vitest run --config vitest.collab.config.ts tests/collab/loop-edit.test.ts
 *
 * 运行（常驻实时演示 —— 机器人持续在线、可随时打开文件观看并手动编辑）：
 *   set SCLOUD_TEST_TARGET_PATH=/home/<管理员账号>/desktop/<文件名>.sxl
 *   set SCLOUD_TEST_LIVE=1
 *   npx vitest run --config vitest.collab.config.ts tests/collab/loop-edit.test.ts
 *   然后到 UI 打开同一文件：会看到 A1/B1/C1 每 ~0.8s 跳动，标题栏显示 3 个协作者；
 *   你手动改其它格子也能实时同步到三端。Ctrl+C 退出。
 *
 * 可选环境变量：
 *   SCLOUD_TEST_ROUNDS          非实时模式的循环轮数（默认 20）
 *   SCLOUD_TEST_LIVE=1          常驻实时模式（无限循环，Ctrl+C 退出）
 *   SCLOUD_TEST_ROUND_DELAY_MS  实时模式每轮间隔毫秒（默认 800）
 *   SCLOUD_TEST_COL             机器人专用起始列（默认 0，即列 A；请人工避开 A/B/C 这几列以免互相覆盖）
 */
import { beforeAll, afterAll, describe, expect, it } from 'vitest'
import { createSxlModelPublisher } from '@/components/office/collab-codec'
import type { SxlDoc } from '@/lib/office/sheet-model'
import {
  USER_A,
  USER_B,
  USER_C,
  PERM,
  API_BASE,
  OFFICE_HEALTH,
  connectCollab,
  collabSession,
  ensureSeeded,
  login,
  searchUser,
  grantUser,
  waitForSync,
  waitForPeers,
  waitFor,
  roomModel,
  type CollabClient,
  type Session,
} from './helpers/harness'

const TARGET = process.env.SCLOUD_TEST_TARGET_PATH
const LIVE = process.env.SCLOUD_TEST_LIVE === '1'
const ROUNDS = Number(process.env.SCLOUD_TEST_ROUNDS ?? 20)
const ROUND_DELAY = Number(process.env.SCLOUD_TEST_ROUND_DELAY_MS ?? 800)
const BASE_COL = Number(process.env.SCLOUD_TEST_COL ?? 0)

/** 机器人专用单元格：行 0 上的连续三列（默认 A/B/C = 0/1/2），人工请避开 */
const botCell = (i: number): string => `0:${BASE_COL + i}`

let a: Session
let b: Session
let c: Session
const opened: CollabClient[] = []
let ca: CollabClient
let cb: CollabClient
let cc: CollabClient

/** 实时模式：Ctrl+C 优雅退出（vitest 自身也会收 SIGINT 杀进程，二者不冲突） */
let stop = false
if (LIVE) {
  process.on('SIGINT', () => {
    if (!stop) {
      stop = true
      console.log('\n[loop-edit] 收到 SIGINT，停止发稿并退出…')
    }
  })
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

async function join(session: Session, user: string): Promise<CollabClient> {
  const ticket = await collabSession(session, TARGET!)
  const client = connectCollab(ticket, TARGET!, user)
  opened.push(client)
  if (!(await waitForSync(client.provider))) {
    throw new Error(`${user} 加入房间失败：${TARGET}`)
  }
  return client
}

beforeAll(async () => {
  // TARGET 缺失时整个 describe 已 skipIf，这里不会再走到
  if (!TARGET) return
  const health = await fetch(OFFICE_HEALTH).catch(() => {
    throw new Error(`office 服务不可达：${OFFICE_HEALTH}（请先启动 start.bat）`)
  })
  if (!health.ok) throw new Error(`office 服务异常：${OFFICE_HEALTH}`)
  void API_BASE

  a = await login(USER_A.username, USER_A.password)
  b = await login(USER_B.username, USER_B.password)
  c = await login(USER_C.username, USER_C.password)

  // 尽力保证 B/C 有写权限（已共享则授权为 no-op；A 是 admin 通常可直接授权）
  try {
    const bId = await searchUser(a, b.username)
    await grantUser(a, TARGET, bId.id, PERM.readWrite)
    const cId = await searchUser(a, c.username)
    await grantUser(a, TARGET, cId.id, PERM.readWrite)
  } catch {
    /* 已共享则忽略 */
  }

  ca = await join(a, USER_A.username)
  // 首客户端播种房间（若人工已在 UI 打开并播种过，这里会自动跳过）
  await ensureSeeded(ca, a, TARGET, 'sxl')
  cb = await join(b, USER_B.username)
  cc = await join(c, USER_C.username)
  await waitForPeers(
    [ca, cb, cc],
    '三端在线者互相可见（人工同时编辑也会出现为第 4 个在线者）',
  )
}, 60_000)

afterAll(() => {
  while (opened.length) opened.pop()!.close()
})

/**
 * 三端在机器人专属格（A/B/C 列）的值是否两两一致（即已收敛）。
 * 不用整文档 JSON 比较：单元格对象在不同客户端因到达顺序不同会呈现**不同键序**，
 * JSON.stringify 会变成不等（误报），而逐格取值比较既顺序无关、又能真实反映收敛。
 * 人工编辑其它格子不影响这三格，故仍应一致；若人工也改了这三格，三端也会一起变成
 * 人工的值（依然一致），校验照常通过。
 */
function botCellsConverged(): boolean {
  const cellsOf = (cl: CollabClient): SxlDoc['sheets'][number]['cells'] =>
    createSxlModelPublisher().read(cl.doc).sheets[0]!.cells
  const ra = cellsOf(ca)
  const rb = cellsOf(cb)
  const rc = cellsOf(cc)
  const va = ra[botCell(0)]?.v
  const vb = rb[botCell(1)]?.v
  const vc = rc[botCell(2)]?.v
  for (const cells of [ra, rb, rc]) {
    if (cells[botCell(0)]?.v !== va) return false
    if (cells[botCell(1)]?.v !== vb) return false
    if (cells[botCell(2)]?.v !== vc) return false
  }
  return true
}

/** 实时模式用：等到三端收敛或超时（超时只告警，不中断演示） */
async function convergeOrWarn(r: number, timeoutMs = 5000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (botCellsConverged()) return true
    await sleep(50)
  }
  console.warn(`[loop-edit] round ${r} 收敛超时（可能你正在编辑或网络抖动，继续下一轮）`)
  return false
}

/**
 * 人在场的循环编辑是**交互式**用例：它连的是一个已存在、已共享的文件
 * （SCLOUD_TEST_TARGET_PATH），设计意图是"机器人在场，人工同时编辑看效果"。
 *
 * 未设置目标文件时必须跳过而不是抛错：否则 `vitest run`（CI 跑整个套件）
 * 会因为一条需要人工准备的用例而整体变红，把真正的回归信号淹没掉。
 */
describe.skipIf(!TARGET)('循环协作编辑', () => {
  const readCells = (cl: CollabClient) => createSxlModelPublisher().read(cl.doc).sheets[0]!.cells

  if (LIVE) {
    it(`常驻实时编辑：三端各改 A/B/C 列，每轮约 ${ROUND_DELAY}ms，Ctrl+C 退出`, async () => {
      let r = 0
      while (!stop) {
        r++
        const va = roomModel<SxlDoc>(ca, 'sxl')
        va.model.sheets[0]!.cells[botCell(0)] = { v: `A-r${r}` }
        const vb = roomModel<SxlDoc>(cb, 'sxl')
        vb.model.sheets[0]!.cells[botCell(1)] = { v: `B-r${r}` }
        const vc = roomModel<SxlDoc>(cc, 'sxl')
        vc.model.sheets[0]!.cells[botCell(2)] = { v: `C-r${r}` }

        ca.doc.transact(() => va.publish())
        cb.doc.transact(() => vb.publish())
        cc.doc.transact(() => vc.publish())

        await sleep(ROUND_DELAY)
        await convergeOrWarn(r)
        // 诊断：房间里在线人数与名字（3 个机器人 + 可能的人工客户端）。人工打开正确文件后应升到 4。
        const peers = ca.provider.awareness.getStates().size
        const peerNames = ca.peerNames().join(',')
        if (r % 1 === 0) {
          console.log(
            `[loop-edit] round ${r} 发稿 — A=A-r${r} B=B-r${r} C=C-r${r} | 房间在线=${peers} 在线者=[${peerNames}]`,
          )
        }
      }
      // 退出前做一次松散核对（非致命）
      const ok = botCellsConverged()
      console.log(`[loop-edit] 已停止，共 ${r} 轮，三端最终一致=${ok}`)
    }, 3_600_000)
  } else {
    it(`连续 ${ROUNDS} 轮：三端各改专属格，每轮全部收敛`, async () => {
      for (let r = 1; r <= ROUNDS; r++) {
        const va = roomModel<SxlDoc>(ca, 'sxl')
        va.model.sheets[0]!.cells[botCell(0)] = { v: `A-r${r}` }
        const vb = roomModel<SxlDoc>(cb, 'sxl')
        vb.model.sheets[0]!.cells[botCell(1)] = { v: `B-r${r}` }
        const vc = roomModel<SxlDoc>(cc, 'sxl')
        vc.model.sheets[0]!.cells[botCell(2)] = { v: `C-r${r}` }

        ca.doc.transact(() => va.publish())
        cb.doc.transact(() => vb.publish())
        cc.doc.transact(() => vc.publish())

        const expected = [`A-r${r}`, `B-r${r}`, `C-r${r}`]
        await waitFor(() => {
          const x = readCells(ca)
          return (
            x[botCell(0)]?.v === expected[0] &&
            x[botCell(1)]?.v === expected[1] &&
            x[botCell(2)]?.v === expected[2]
          )
        }, `第 ${r} 轮三端收敛`)
        const xb = readCells(cb)
        const xc = readCells(cc)
        expect(xb[botCell(0)]?.v).toBe(expected[0])
        expect(xc[botCell(1)]?.v).toBe(expected[1])
        console.log(
          `[loop-edit] round ${r} 收敛 OK — A=${expected[0]} B=${expected[1]} C=${expected[2]}（人工编辑也在同步）`,
        )
      }
      const ra = createSxlModelPublisher().read(ca.doc)
      const rb = createSxlModelPublisher().read(cb.doc)
      const rc = createSxlModelPublisher().read(cc.doc)
      expect(ra).toEqual(rb)
      expect(rb).toEqual(rc)
    }, 120_000)
  }
})
