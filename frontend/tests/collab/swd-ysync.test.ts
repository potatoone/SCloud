// @vitest-environment jsdom
/**
 * 精确复现 swd「打开空白」：完全按 doc-editor.ts 协作模式构造 EditorView
 * —— doc 用 `schema.nodes.doc.createAndFill()`（空），内容靠 ySyncPlugin 从已播种的
 * Y.XmlFragment 灌入。若视图初始化后 PM 文档仍为空，则证明 ySyncPlugin 初始同步失效，
 * 那正是「文件有内容但打开空白」的根因。
 */
import { describe, it, expect } from 'vitest'
import * as Y from 'yjs'
import { EditorState } from 'prosemirror-state'
import { EditorView } from 'prosemirror-view'
import { ySyncPlugin } from 'y-prosemirror'
import { prosemirrorJSONToYXmlFragment } from 'y-prosemirror'
import { swdSchema } from '@/lib/office/schema'

const CONTENT = {
  type: 'doc',
  content: [
    { type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: 'REPRO TITLE' }] },
    { type: 'paragraph', content: [{ type: 'text', text: 'HELLO WORLD' }] },
  ],
  attrs: {
    page: { size: 'A4', orientation: 'portrait', preset: 'narrow', margins: { top: 12.7, right: 12.7, bottom: 12.7, left: 12.7 } },
  },
}

describe('swd ySyncPlugin 初始同步', () => {
  it('已播种的 Y fragment 应在 PM 视图初始化时灌入内容', () => {
    const ydoc = new Y.Doc()
    const fragment = ydoc.getXmlFragment('content')
    ydoc.transact(() => {
      prosemirrorJSONToYXmlFragment(swdSchema, CONTENT as never, fragment)
    })
    // 播种确实成功（toJSON 含文字）
    console.log('seeded yjson =', JSON.stringify(fragment.toJSON?.()))

    // 完全照搬 doc-editor.ts 的协作模式构造
    const state = EditorState.create({
      doc: swdSchema.nodes.doc.createAndFill()!,
      plugins: [ySyncPlugin(fragment)],
    })
    const host = document.createElement('div')
    document.body.appendChild(host)
    const view = new EditorView(host, { state })

    const text = view.state.doc.textContent ?? ''
    const childCount = view.state.doc.childCount
    const json = JSON.stringify(view.state.doc.toJSON()).slice(0, 120)
    console.log('PM view text =', JSON.stringify(text), 'childCount =', childCount, 'json =', json)

    view.destroy()
    expect(childCount).toBeGreaterThan(0)
    expect(text).toContain('HELLO WORLD')
  })
})
