/**
 * 真实房间复现 swd「打开空白」——协议级（node 环境，真实票据 + 真实 y-websocket）。
 *
 * 本文件只验证"真实协作流程里 provider 从服务端同步能否把正文灌进 Y.XmlFragment"：
 *   - 场景1 种子：空房间 → 客户端把容器正文播种进 Y.Doc（经服务端中转）
 *   - 场景2 采纳(adopt)：房间已有内容 → 客户端从服务端同步，本地不播种
 *
 * 为什么只验 fragment 不验 EditorView：
 *   doc-editor 的视图构造（createAndFill() 空 doc + ySyncPlugin(fragment) + EditorView
 *   的 _forceRerender）已被 `swd-ysync.test.ts`（jsdom）证明"fragment 有内容 → 视图有内容"。
 *   因此这里只要证明"真实服务端同步确实能把内容送进 fragment"，整条链路即闭环。
 *   视图构造本身无法在 node 环境跑（需 DOM），且其正确性已被单测覆盖。
 *
 * 需先起后端 :8080 与 office :8200（见 start.bat），再：
 *   npx vitest run --config vitest.collab.config.ts tests/collab/swd-room.test.ts
 */
import { describe, it, expect, afterAll } from 'vitest'
import * as Y from 'yjs'
import { prosemirrorJSONToYXmlFragment, yDocToProsemirrorJSON } from 'y-prosemirror'

import {
  login,
  mkdir,
  uploadFile,
  download,
  readContainer,
  buildSwd,
  collabSession,
  connectCollab,
  waitForSync,
  waitFor,
  USER_A,
  USER_B,
  type CollabClient,
  type Session,
} from './helpers/harness'
import { swdSchema } from '@/lib/office/schema'

const opened: CollabClient[] = []
afterAll(() => {
  while (opened.length) opened.pop()!.close()
})

/** 房间的正文序列化成 PM JSON（与 swd-reopen 同款） */
function readContent(doc: Y.Doc): unknown {
  return yDocToProsemirrorJSON(doc, 'content')
}

describe('swd 真实房间：种子 / 采纳 都应把内容灌进 fragment', () => {
  it('场景1 种子：空房间 → 客户端播种容器正文 → fragment 有内容', async () => {
    const a: Session = await login(USER_A.username, USER_A.password)
    const dir = await mkdir(a, `/home/${a.username}`, `collab-room-${Date.now().toString(36)}`)
    const path = await uploadFile(a, dir, 'seed.swd', await buildSwd('SEED TITLE', 'SEED BODY'))

    const ticket = await collabSession(a, path)
    const client = connectCollab(ticket, path, USER_A.username)
    opened.push(client)
    expect(await waitForSync(client.provider, 8000)).toBe(true)

    const fragment = client.doc.getXmlFragment('content')
    if (fragment.length === 0) {
      const parsed = await readContainer(await download(a, path))
      client.doc.transact(() => {
        prosemirrorJSONToYXmlFragment(swdSchema, parsed.content as never, fragment)
      })
    }
    await waitFor(() => fragment.toString().length > 0, 'fragment seeded', 5000)

    const json = readContent(client.doc) as { content?: { content?: { text?: string }[] }[] }
    const texts = (json.content ?? [])
      .map((b) => (b.content ?? []).map((i) => i.text ?? '').join(''))
      .join('|')
    console.log('[seed] content =', texts)
    expect(texts).toContain('SEED BODY')
  })

  it('场景2 采纳：服务端已有房间内容 → 客户端同步 → fragment 有内容（不本地播种）', async () => {
    const a: Session = await login(USER_A.username, USER_A.password)
    const b: Session = await login(USER_B.username, USER_B.password)
    const dir = await mkdir(a, `/home/${a.username}`, `collab-room-${Date.now().toString(36)}`)
    const path = await uploadFile(a, dir, 'adopt.swd', await buildSwd('ADOPT TITLE', 'ADOPT BODY'))

    // 客户端 A 播种房间（让服务端有内容）
    const ticketA = await collabSession(a, path)
    const clientA = connectCollab(ticketA, path, USER_A.username)
    opened.push(clientA)
    await waitForSync(clientA.provider, 8000)
    const fragA = clientA.doc.getXmlFragment('content')
    if (fragA.length === 0) {
      const parsed = await readContainer(await download(a, path))
      clientA.doc.transact(() => {
        prosemirrorJSONToYXmlFragment(swdSchema, parsed.content as never, fragA)
      })
    }
    await waitFor(() => fragA.toString().length > 0, 'A seeded', 5000)

    // 客户端 B 连同一房间（房间已有内容 → 采纳，本地绝不播种）
    const ticketB = await collabSession(b, path)
    const clientB = connectCollab(ticketB, path, USER_B.username)
    opened.push(clientB)
    expect(await waitForSync(clientB.provider, 8000)).toBe(true)
    const fragB = clientB.doc.getXmlFragment('content')
    await waitFor(() => fragB.toString().length > 0, 'B synced from server', 8000)

    const json = readContent(clientB.doc) as { content?: { content?: { text?: string }[] }[] }
    const texts = (json.content ?? [])
      .map((b) => (b.content ?? []).map((i) => i.text ?? '').join(''))
      .join('|')
    console.log('[adopt] B content =', texts)
    expect(texts).toContain('ADOPT BODY')
  })
})
