/**
 * doc-format 退出列表回归测试。
 *
 * 锁定「只提升当前项、其余项与嵌套保留」的语义 —— 旧实现把整张列表全部拍平，
 * 退出第 3 项会把前两项也抹掉。
 *
 * @see frontend/src/components/office/doc/doc-format.ts
 */
import { describe, expect, it } from 'vitest'
import { EditorState, TextSelection } from 'prosemirror-state'
import { EditorView } from 'prosemirror-view'
import { swdSchema } from '@/lib/office/schema'
import { exitList } from '@/components/office/doc/doc-format'

const para = (text: string) => swdSchema.nodes.paragraph.create(null, swdSchema.text(text))
const item = (text: string) => swdSchema.nodes.listItem.create(null, para(text))

/** 光标定位到正文里首次出现的目标文本中间 */
function viewAtCursor(doc: ReturnType<typeof swdSchema.nodes.doc.create>, target: string): EditorView {
  let pos = -1
  doc.descendants((n, p) => {
    if (pos < 0 && n.isText && n.text === target) pos = p + 1
  })
  const state = EditorState.create({ doc })
  const tr = state.tr.setSelection(TextSelection.create(state.doc, pos))
  return new EditorView(document.createElement('div'), { state: state.apply(tr) })
}

describe('doc-format / exitList', () => {
  it('只提升当前项：3 项列表退出第 2 项 → 列表被拆成前后两段', () => {
    const list = swdSchema.nodes.orderedList.create(null, [item('一'), item('二'), item('三')])
    const doc = swdSchema.nodes.doc.create(null, [list])
    const view = viewAtCursor(doc, '二')
    exitList(view)

    const out = view.state.doc
    expect(out.childCount).toBe(3)
    expect(out.child(0).type.name).toBe('orderedList')
    expect(out.child(0).childCount).toBe(1)
    expect(out.child(1).type.name).toBe('paragraph')
    expect(out.child(1).textContent).toBe('二')
    expect(out.child(2).type.name).toBe('orderedList')
    expect(out.child(2).childCount).toBe(1)
    // 后段有序列表重新编号：1 + 1 + 1 = 3
    expect(out.child(2).attrs.start).toBe(3)
    view.destroy()
  })

  it('单项目列表退出 → 列表整体消失、只剩段落', () => {
    const list = swdSchema.nodes.bulletList.create(null, [item('唯一')])
    const doc = swdSchema.nodes.doc.create(null, [list])
    const view = viewAtCursor(doc, '唯一')
    exitList(view)

    const out = view.state.doc
    expect(out.childCount).toBe(1)
    expect(out.child(0).type.name).toBe('paragraph')
    expect(out.child(0).textContent).toBe('唯一')
    view.destroy()
  })

  it('退出带嵌套子列表的项：子列表整体跟随上提', () => {
    const inner = swdSchema.nodes.bulletList.create(null, [item('子')])
    const outerItem = swdSchema.nodes.listItem.create(null, [para('父'), inner])
    const list = swdSchema.nodes.bulletList.create(null, [outerItem, item('兄弟')])
    const doc = swdSchema.nodes.doc.create(null, [list])
    const view = viewAtCursor(doc, '父')
    exitList(view)

    const out = view.state.doc
    // 上提的项把「父 + 子列表」整块带出，兄弟项仍在后续列表里 → 3 个顶层块
    expect(out.childCount).toBe(3)
    expect(out.child(0).type.name).toBe('paragraph')
    expect(out.child(0).textContent).toBe('父')
    expect(out.child(1).type.name).toBe('bulletList')
    expect(out.child(1).childCount).toBe(1)
    expect(out.child(1).textContent).toBe('子')
    expect(out.child(2).type.name).toBe('bulletList')
    expect(out.child(2).childCount).toBe(1)
    expect(out.child(2).textContent).toBe('兄弟')
    view.destroy()
  })
})
