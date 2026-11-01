/**
 * swd 查找替换（Ctrl+F）：匹配高亮插件 + 查找条 UI。
 *
 * 高亮由 decoration 表达，不进文档内容；协作 / 单机共用同一插件与查找条。
 * 插件状态（FindState）在文档或 meta 变化时按新文档重算 matches，
 * 查找条只负责输入 / 跳转 / 替换并往事务里写 findPluginKey meta。
 */
import { Plugin, PluginKey, TextSelection } from 'prosemirror-state'
import { Decoration, DecorationSet, type EditorView } from 'prosemirror-view'
import type { Node as PMNode } from 'prosemirror-model'
import { createCompactIconBtn } from '@/components/md'
import { t } from '@/stores/i18n-store'

export interface FindMatch {
  from: number
  to: number
}

export interface FindState {
  query: string
  matches: FindMatch[]
  index: number
  decorations: DecorationSet
}

export const findPluginKey = new PluginKey<FindState>('swdFind')

/** 扫描文档文本节点，收集所有匹配（大小写不敏感） */
function collectMatches(doc: PMNode, query: string): FindMatch[] {
  if (!query) return []
  const q = query.toLowerCase()
  const out: FindMatch[] = []
  doc.descendants((node, pos) => {
    if (!node.isText || !node.text) return
    const text = node.text.toLowerCase()
    let i = text.indexOf(q)
    while (i !== -1) {
      out.push({ from: pos + i, to: pos + i + q.length })
      i = text.indexOf(q, i + q.length)
    }
  })
  return out
}

function buildFindState(doc: PMNode, query: string, index = 0): FindState {
  const matches = collectMatches(doc, query)
  const safeIndex = matches.length === 0 ? 0 : Math.min(Math.max(index, 0), matches.length - 1)
  const decorations = DecorationSet.create(
    doc,
    matches.map((m, i) =>
      Decoration.inline(m.from, m.to, {
        class: i === safeIndex ? 'swd-find-hit swd-find-current' : 'swd-find-hit',
      }),
    ),
  )
  return { query, matches, index: safeIndex, decorations }
}

/** 查找替换插件（协作/单机共用；高亮由 decoration 表达，不进文档内容） */
export const findPlugin = new Plugin<FindState>({
  key: findPluginKey,
  state: {
    init: (_config, state) => buildFindState(state.doc, ''),
    apply(tr, old, _oldState, newState) {
      const meta = tr.getMeta(findPluginKey) as { query?: string; index?: number } | undefined
      if (!tr.docChanged && !meta) return old
      const query = meta?.query !== undefined ? meta.query : old.query
      const index = meta?.index !== undefined ? meta.index : old.index
      return buildFindState(newState.doc, query, index)
    },
  },
  props: {
    decorations: (state) => findPluginKey.getState(state)?.decorations ?? DecorationSet.empty,
  },
})

export interface DocFindBar {
  /** 查找条根元素（宿主销毁时 remove） */
  el: HTMLElement
  /** 呼出查找条（Ctrl+F） */
  open(): void
  /** 文档变化后刷新计数（仅当查找条可见） */
  refreshCount(): void
}

/**
 * 安装查找条：DOM 插入到 host 中 anchor 之前。
 *
 * anchor 必须**已经是 host 的子节点**，否则 insertBefore 抛 NotFoundError。
 * 该异常发生在编辑器挂载中途，会让整个文档编辑器打不开（后续的工具栏 / 缩放 /
 * 状态栏构建全部拿不到执行），因此这里对锚点做同父校验并降级为"插到 host 最前"，
 * 而不是让调用方的疏忽变成整页崩溃（同 sheet-find.ts 的 installSheetFind）。
 */
export function installDocFind(opts: {
  /** 取当前 EditorView（挂载期间恒非空；销毁后为 null） */
  getView: () => EditorView | null
  /** 只读会话只提供查找（高亮/跳转），不提供替换入口 */
  readOnly: boolean
  host: HTMLElement
  /** 插入参考点（须是 host 的子节点）；不合法时降级为插到 host 最前 */
  anchor?: HTMLElement | null
}): DocFindBar {
  const { getView, readOnly, host, anchor } = opts

  const findBar = document.createElement('div')
  findBar.className = 'scloud-swd-findbar'
  findBar.style.display = 'none'

  const findInput = document.createElement('input')
  findInput.className = 'scloud-swd-find-input'
  findInput.placeholder = t('office.findPlaceholder')
  const findCount = document.createElement('span')
  findCount.className = 'scloud-swd-find-count'

  const mkBtn = (icon: string, label: string, run: () => void, text?: string): HTMLElement => {
    if (text) {
      const b = document.createElement('button')
      b.className = 'scloud-swd-find-btn'
      b.textContent = text
      b.title = label
      b.addEventListener('click', run)
      return b
    }
    const b = createCompactIconBtn(icon, label, 24, 12)
    b.addEventListener('click', run)
    return b
  }

  const findState = (): FindState | undefined => findPluginKey.getState(getView()!.state)
  const updateCount = (): void => {
    const s = findState()
    if (!s) return
    findCount.textContent = !s.query
      ? ''
      : s.matches.length
        ? `${s.index + 1} / ${s.matches.length}`
        : t('office.findNone')
  }
  const gotoMatch = (i: number): void => {
    const view = getView()
    const s = findState()
    if (!view || !s || s.matches.length === 0) return
    const idx = ((i % s.matches.length) + s.matches.length) % s.matches.length
    const m = s.matches[idx]!
    view.dispatch(
      view.state.tr.setMeta(findPluginKey, { index: idx }).setSelection(
        TextSelection.create(view.state.doc, m.from, m.to),
      ).scrollIntoView(),
    )
    updateCount()
  }
  const runFind = (): void => {
    const view = getView()
    if (!view) return
    view.dispatch(view.state.tr.setMeta(findPluginKey, { query: findInput.value.trim(), index: 0 }))
    updateCount()
    const s = findState()
    if (s?.matches.length) gotoMatch(0)
  }
  const stepFind = (d: number): void => {
    const s = findState()
    if (!s?.matches.length) return
    gotoMatch(s.index + d)
  }
  const replaceOne = (): void => {
    const view = getView()
    const s = findState()
    if (!view || !s?.matches.length) return
    const m = s.matches[s.index]!
    // 替换为空串必须走 delete：schema.text('') 会插入 0 长度文本节点（残留脏节点）
    const tr = replaceInput.value
      ? view.state.tr.replaceWith(m.from, m.to, view.state.schema.text(replaceInput.value))
      : view.state.tr.delete(m.from, m.to)
    view.dispatch(tr.scrollIntoView())
    updateCount()
  }
  const replaceAll = (): void => {
    const view = getView()
    const s = findState()
    if (!view || !s?.matches.length) return
    const tr = view.state.tr
    // 从后往前替换，避免前段替换导致后段位置偏移
    for (let i = s.matches.length - 1; i >= 0; i--) {
      const m = s.matches[i]!
      if (replaceInput.value) tr.replaceWith(m.from, m.to, view.state.schema.text(replaceInput.value))
      else tr.delete(m.from, m.to)
    }
    view.dispatch(tr.scrollIntoView())
    updateCount()
  }
  const closeFind = (): void => {
    const view = getView()
    findBar.style.display = 'none'
    if (!view) return
    view.dispatch(view.state.tr.setMeta(findPluginKey, { query: '' }))
    view.focus()
  }
  const open = (): void => {
    findBar.style.display = ''
    findInput.focus()
    findInput.select()
    if (findInput.value.trim()) runFind()
  }

  const prevFindBtn = mkBtn('ri-arrow-up-s-line', t('office.findPrev'), () => stepFind(-1))
  const nextFindBtn = mkBtn('ri-arrow-down-s-line', t('office.findNext'), () => stepFind(1))
  const replaceInput = document.createElement('input')
  replaceInput.className = 'scloud-swd-find-input'
  replaceInput.placeholder = t('office.replacePlaceholder')
  findBar.append(findInput, findCount, prevFindBtn, nextFindBtn)
  // 只读会话只提供查找（高亮/跳转），不提供替换入口
  if (!readOnly) {
    findBar.append(
      replaceInput,
      mkBtn('', t('office.replace'), replaceOne, t('office.replace')),
      mkBtn('', t('office.replaceAll'), replaceAll, t('office.replaceAll')),
    )
  }
  findBar.append(mkBtn('ri-close-line', t('common.close'), closeFind))
  findInput.addEventListener('input', runFind)
  findInput.addEventListener('keydown', (e) => {
    e.stopPropagation()
    if (e.key === 'Enter') {
      e.preventDefault()
      stepFind(e.shiftKey ? -1 : 1)
    } else if (e.key === 'Escape') {
      e.preventDefault()
      closeFind()
    }
  })
  replaceInput.addEventListener('keydown', (e) => {
    e.stopPropagation()
    if (e.key === 'Enter') {
      e.preventDefault()
      replaceOne()
    } else if (e.key === 'Escape') {
      e.preventDefault()
      closeFind()
    }
  })
  // 锚点必须与插入点同父，否则 insertBefore 抛 NotFoundError（并让整个挂载失败）
  if (anchor && anchor.parentElement === host) host.insertBefore(findBar, anchor)
  else if (host.firstChild) host.insertBefore(findBar, host.firstChild)
  else host.appendChild(findBar)

  return {
    el: findBar,
    open,
    refreshCount(): void {
      if (findBar.style.display !== 'none') updateCount()
    },
  }
}
