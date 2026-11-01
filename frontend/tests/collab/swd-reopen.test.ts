/**
 * swd 重开实验（协议级，无需浏览器）。
 *
 * 复现用户现象"保存成功，但再打开空白"：房间是协作态的权威来源，重开时客户端
 * 加入的是**房间**而不是磁盘文件。若房间状态丢了/为空，重开就是空白页，
 * 且随后自动保存会把空状态写回文件 —— 表现为"内容倒退"。
 *
 * 流程：上传 swd → 真票据连房间 → 播种已知正文 → 断开 → 重开 → 校验内容。
 * 分别覆盖两种重开时机：
 * - 立即重开（房间仍存活，走内存态）
 * - 闲置销毁后重开（走快照 restore 路径）
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import { prosemirrorJSONToYXmlFragment, yDocToProsemirrorJSON } from 'y-prosemirror'

import { swdSchema } from '@/lib/office/schema'
import {
  USER_A,
  buildSwd,
  collabSession,
  connectCollab,
  login,
  mkdir,
  sleep,
  uploadFile,
  waitForSync,
  type CollabClient,
  type Session,
} from './helpers/harness'

const ROOM_IDLE_DESTROY_MS = 32_000 // 房间闲置约 30s 后销毁并落快照

let a: Session
let dir: string
const opened: CollabClient[] = []

/**
 * 本轮标识：房间在最后一人断开后仍存活约 30s，且快照会落盘。
 * 固定文件名会让上一轮残留的房间状态污染下一轮断言（上一轮播过种 →
 * 这一轮连进去就不是空房间）。每轮换名 → 必然是全新房间。
 */
const RUN = Date.now().toString(36)

beforeAll(async () => {
  a = await login(USER_A.username, USER_A.password)
  dir = await mkdir(a, `/home/${a.username}`, `collab-swd-reopen-${RUN}`)
}, 60_000)

afterAll(() => {
  while (opened.length) opened.pop()!.close()
})

/** 连上房间并等首轮 sync */
async function join(path: string, user: string): Promise<CollabClient> {
  const ticket = await collabSession(a, path)
  const client = connectCollab(ticket, path, user)
  opened.push(client)
  const ok = await waitForSync(client.provider)
  if (!ok) throw new Error(`${user} 加入失败: ${path}`)
  return client
}

/** 房间的正文（XmlFragment 'content'）序列化成 PM JSON */
function readContent(doc: Y.Doc): unknown {
  return yDocToProsemirrorJSON(doc, 'content')
}

/** 把 PM JSON 播进空的房间正文 */
function seedContent(doc: Y.Doc, json: unknown): void {
  doc.transact(() => {
    prosemirrorJSONToYXmlFragment(swdSchema, json as never, doc.getXmlFragment('content'))
    doc.getMap<string>('meta').set('seeded', '1')
  })
}

const SAMPLE = {
  type: 'doc',
  content: [
    { type: 'paragraph', content: [{ type: 'text', text: 'HELLO123' }] },
    { type: 'paragraph', content: [{ type: 'text', text: 'SECOND' }] },
  ],
  attrs: {
    page: { size: 'A4', orientation: 'portrait', preset: 'narrow', margins: { top: 12.7, right: 12.7, bottom: 12.7, left: 12.7 } },
  },
}

/** 校验拿回来的正文包含两段且文字正确 */
function expectSample(json: unknown): void {
  const doc = json as { content?: { content?: { text?: string }[] }[] }
  const texts = (doc.content ?? []).map((b) => (b.content ?? []).map((i) => i.text ?? '').join('')).join('|')
  expect(texts).toBe('HELLO123|SECOND')
}

describe('swd：关闭窗口后重开，房间内容是否还在', () => {
  it('立即重开：房间仍存活时内容应完整', async () => {
    const path = await uploadFile(a, dir, 'reopen-live.swd', await buildSwd('重开-存活'))
    const c1 = await join(path, 'u1')
    expect(readContent(c1.doc)).toEqual({ type: 'doc', content: [] })
    seedContent(c1.doc, SAMPLE)
    expectSample(readContent(c1.doc))

    c1.close()
    await sleep(600)

    const c2 = await join(path, 'u2')
    expectSample(readContent(c2.doc))
  }, 40_000)

  it('闲置销毁后重开：走快照 restore，内容应完整', async () => {
    const path = await uploadFile(a, dir, 'reopen-snap.swd', await buildSwd('重开-快照'))
    const c1 = await join(path, 'u1')
    seedContent(c1.doc, SAMPLE)
    expectSample(readContent(c1.doc))

    c1.close()
    // 等房间闲置销毁 + 快照落盘
    await sleep(ROOM_IDLE_DESTROY_MS)

    const c2 = await join(path, 'u2')
    expectSample(readContent(c2.doc))
  }, 90_000)
})

describe('swd：房间为空时重开（对应"重开空白"）', () => {
  it('房间从未播种 → 重开拿到空正文（客户端据此必须回退单机读文件）', async () => {
    const path = await uploadFile(a, dir, 'reopen-empty.swd', await buildSwd('重开-空房间'))
    const c1 = await join(path, 'u1')
    // 不播种
    expect(readContent(c1.doc)).toEqual({ type: 'doc', content: [] })
    c1.close()
    await sleep(600)
    const c2 = await join(path, 'u2')
    expect(readContent(c2.doc)).toEqual({ type: 'doc', content: [] })
  }, 40_000)
})

// 注：「房间被毒化（seeded=1 但正文为空）」的回归用例在 swd-poison.test.ts。
// 单独成文件是因为它要 import 真实的 startCollab → filesApi → client.ts，
// 后者在模块加载期就会访问 window，只能在 jsdom 环境下跑；而本文件的三个用例
// 用裸 WebSocket 连房间，留在 node 环境更稳（jsdom 的 WebSocket 不参与这些断言）。


