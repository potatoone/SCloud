/**
 * swd 毒房间回归：seeded=1 但正文为空（仅一个空段落）→ 重开绝不能变空白。
 *
 * 这是 swd 协作"打开就是 0 段 0 字符"的真实根因。旧代码用
 * `fragment.toString().trim().length === 0` 判定"房间是否空"，但一个空段落会被
 * 序列化成 "<paragraph></paragraph>"（长度 23，非空），于是毒房间绕过了所有播种 /
 * 兜底，被 adopt 成单个空段落 → 视图空白 → 自动保存把空写回文件、内容永久丢失。
 *
 * 修复后（见 collab.ts）改用 `roomTextLength`（真实文字统计）：毒房间会被识别为
 * "无文字"，从容器重新播种 / 恢复协作，而不是回退单机或变空白。
 *
 * 本测试用**真实** startCollab（连真实票据 + 真实 office WS + 真实后端）复现，
 * 断言最终 handle.fragment 含有文件里的文字。
 *
 * 运行（需先起后端 :8080 与 office :8200）：
 *   VITE_DIRECT_API_URL=http://localhost:8080/api/v1 \
 *     npx vitest run --config vitest.collab.config.ts tests/collab/swd-poison.test.ts
 *
 * 注：VITE_DIRECT_API_URL 让 client.ts 走绝对地址（node 环境 fetch 可用），
 * 同时也跳过其加载期对 window 的访问，从而能在 node 环境 import 真实 startCollab。
 */
import { describe, it, expect, afterAll } from 'vitest'
import { prosemirrorJSONToYXmlFragment, yDocToProsemirrorJSON } from 'y-prosemirror'

import {
  login,
  mkdir,
  uploadFile,
  buildSwd,
  collabSession,
  connectCollab,
  waitForSync,
  waitFor,
  sleep,
  USER_A,
  type CollabClient,
  type Session,
} from './helpers/harness'
import { setAccessToken } from '@/lib/api/client'
import { auth } from '@/stores/auth-store'
import { startCollab } from '@/components/office/collab'
import { swdSchema } from '@/lib/office/schema'

/** 从 PM JSON 抽取全部文字 */
function jsonText(json: unknown): string {
  let out = ''
  const walk = (n: unknown): void => {
    if (!n || typeof n !== 'object') return
    const x = n as { type?: string; text?: string; content?: unknown[] }
    if (x.type === 'text' && typeof x.text === 'string') out += x.text
    for (const c of x.content ?? []) walk(c)
  }
  walk(json)
  return out
}

const opened: CollabClient[] = []
let started: { destroy(): void } | null = null
afterAll(() => {
  started?.destroy()
  while (opened.length) opened.pop()!.close()
})

describe('swd 毒房间：seeded=1 但正文为空 → 必须恢复而非空白', () => {
  it('毒房间（单空段落）+ 文件有内容 → startCollab 恢复协作并拿到内容', async () => {
    // 1) 登录并注入 token / user（filesApi 走 client.ts，需要 Authorization）
    const session: Session = await login(USER_A.username, USER_A.password)
    setAccessToken(session.token)
    auth.setUser({ username: USER_A.username, nickname: 'A', role: 'admin' } as never)

    // 2) 准备一个有内容的文件（重开目标）
    const dir = await mkdir(session, `/home/${session.username}`, `collab-poison-${Date.now().toString(36)}`)
    const path = await uploadFile(session, dir, 'poison.swd', await buildSwd('POISON TITLE', 'POISON BODY'))

    // 3) 制造毒房间：连入并写入"单空段落 + seeded=1"，模拟历史 bug 留下的状态
    const ticket = await collabSession(session, path)
    const poisoner = connectCollab(ticket, path, USER_A.username)
    opened.push(poisoner)
    await waitForSync(poisoner.provider, 8000)
    const pf = poisoner.doc.getXmlFragment('content')
    poisoner.doc.transact(() => {
      prosemirrorJSONToYXmlFragment(swdSchema, { type: 'doc', content: [{ type: 'paragraph' }] } as never, pf)
      poisoner.doc.getMap('meta').set('seeded', '1')
      poisoner.doc.getMap('meta').set('seededFrom', '')
    })
    await waitFor(() => pf.length === 1, 'poisoned: one empty paragraph', 5000)
    poisoner.close()
    await sleep(600) // 房间在 office 侧短暂存活

    // 4) 真实 startCollab 重开：应当识别毒房间并从文件恢复
    const res = await startCollab(path)
    if (res.ok) started = res.handle
    expect(res.ok).toBe(true)
    if (res.ok) {
      const text = jsonText(yDocToProsemirrorJSON(res.handle.ydoc, 'content'))
      console.log('[poison] recovered text =', JSON.stringify(text))
      expect(text).toContain('POISON BODY')
    }
  })

  it('对照：正常有内容的房间 → 采纳并保持', async () => {
    const session: Session = await login(USER_A.username, USER_A.password)
    setAccessToken(session.token)
    auth.setUser({ username: USER_A.username, nickname: 'A', role: 'admin' } as never)

    const dir = await mkdir(session, `/home/${session.username}`, `collab-poison-${Date.now().toString(36)}-ok`)
    const path = await uploadFile(session, dir, 'ok.swd', await buildSwd('OK TITLE', 'OK BODY'))

    // 客户端 A 正常播种
    const ticketA = await collabSession(session, path)
    const a = connectCollab(ticketA, path, USER_A.username)
    opened.push(a)
    await waitForSync(a.provider, 8000)
    const fa = a.doc.getXmlFragment('content')
    if (fa.length === 0) {
      a.doc.transact(() => {
        prosemirrorJSONToYXmlFragment(swdSchema, { type: 'doc', content: [{ type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: 'SERVER CONTENT' }] }] } as never, fa)
      })
    }
    await waitFor(() => fa.toString().includes('SERVER CONTENT'), 'A seeded', 5000)
    a.close()
    await sleep(600)

    // 客户端 B（startCollab）加入 → 采纳服务端内容
    const res = await startCollab(path)
    if (res.ok) started = res.handle
    expect(res.ok).toBe(true)
    if (res.ok) {
      const text = jsonText(yDocToProsemirrorJSON(res.handle.ydoc, 'content'))
      console.log('[ok] adopted text =', JSON.stringify(text))
      expect(text).toContain('SERVER CONTENT')
    }
  })
})
