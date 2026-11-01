// @vitest-environment jsdom
/**
 * 复现 swd 协作"fragment 有内容、PM 视图却空白"的真实根因。
 *
 * doc-editor.ts 的 dispatch 首句是 `if (!view) return`，而 `view` 变量要等
 * `new EditorView(...)` 返回后才被赋值。但 ySyncPlugin 的初始同步（_forceRerender）
 * 正是在 **EditorView 构造期间**由 updatePluginViews 触发并派发事务的 ——
 * 于是这条"把 Y 内容灌进 PM"的事务被 `if (!view) return` 直接丢弃，
 * doc 停在 createAndFill() 的空段落 → 空白。
 *
 * 只有文档随后又收到新的 Y 变更（远端编辑）才会被 _typeChanged 补上；
 * 静态文档重开时没有任何后续变更 → 永远是空白。
 */
import { describe, it, expect } from 'vitest'
import * as Y from 'yjs'
import { EditorState } from 'prosemirror-state'
import { EditorView } from 'prosemirror-view'
import {
  ySyncPlugin,
  ySyncPluginKey,
  prosemirrorJSONToYXmlFragment,
  yXmlFragmentToProseMirrorRootNode,
} from 'y-prosemirror'
import { swdSchema } from '@/lib/office/schema'

const CONTENT = {
  type: 'doc',
  content: [
    { type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: 'TITLE' }] },
    { type: 'paragraph', content: [{ type: 'text', text: 'BODY TEXT' }] },
  ],
}

/**
 * 复刻 doc-editor 的 dispatch：先 `if (!view) return`，再只读闸口，最后 updateState。
 * viewRef 在 new EditorView 返回后才赋值 —— 与 doc-editor 完全一致。
 */
function build(opts: { readOnly: boolean; useYRoot: boolean }) {
  const viewRef: { current: EditorView | null } = { current: null }
  const dispatch = (tr: import('prosemirror-state').Transaction): void => {
    if (!viewRef.current) return // ← doc-editor 首句；构造期丢弃初始同步
    if (opts.readOnly && tr.docChanged) {
      const syncMeta = tr.getMeta(ySyncPluginKey) as { isChangeOrigin?: boolean } | undefined
      if (!syncMeta?.isChangeOrigin) return
    }
    viewRef.current.updateState(viewRef.current.state.apply(tr))
  }

  const ydoc = new Y.Doc()
  const fragment = ydoc.getXmlFragment('content')
  ydoc.transact(() => {
    prosemirrorJSONToYXmlFragment(swdSchema, CONTENT as never, fragment)
  })
  const state = EditorState.create({
    doc: opts.useYRoot
      ? yXmlFragmentToProseMirrorRootNode(fragment, swdSchema)
      : swdSchema.nodes.doc.createAndFill()!,
    plugins: [ySyncPlugin(fragment)],
  })
  const host = document.createElement('div')
  document.body.appendChild(host)
  viewRef.current = new EditorView(host, { state, dispatchTransaction: dispatch })
  const text = viewRef.current.state.doc.textContent ?? ''
  const childCount = viewRef.current.state.doc.childCount
  return { text, childCount, view: viewRef.current, fragment, ydoc }
}

describe('协作初始同步被构造期 dispatch 丢弃', () => {
  it('可编辑 + createAndFill：初始同步被丢弃 → 空白（BUG，与只读无关）', () => {
    const r = build({ readOnly: false, useYRoot: false })
    console.log('[editor/createAndFill] text=', JSON.stringify(r.text), 'childCount=', r.childCount)
    expect(r.text).toBe('')
  })

  it('只读 + createAndFill：同样空白', () => {
    const r = build({ readOnly: true, useYRoot: false })
    console.log('[viewer/createAndFill] text=', JSON.stringify(r.text), 'childCount=', r.childCount)
    expect(r.text).toBe('')
  })

  it('可编辑 + 初始 doc 由 Y 构造：内容正确（修复方案）', () => {
    const r = build({ readOnly: false, useYRoot: true })
    console.log('[editor/yRoot] text=', JSON.stringify(r.text), 'childCount=', r.childCount)
    expect(r.text).toContain('BODY TEXT')
  })

  it('只读 + 初始 doc 由 Y 构造：内容正确（修复方案）', () => {
    const r = build({ readOnly: true, useYRoot: true })
    console.log('[viewer/yRoot] text=', JSON.stringify(r.text), 'childCount=', r.childCount)
    expect(r.text).toContain('BODY TEXT')
  })

  it('修复方案不影响双向同步：本地编辑能正确回写 Y', () => {
    const { view, fragment } = build({ readOnly: false, useYRoot: true })
    // 在正文末尾插入文字，走 doc-editor 同款 dispatch 路径
    const pos = view.state.doc.content.size - 1
    const tr = view.state.tr.insertText(' EDITED', pos)
    view.dispatch(tr)
    const pmText = view.state.doc.textContent ?? ''
    const yText = (fragment.toJSON?.() ?? '').toString()
    console.log('[roundtrip] pm=', JSON.stringify(pmText), 'y=', JSON.stringify(yText))
    expect(pmText).toContain('BODY TEXT EDITED')
    expect(yText).toContain('EDITED')
    view.destroy()
  })

  it('修复方案下远端 Y 变更仍能灌入 PM', () => {
    const { view, ydoc } = build({ readOnly: true, useYRoot: true })
    // 用第二张 Y.Doc 模拟远端：先同步全量，再改，然后把增量回填给本端
    const remote = new Y.Doc()
    Y.applyUpdate(remote, Y.encodeStateAsUpdate(ydoc))
    const f2 = remote.getXmlFragment('content')
    const last2 = f2.get(f2.length - 1) as Y.XmlElement
    const child = last2.get(0)
    if (child instanceof Y.XmlText) child.insert(child.length, ' REMOTE')
    Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(remote, Y.encodeStateVector(ydoc)))

    const pmText = view.state.doc.textContent ?? ''
    console.log('[remote] pm=', JSON.stringify(pmText))
    expect(pmText).toContain('BODY TEXT REMOTE')
    view.destroy()
  })
})
