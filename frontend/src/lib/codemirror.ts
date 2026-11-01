/**
 * CodeMirror 6 编辑器封装 — 编辑器页的代码 / Markdown 编辑内核。
 *
 * 设计要点：
 * - 语言按需加载：LanguageDescription.matchFilename() 匹配文件名后动态 import
 *   对应语言包（Vite 自动分包，未用到的语言不进入首屏）
 * - Markdown 特殊配置：内嵌代码块语言交给 language-data（```python 也能高亮）
 * - 主题全 CSS 变量驱动（--md-sys-color-* / --scloud-syn-*），
 *   应用明暗与主色切换无需重建编辑器
 * - 大文件友好：CM6 虚拟化渲染（仅渲染视口附近的行，远超 textarea）
 */
import { EditorState, EditorSelection, type Extension, type Range, type ChangeSpec } from '@codemirror/state'
import {
  EditorView,
  keymap,
  lineNumbers,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  drawSelection,
  dropCursor,
  rectangularSelection,
  crosshairCursor,
  placeholder as cmPlaceholder,
  Decoration,
  ViewPlugin,
  type DecorationSet,
  type ViewUpdate,
} from '@codemirror/view'
import { defaultKeymap, history, historyKeymap, indentWithTab, undo as cmUndo, redo as cmRedo } from '@codemirror/commands'
import {
  bracketMatching,
  indentOnInput,
  syntaxHighlighting,
  HighlightStyle,
  LanguageDescription,
  syntaxTree,
  type LanguageSupport,
} from '@codemirror/language'
import { searchKeymap, highlightSelectionMatches } from '@codemirror/search'
import { GFM } from '@lezer/markdown'
import { languages } from '@codemirror/language-data'
import { tags as t } from '@lezer/highlight'
// lezer 的 highlight tags 已占用 `t`，翻译函数改用 `tr` 别名导入。
import { t as tr } from '@/stores/i18n-store'

export interface CodeEditorOptions {
  parent: HTMLElement
  doc: string
  /** 用于语言匹配的文件名（如 README.md / app.py） */
  filename: string
  /** 用户编辑（文档变化）回调 */
  onChange?: () => void
  /** Mod-S 保存回调 */
  onSave?: () => void
}

export interface CodeEditorHandle {
  /** 当前文档内容 */
  getValue(): string
  focus(): void
  destroy(): void
  /** 当前匹配到的语言名（无语言时为 null） */
  languageName(): string | null
  /** 应用 Markdown 格式（工具栏调用；非 md 文档为空操作） */
  format(kind: MdFormatKind): void
  /** 撤销（工具栏调用） */
  undo(): void
  /** 重做（工具栏调用） */
  redo(): void
}

/**
 * 语法着色色板 —— 内容语义色，固定色板（不随主色变化），
 * 值由 _editor.css 的 --scloud-syn-* 提供（明暗两套）。
 */
const highlightStyle = HighlightStyle.define([
  { tag: [t.keyword, t.modifier, t.operatorKeyword], color: 'var(--scloud-syn-keyword)' },
  { tag: [t.string, t.special(t.string), t.regexp], color: 'var(--scloud-syn-string)' },
  { tag: [t.number, t.bool, t.null, t.atom], color: 'var(--scloud-syn-number)' },
  { tag: [t.comment, t.lineComment, t.blockComment, t.docComment], color: 'var(--scloud-syn-comment)', fontStyle: 'italic' },
  { tag: [t.function(t.variableName), t.function(t.propertyName), t.labelName], color: 'var(--scloud-syn-function)' },
  { tag: [t.typeName, t.className, t.namespace, t.definition(t.typeName)], color: 'var(--scloud-syn-type)' },
  { tag: [t.definition(t.variableName), t.local(t.variableName)], color: 'var(--scloud-syn-variable)' },
  { tag: [t.variableName, t.propertyName], color: 'var(--md-sys-color-on-surface)' },
  { tag: [t.constant(t.variableName), t.standard(t.name), t.self], color: 'var(--scloud-syn-constant)' },
  { tag: [t.operator], color: 'var(--scloud-syn-operator)' },
  { tag: [t.punctuation, t.bracket, t.separator], color: 'var(--md-sys-color-on-surface-variant)' },
  { tag: [t.tagName, t.angleBracket], color: 'var(--scloud-syn-keyword)' },
  { tag: [t.attributeName], color: 'var(--scloud-syn-type)' },
  { tag: [t.attributeValue], color: 'var(--scloud-syn-string)' },
  { tag: [t.heading, t.strong], color: 'var(--md-sys-color-on-surface)', fontWeight: '700' },
  { tag: [t.emphasis], color: 'var(--md-sys-color-on-surface)', fontStyle: 'italic' },
  { tag: [t.link, t.url], color: 'var(--scloud-syn-link)', textDecoration: 'underline' },
  { tag: [t.meta, t.processingInstruction], color: 'var(--scloud-syn-comment)' },
  { tag: [t.invalid], color: 'var(--md-sys-color-error)' },
])

/** 编辑器主题 — 全部映射到应用主题变量（明暗自适应，无需重建） */
const editorTheme = EditorView.theme({
  '&': {
    height: '100%',
    backgroundColor: 'var(--md-sys-color-surface)',
    color: 'var(--md-sys-color-on-surface)',
    fontSize: 'var(--scloud-text-md)',
  },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': {
    fontFamily: 'ui-monospace, "SF Mono", "Cascadia Mono", Consolas, monospace',
    lineHeight: '1.6',
  },
  '.cm-content': { padding: 'var(--scloud-space-2) 0', caretColor: 'var(--md-sys-color-primary)' },
  '.cm-line': { padding: '0 var(--scloud-space-4) 0 var(--scloud-space-2)' },
  '.cm-gutters': {
    backgroundColor: 'var(--md-sys-color-surface)',
    color: 'var(--md-sys-color-outline)',
    borderRight: '1px solid var(--md-sys-color-surface-container-highest)',
    userSelect: 'none',
  },
  '.cm-lineNumbers .cm-gutterElement': { padding: '0 8px 0 12px', minWidth: '2.4em' },
  '.cm-activeLine': { backgroundColor: 'color-mix(in srgb, var(--md-sys-color-primary) 7%, transparent)' },
  '.cm-activeLineGutter': { backgroundColor: 'transparent', color: 'var(--md-sys-color-on-surface-variant)' },
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--md-sys-color-primary)', borderLeftWidth: '2px' },
  '.cm-selectionBackground': {
    backgroundColor: 'color-mix(in srgb, var(--md-sys-color-primary) 22%, transparent) !important',
  },
  '&.cm-focused .cm-selectionBackground': {
    backgroundColor: 'color-mix(in srgb, var(--md-sys-color-primary) 26%, transparent) !important',
  },
  '.cm-matchingBracket, &.cm-focused .cm-matchingBracket': {
    backgroundColor: 'color-mix(in srgb, var(--md-sys-color-tertiary) 24%, transparent)',
    outline: '1px solid color-mix(in srgb, var(--md-sys-color-tertiary) 45%, transparent)',
  },
  '.cm-selectionMatch': { backgroundColor: 'color-mix(in srgb, var(--md-sys-color-tertiary) 20%, transparent)' },
  '.cm-placeholder': { color: 'var(--md-sys-color-outline)', fontStyle: 'italic' },
  /* 搜索面板 */
  '.cm-panels': {
    backgroundColor: 'var(--md-sys-color-surface-container)',
    color: 'var(--md-sys-color-on-surface)',
    border: 'none',
  },
  '.cm-panel.cm-search input, .cm-panel.cm-search button': {
    fontFamily: 'inherit',
    fontSize: 'var(--scloud-text-sm)',
    backgroundColor: 'var(--md-sys-color-surface-container-highest)',
    color: 'var(--md-sys-color-on-surface)',
    border: '1px solid var(--md-sys-color-outline-variant)',
    borderRadius: 'var(--scloud-radius-sm)',
    padding: '2px 8px',
  },
  '.cm-panel.cm-search label': { color: 'var(--md-sys-color-on-surface-variant)' },
})

// ============================================================
// Markdown 实时渲染（Live Preview）
//
// 编辑区内直接呈现渲染后的样式：标题放大加粗、**加粗** 变粗、
// `code` 等宽高亮背景、引用带左边框……同时把语法标记符（# * ` ~~ 等）
// 淡化显示，让"所见"接近最终渲染效果，又保留可编辑的源码。
//
// 实现：ViewPlugin + Decoration，只处理可见范围（大文档不卡）。
// ============================================================

const dimMark = Decoration.mark({ class: 'cm-md-dim' })
const inlineMark = (cls: string) => Decoration.mark({ class: cls })
const blockLine = (cls: string) => Decoration.line({ class: cls })

const HEADING_LINE = ['cm-md-h1', 'cm-md-h2', 'cm-md-h3', 'cm-md-h4', 'cm-md-h5', 'cm-md-h6']

/** 需要淡化的标记符节点 */
const DIM_NODES = new Set([
  'HeaderMark',
  'EmphasisMark',
  'StrongEmphasisMark',
  'CodeMark',
  'StrikethroughMark',
  'QuoteMark',
  'LinkMark',
  'Escape',
])

function buildMarkdownDecorations(view: EditorView): DecorationSet {
  const ranges: Range<Decoration>[] = []
  const doc = view.state.doc
  for (const { from, to } of view.visibleRanges) {
    syntaxTree(view.state).iterate({
      from,
      to,
      enter(node) {
        const name = node.name

        // 标题行（ATX: #xxx / Setext: xxx + ===）
        if (name.startsWith('ATXHeading') || name.startsWith('SetextHeading')) {
          const level = Number(name.slice(-1))
          if (level >= 1 && level <= 6) {
            // 行装饰必须落在行首
            ranges.push(blockLine(HEADING_LINE[level - 1]).range(doc.lineAt(node.from).from))
          }
          return
        }

        if (DIM_NODES.has(name)) {
          ranges.push(dimMark.range(node.from, node.to))
          return
        }

        switch (name) {
          case 'StrongEmphasis':
            ranges.push(inlineMark('cm-md-strong').range(node.from, node.to))
            return
          case 'Emphasis':
            ranges.push(inlineMark('cm-md-em').range(node.from, node.to))
            return
          case 'Strikethrough':
            ranges.push(inlineMark('cm-md-strike').range(node.from, node.to))
            return
          case 'InlineCode':
            ranges.push(inlineMark('cm-md-inline-code').range(node.from, node.to))
            return
          case 'FencedCode':
          case 'CodeBlock':
            ranges.push(inlineMark('cm-md-code').range(node.from, node.to))
            return
          case 'Blockquote': {
            // 块内每一行加左边框
            const startLine = doc.lineAt(node.from).number
            const endLine = doc.lineAt(node.to).number
            for (let n = startLine; n <= endLine; n++) {
              ranges.push(blockLine('cm-md-quote-line').range(doc.line(n).from))
            }
            return
          }
          case 'Link':
            ranges.push(inlineMark('cm-md-link').range(node.from, node.to))
            return
          case 'URL':
            ranges.push(inlineMark('cm-md-url').range(node.from, node.to))
            return
          case 'HorizontalRule':
            ranges.push(blockLine('cm-md-hr').range(doc.lineAt(node.from).from))
            return
        }
      },
    })
  }
  return Decoration.set(ranges, true)
}

export const markdownLivePreview = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet
    constructor(view: EditorView) {
      this.decorations = buildMarkdownDecorations(view)
    }
    update(update: ViewUpdate) {
      if (update.docChanged || update.viewportChanged) {
        this.decorations = buildMarkdownDecorations(update.view)
      }
    }
  },
  { decorations: (v) => v.decorations },
)

// ============================================================
// Markdown 格式操作（供编辑器工具栏调用）
// ============================================================

export type MdFormatKind =
  | 'bold'
  | 'italic'
  | 'strike'
  | 'inlineCode'
  | 'heading1'
  | 'heading2'
  | 'heading3'
  | 'bulletList'
  | 'orderedList'
  | 'quote'
  | 'codeBlock'
  | 'link'

/** 行首前缀类操作（可 toggle） */
const LINE_PREFIX: Partial<Record<MdFormatKind, string>> = {
  heading1: '# ',
  heading2: '## ',
  heading3: '### ',
  bulletList: '- ',
  orderedList: '1. ',
  quote: '> ',
}

/** 选区包裹类操作 */
const WRAP_PAIR: Partial<Record<MdFormatKind, [string, string]>> = {
  bold: ['**', '**'],
  italic: ['*', '*'],
  strike: ['~~', '~~'],
  inlineCode: ['`', '`'],
  link: ['[', '](url)'],
}

/** 行首已有标记（用于 toggle：先移除旧前缀） */
const EXISTING_PREFIX = /^(#{1,6}\s|>\s|-{1}\s|\d+\.\s)/

/** 对选中行切换行首前缀；返回变更与首行偏移 */
function toggleLinePrefix(state: EditorState, prefix: string): { changes: ChangeSpec[]; delta: number } {
  const doc = state.doc
  const sel = state.selection.main
  const startLine = doc.lineAt(sel.from).number
  const endLine = doc.lineAt(sel.to).number
  const changes: ChangeSpec[] = []
  let delta = 0
  for (let n = startLine; n <= endLine; n++) {
    const line = doc.line(n)
    const m = line.text.match(EXISTING_PREFIX)
    if (m) {
      // 已有前缀 == 目标前缀 → 视为关闭，不再插入
      const removed = m[0]
      changes.push({ from: line.from, to: line.from + removed.length })
      delta -= removed.length
      if (removed === prefix) continue
    }
    changes.push({ from: line.from, insert: prefix })
    delta += prefix.length
  }
  return { changes, delta }
}

/** 应用 Markdown 格式（作用于当前选区 / 光标所在行） */
export function applyMarkdownFormat(view: EditorView, kind: MdFormatKind): void {
  const { state } = view
  view.focus()

  // 代码块：整段前后各插一行 ```
  if (kind === 'codeBlock') {
    const sel = state.selection.main
    const changes: ChangeSpec[] = [
      { from: sel.from, insert: '```\n' },
      { from: sel.to, insert: '\n```' },
    ]
    view.dispatch({ changes, selection: { anchor: sel.from + 4 } })
    return
  }

  const prefix = LINE_PREFIX[kind]
  if (prefix) {
    const { changes, delta } = toggleLinePrefix(state, prefix)
    const sel = state.selection.main
    const anchor = Math.max(0, sel.from + delta)
    view.dispatch({ changes, selection: { anchor } })
    return
  }

  const pair = WRAP_PAIR[kind]
  if (pair) {
    const [before, after] = pair
    view.dispatch(
      state.changeByRange((range) => ({
        changes: [
          { from: range.from, insert: before },
          { from: range.to, insert: after },
        ],
        range: range.empty
          ? EditorSelection.cursor(range.from + before.length)
          : EditorSelection.range(range.from + before.length, range.to + before.length),
      })),
    )
    // 链接：插入后选中 url 占位，便于直接改写
    if (kind === 'link') {
      const sel = view.state.selection.main
      const urlStart = sel.to - 4 // "](" 后的 url 起点（相对插入后光标位置）
      if (urlStart > sel.from) view.dispatch({ selection: EditorSelection.range(urlStart, urlStart + 3) })
    }
  }
}

/** 把 LanguageDescription 加载为可用的语言扩展（Markdown 走内嵌代码语言配置） */
async function loadLanguage(filename: string, onLoadStart?: () => void): Promise<{ support: LanguageSupport | null; name: string | null }> {
  const desc = LanguageDescription.matchFilename(languages, filename)
  if (!desc) return { support: null, name: null }
  try {
    onLoadStart?.()
    if (desc.name === 'Markdown') {
      const { markdown } = await import('@codemirror/lang-markdown')
      // GFM：删除线/表格/任务列表等扩展语法；codeLanguages：```python 等内嵌代码块复用 language-data
      return { support: markdown({ extensions: [GFM], codeLanguages: languages }), name: desc.name }
    }
    const support = await desc.load()
    return { support, name: desc.name }
  } catch {
    return { support: null, name: null }
  }
}

/**
 * 创建代码编辑器。
 * 语言包异步加载（本地 chunk，通常毫秒级），加载完成后再挂载视图。
 */
export async function createCodeEditor(opts: CodeEditorOptions): Promise<CodeEditorHandle> {
  const { support, name } = await loadLanguage(opts.filename)

  const extensions: Extension[] = [
    lineNumbers(),
    highlightActiveLineGutter(),
    highlightSpecialChars(),
    history(),
    drawSelection(),
    dropCursor(),
    EditorState.allowMultipleSelections.of(true),
    indentOnInput(),
    bracketMatching(),
    rectangularSelection(),
    crosshairCursor(),
    highlightActiveLine(),
    highlightSelectionMatches(),
    EditorView.lineWrapping,
    syntaxHighlighting(highlightStyle),
    editorTheme,
    keymap.of([
      {
        key: 'Mod-s',
        run: () => {
          opts.onSave?.()
          return true
        },
      },
      ...defaultKeymap,
      ...historyKeymap,
      ...searchKeymap,
      indentWithTab,
    ]),
    EditorView.updateListener.of((update) => {
      if (update.docChanged) opts.onChange?.()
    }),
  ]
  if (support) extensions.push(support)
  // Markdown：编辑区内实时呈现渲染样式
  if (name === 'Markdown') extensions.push(markdownLivePreview)
  if (!opts.doc) extensions.push(cmPlaceholder(tr('editor.emptyFile')))

  const state = EditorState.create({ doc: opts.doc, extensions })
  const view = new EditorView({ state, parent: opts.parent })

  return {
    getValue: () => view.state.doc.toString(),
    focus: () => view.focus(),
    destroy: () => view.destroy(),
    languageName: () => name,
    format: (kind: MdFormatKind) => {
      if (name === 'Markdown') applyMarkdownFormat(view, kind)
    },
    undo: () => {
      cmUndo(view)
      view.focus()
    },
    redo: () => {
      cmRedo(view)
      view.focus()
    },
  }
}
