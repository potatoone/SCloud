/**
 * swd 工具栏：关键功能组（撤销/重做/打印/导出/页面设置）+ 格式组
 * （行内格式 / 颜色 / 字号 / 链接 / 对齐 / 段落样式 / 列表 / 表格 / 单元格 / 插图）
 * + 编辑区右键菜单。
 *
 * 菜单当前值指示（图标 / 色条 / 高亮）统一由 syncFmt 刷新（选区变化后由主函数
 * dispatch 回调触发）；悬停预览只在单机开放（协作下预览事务会被 yUndoPlugin
 * 收进撤销栈，故 canPreview = !collab）。
 */
import type { EditorView } from 'prosemirror-view'
import { TextSelection } from 'prosemirror-state'
import { selectAll, toggleMark, wrapIn } from 'prosemirror-commands'
import { createCompactIconBtn } from '@/components/md'
import { markToolbarPriority, toolbarHost, type ToolbarPriority } from '@/components/editor-toolbar'
import { ContextMenu } from '@/components/file/context-menu'
import { inputDialog, toast } from '@/components/ui'
import { t } from '@/stores/i18n-store'
import { swdSchema, type PMJSON } from '@/lib/office/schema'
import { pagePixelMargins, pagePixelSize, type SwdPageSettings } from '@/lib/office/page-model'
import {
  createMenuButton,
  openColorMenu,
  openFontSizeGrid,
  openTableGrid,
  quickColorRow,
  type OfficeMenuItem,
} from '../office-menu'
import { printElement } from '../print'
import { openPrintPreview } from '../print-preview'
import { createExportMenuButton } from '../save-menu'
import { openPageSetupDialog } from '../page-setup-dialog'
import type { CollabHandle } from '../collab'
import {
  addColumnAfter,
  addColumnBefore,
  addRowAfter,
  addRowBefore,
  deleteColumn,
  deleteRow,
  deleteTable,
  equalizeTableCols,
  insertTableAt,
  mergeCells,
  rowIsHeader,
  selectionHasSpan,
  splitCell,
  tableContext,
  tableHasCustomCols,
  toggleHeaderRow,
} from './doc-table'
import {
  applyLevel,
  blockAttrValue,
  blockTargets,
  bumpIndent,
  currentAlign,
  currentCellStyle,
  currentHref,
  currentLevel,
  exitList,
  inList,
  markAttrs,
  markOn,
  insertPageBreak,
  selectedCells,
  selectedImages,
  setBlockAttrs,
  setCellAttrs,
  setImageSize,
  setMark,
  setParaAttr,
} from './doc-format'
import { forEachImageSrc, pickAndInsertImage } from './doc-assets'

export interface DocToolbarDeps {
  container: HTMLElement
  toolbar: HTMLElement
  /** 编辑区根节点（右键菜单锚点） */
  editHost: HTMLElement
  path: string
  /** 取当前 EditorView（挂载期间恒非空；销毁后为 null，入口处判空返回） */
  getView: () => EditorView | null
  readOnly: boolean
  collab: CollabHandle | null
  undo(): void
  redo(): void
  /** 单机资产表（导出 docx 收集引用用） */
  getAssets(): Map<string, Blob>
  /** 资产名 → Blob（协作 Y.Map / 单机本地 Map 的统一读口） */
  getAssetBlob(name: string): Blob | null
  /** 插图时写入资产表（协作 Y.Map / 单机本地 Map 的统一写口） */
  writeAsset(name: string, file: File): Promise<void> | void
  currentPage(): SwdPageSettings
  applyPage(page: SwdPageSettings): void
}

export interface DocToolbar {
  /** 格式按钮组（宿主销毁时 remove） */
  fmtGroup: HTMLElement
  /** 关键功能组（宿主销毁时 remove） */
  keyGroup: HTMLElement
  /** 选区变化后刷新按钮高亮与菜单按钮的当前值指示（图标 / 色条） */
  syncFmt(): void
}

export function installDocToolbar(deps: DocToolbarDeps): DocToolbar {
  const { container, toolbar, editHost, path, readOnly, collab } = deps
  // 协作模式下每次预览事务都会被 yUndoPlugin 收进撤销栈，故只给菜单不给预览
  const canPreview = !collab

  // ---- 行内开关型格式：按下即生效，按钮高亮反映当前选区状态 ----
  const inlineItems: { run: (view: EditorView) => void; icon: string; label: () => string; on: (view: EditorView) => boolean }[] = [
    { run: (v) => toggleMark(swdSchema.marks.bold)(v.state, v.dispatch), icon: 'ri-bold', label: () => t('editor.fmtBold'), on: (v) => markOn(v, swdSchema.marks.bold) },
    { run: (v) => toggleMark(swdSchema.marks.italic)(v.state, v.dispatch), icon: 'ri-italic', label: () => t('editor.fmtItalic'), on: (v) => markOn(v, swdSchema.marks.italic) },
    { run: (v) => toggleMark(swdSchema.marks.underline)(v.state, v.dispatch), icon: 'ri-underline', label: () => t('office.fmtUnderline'), on: (v) => markOn(v, swdSchema.marks.underline) },
    { run: (v) => toggleMark(swdSchema.marks.strike)(v.state, v.dispatch), icon: 'ri-strikethrough', label: () => t('editor.fmtStrike'), on: (v) => markOn(v, swdSchema.marks.strike) },
  ]

  /** 段落样式：正文 / 标题 1-6（菜单；按钮图标反映当前级别） */
  const LEVEL_ICON = ['ri-text', 'ri-h-1', 'ri-h-2', 'ri-h-3', 'ri-h-4', 'ri-h-5', 'ri-h-6']
  const LEVEL_LABEL = [
    'office.fmtBody',
    'editor.fmtH1',
    'editor.fmtH2',
    'editor.fmtH3',
    'editor.fmtH4',
    'editor.fmtH5',
    'editor.fmtH6',
  ]
  const levelMenu = createMenuButton({
    icon: 'ri-text',
    title: t('office.fmtBlockType'),
    priority: 0, // 段落样式是主要格式：永不收纳
    // 主区直接套用上次段落样式（WPS 直觉）：首次默认正文。
    // 必须是 0（正文），不能用 -1 之类的哨兵 —— onApply 会把该值原样交给
    // applyLevel，而 -1 会被当成标题级别写进文档（详见 applyLevel 注释）。
    // 这里 0 与 LEVEL_ICON/LEVEL_LABEL 的下标约定一致。
    initialValue: 0,
    onApply: (v) => {
      const view = deps.getView()
      if (view) applyLevel(view, v as number)
    },
    items: (): OfficeMenuItem[] => {
      const view = deps.getView()
      const cur = view ? currentLevel(view) : -1
      const out: OfficeMenuItem[] = []
      for (let lv = 0; lv <= 6; lv++) {
        out.push({
          label: t(LEVEL_LABEL[lv]!),
          icon: LEVEL_ICON[lv]!,
          checked: cur === lv,
          run: () => {
            const v = deps.getView()
            if (v) applyLevel(v, lv)
            levelMenu.remember(lv)
          },
        })
      }
      return out
    },
  })

  // ---- 多值功能：下拉菜单（可选值可见 + 悬停预览） ----
  const ALIGN_ICON: Record<string, string> = {
    left: 'ri-align-left',
    center: 'ri-align-center',
    right: 'ri-align-right',
    justify: 'ri-align-justify',
    // 分散对齐：remixicon 没有专用图标，横向双向箭头表达"每行都向两侧撑开"
    distributed: 'ri-expand-horizontal-line',
  }
  /** 对齐：左 / 中 / 右 / 两端 / 分散，按钮图标反映当前值 */
  let alignRevert: () => void = () => {}
  const alignMenu = createMenuButton({
    icon: 'ri-align-left',
    title: t('office.fmtAlign'),
    priority: 1,
    // 主区直接套用上次对齐方式；图标随当前对齐变（WPS 对齐按钮反映当前值）
    initialValue: 'left',
    onApply: (v) => {
      const view = deps.getView()
      if (!view) return
      setBlockAttrs(
        view,
        blockTargets(view).map((b) => ({ pos: b.pos, attrs: { ...b.attrs, align: v as string } })),
        true,
      )
      view.focus()
    },
    onRemember: (v) => alignMenu.setIcon(ALIGN_ICON[v as string] ?? 'ri-align-left'),
    items: () => {
      const view = deps.getView()
      if (!view) return []
      const snapshot = blockTargets(view)
      alignRevert = () => setBlockAttrs(view, snapshot, false)
      const cur = currentAlign(view) ?? 'left'
      const withAlign = (value: string): { pos: number; attrs: Record<string, unknown> }[] =>
        snapshot.map((b) => ({ pos: b.pos, attrs: { ...b.attrs, align: value } }))
      const values: [string, string][] = [
        ['left', 'office.alignLeft'],
        ['center', 'office.alignCenter'],
        ['right', 'office.alignRight'],
        ['justify', 'office.alignJustify'],
        ['distributed', 'office.alignDistributed'],
      ]
      return values.map(([value, key]) => ({
        label: t(key),
        icon: ALIGN_ICON[value]!,
        checked: cur === value,
        preview: canPreview ? () => setBlockAttrs(view, withAlign(value), false) : undefined,
        run: () => {
          setBlockAttrs(view, withAlign(value), true)
          alignMenu.remember(value)
          view.focus()
        },
      }))
    },
    revertPreview: () => alignRevert(),
  })

  /** 字体颜色：主题色 / 标准色 / 最近使用 / 自定义，按钮色条反映当前值 */
  let colorRevert: () => void = () => {}
  const colorMenu = createMenuButton({
    icon: 'ri-font-color',
    title: t('office.fmtColor'),
    priority: 1,
    // 主区直接套用上次字色；色条反映当前字色
    initialValue: null,
    onApply: (v) => {
      const view = deps.getView()
      if (!view) return
      setMark(view, swdSchema.marks.color, v ? { color: v as string } : null, true)
      view.focus()
    },
    onRemember: (v) => colorMenu.setAccent((v as string) ?? null),
    open: (anchor) => {
      const view = deps.getView()
      if (!view) return
      const orig = markAttrs(view, swdSchema.marks.color)
      colorRevert = () => setMark(view, swdSchema.marks.color, orig, false)
      openColorMenu(anchor, {
        current: orig ? String(orig.color ?? '') || null : null,
        onPreview: canPreview
          ? (color) => setMark(view, swdSchema.marks.color, color ? { color } : null, false)
          : undefined,
        onPick: (color) => {
          setMark(view, swdSchema.marks.color, color ? { color } : null, true)
          colorMenu.remember(color)
          view.focus()
        },
        revertPreview: () => colorRevert(),
      })
    },
  })

  /** 字号：档位列表，当前值打勾 */
  const sizeMenu = createMenuButton({
    icon: 'ri-font-size-2',
    title: t('office.fmtFontSize'),
    priority: 2,
    // 主区直接套用上次字号（null = 默认）
    initialValue: null,
    onApply: (v) => {
      const view = deps.getView()
      if (!view) return
      setMark(
        view,
        swdSchema.marks.fontSize,
        v == null ? null : { pt: `${v as number}pt` },
        true,
      )
      view.focus()
    },
    open: (anchor) => {
      const view = deps.getView()
      if (!view) return
      const orig = markAttrs(view, swdSchema.marks.fontSize)
      const pt = Number.parseInt(String(orig?.pt ?? ''), 10)
      openFontSizeGrid(anchor, {
        current: Number.isFinite(pt) ? pt : null,
        // 无「默认字号」项，null 不会出现；显式挡掉以满足网格菜单的签名
        onPreview: canPreview
          ? (size) => {
              if (size == null) return
              setMark(view, swdSchema.marks.fontSize, { pt: `${size}pt` }, false)
            }
          : undefined,
        onPick: (size) => {
          if (size == null) return
          setMark(view, swdSchema.marks.fontSize, { pt: `${size}pt` }, true)
          sizeMenu.remember(size)
          view.focus()
        },
        revertPreview: () => setMark(view, swdSchema.marks.fontSize, orig, false),
      })
    },
  })

  /** 列表：项目符号 / 编号 / 退出列表，当前所在列表打勾 */
  const listMenu = createMenuButton({
    icon: 'ri-list-unordered',
    title: t('editor.fmtList'),
    priority: 2,
    items: (): OfficeMenuItem[] => {
      const view = deps.getView()
      if (!view) return []
      const bullet = inList(view, 'bulletList')
      const ordered = inList(view, 'orderedList')
      return [
        { label: t('editor.fmtList'), icon: 'ri-list-unordered', checked: bullet, run: () => { const v = deps.getView(); if (v) wrapIn(swdSchema.nodes.bulletList)(v.state, v.dispatch) } },
        { label: t('editor.fmtOrderedList'), icon: 'ri-list-ordered', checked: ordered, run: () => { const v = deps.getView(); if (v) wrapIn(swdSchema.nodes.orderedList)(v.state, v.dispatch) } },
        {
          label: t('office.fmtListNone'),
          icon: 'ri-list-check-3',
          separatorBefore: true,
          disabled: !bullet && !ordered,
          run: () => {
            const v = deps.getView()
            if (v) exitList(v)
          },
        },
      ]
    },
  })

  /** 单元格样式：底色（色板）/ 垂直对齐 / 清除（光标不在表格内时禁用并置灰） */
  let cellStyleRevert: () => void = () => {}
  const cellMenu = createMenuButton({
    icon: 'ri-table-3',
    title: t('office.cellMenu'),
    priority: 2,
    items: (): OfficeMenuItem[] => {
      const view = deps.getView()
      if (!view) return []
      const snapshot = selectedCells(view)
      cellStyleRevert = () => setCellAttrs(view, snapshot, false)
      const inTable = snapshot.length > 0
      const cur = currentCellStyle(view)
      const valignValues: ['top' | 'middle' | 'bottom', string, string][] = [
        ['top', 'ri-align-top', 'office.valignTop'],
        ['middle', 'ri-align-vertically', 'office.valignMiddle'],
        ['bottom', 'ri-align-bottom', 'office.valignBottom'],
      ]
      return [
        {
          label: t('office.cellBg'),
          swatch: cur.bg,
          disabled: !inTable,
          // 色板是独立浮层：先关掉本菜单再弹出（锚在同一按钮上）
          run: () => {
            const withBg = (bg: string | null): { pos: number; attrs: Record<string, unknown> }[] =>
              snapshot.map((c) => ({ pos: c.pos, attrs: { ...c.attrs, bg } }))
            openColorMenu(cellMenu.el, {
              current: cur.bg,
              noneLabel: t('office.menuColorNone'),
              onPreview: canPreview ? (bg) => setCellAttrs(view, withBg(bg), false) : undefined,
              onPick: (bg) => {
                setCellAttrs(view, withBg(bg), true)
                view.focus()
              },
              revertPreview: () => cellStyleRevert(),
            })
          },
        },
        ...valignValues.map(([value, icon, key]) => ({
          label: t(key),
          icon,
          checked: cur.valign === value,
          disabled: !inTable,
          preview: canPreview
            ? () => setCellAttrs(view, snapshot.map((c) => ({ pos: c.pos, attrs: { ...c.attrs, valign: value } })), false)
            : undefined,
          run: () => {
            setCellAttrs(view, snapshot.map((c) => ({ pos: c.pos, attrs: { ...c.attrs, valign: value } })), true)
            view.focus()
          },
        })),
        {
          label: t('office.cellStyleClear'),
          icon: 'ri-eraser-line',
          separatorBefore: true,
          disabled: !inTable,
          run: () => {
            setCellAttrs(view, snapshot.map((c) => ({ pos: c.pos, attrs: { ...c.attrs, bg: null, valign: null } })), true)
            view.focus()
          },
        },
      ]
    },
    revertPreview: () => cellStyleRevert(),
  })

  /** 插入表格：网格选择器（悬停显示 N × M，不再固定 3×3） */
  const tableMenu = createMenuButton({
    icon: 'ri-table-line',
    title: t('office.fmtTable'),
    priority: 2,
    open: (anchor) =>
      openTableGrid(anchor, {
        onPick: (rows, cols) => {
          const view = deps.getView()
          if (!view) return
          insertTableAt(view, rows, cols)
          view.focus()
        },
      }),
  })

  /** 表格操作：插入 / 删除行列（光标不在表格内时整组禁用，不再静默无反应） */
  const tableOpsMenu = createMenuButton({
    icon: 'ri-table-2',
    title: t('office.fmtTableOps'),
    priority: 2,
    items: (): OfficeMenuItem[] => {
      const view = deps.getView()
      const ctx = view ? tableContext(view) : null
      const disabled = !ctx
      const header = view ? rowIsHeader(view) : false
      return [
        { label: t('office.fmtRowBefore'), icon: 'ri-insert-row-top', disabled, run: () => { const v = deps.getView(); if (v) addRowBefore(v) } },
        { label: t('office.fmtRowAfter'), icon: 'ri-insert-row-bottom', disabled, run: () => { const v = deps.getView(); if (v) addRowAfter(v) } },
        { label: t('office.fmtColumnBefore'), icon: 'ri-insert-column-left', disabled, run: () => { const v = deps.getView(); if (v) addColumnBefore(v) } },
        { label: t('office.fmtColumnAfter'), icon: 'ri-insert-column-right', disabled, run: () => { const v = deps.getView(); if (v) addColumnAfter(v) } },
        { label: t('office.fmtRowDelete'), icon: 'ri-delete-row', separatorBefore: true, disabled, run: () => { const v = deps.getView(); if (v) deleteRow(v) } },
        { label: t('office.fmtColumnDelete'), icon: 'ri-delete-column', disabled, run: () => { const v = deps.getView(); if (v) deleteColumn(v) } },
        {
          label: t(header ? 'office.rowHeaderUnset' : 'office.rowHeaderSet'),
          icon: 'ri-layout-row-line',
          separatorBefore: true,
          disabled,
          run: () => {
            const v = deps.getView()
            if (v) toggleHeaderRow(v)
          },
        },
        {
          label: t('office.tableEqualCols'),
          icon: 'ri-layout-column-line',
          // 只有"带自定义列宽"的表格才有可均分的东西（导入的 docx 常见）
          disabled: disabled || !view || !tableHasCustomCols(view),
          run: () => {
            const v = deps.getView()
            if (v) equalizeTableCols(v)
          },
        },
        {
          label: t('office.cellMerge'),
          icon: 'ri-merge-cells-horizontal',
          separatorBefore: true,
          disabled,
          run: () => {
            const v = deps.getView()
            if (v) mergeCells(v)
          },
        },
        {
          label: t('office.cellSplit2'),
          icon: 'ri-split-cells-horizontal',
          disabled,
          run: () => {
            const v = deps.getView()
            if (v) splitCell(v, 2)
          },
        },
        {
          label: t('office.cellSplit3'),
          icon: 'ri-split-cells-horizontal',
          disabled,
          run: () => {
            const v = deps.getView()
            if (v) splitCell(v, 3)
          },
        },
        { label: t('office.fmtTableDelete'), icon: 'ri-delete-bin-line', danger: true, separatorBefore: true, disabled, run: () => { const v = deps.getView(); if (v) deleteTable(v) } },
      ]
    },
  })

  /** 行距档位（1 = 单倍；与 WPS 常用档位一致） */
  const LINE_HEIGHTS = [1, 1.15, 1.5, 2, 2.5, 3]
  const lineMenu = createMenuButton({
    icon: 'ri-line-height',
    title: t('office.fmtLineHeight'),
    priority: 3,
    items: (): OfficeMenuItem[] => {
      const view = deps.getView()
      const cur = view ? (blockAttrValue(view, 'lineHeight') as number | null) : null
      return [
        ...LINE_HEIGHTS.map((v) => ({
          label: t('office.lineHeightValue', { v: String(v) }),
          checked: cur === v,
          run: () => {
            const vv = deps.getView()
            if (vv) setParaAttr(vv, 'lineHeight', v)
          },
        })),
        {
          label: t('office.lineHeightDefault'),
          separatorBefore: true,
          checked: cur === null,
          run: () => {
            const vv = deps.getView()
            if (vv) setParaAttr(vv, 'lineHeight', null)
          },
        },
      ]
    },
  })

  /** 段间距（段前 / 段后对称设置；0 = 默认） */
  const PARA_SPACES = [0, 6, 12, 18]
  const spaceMenu = createMenuButton({
    icon: 'ri-paragraph',
    title: t('office.fmtParaSpace'),
    priority: 3,
    items: (): OfficeMenuItem[] => {
      const view = deps.getView()
      const cur = view ? Number(blockAttrValue(view, 'spaceAfter') ?? 0) : 0
      return PARA_SPACES.map((n) => ({
        label: n === 0 ? t('office.paraSpaceNone') : t('office.paraSpaceValue', { n: String(n) }),
        checked: cur === n,
        run: () => {
          const vv = deps.getView()
          if (!vv) return
          setParaAttr(vv, 'spaceBefore', n || null)
          setParaAttr(vv, 'spaceAfter', n || null)
        },
      }))
    },
  })

  /** 图片尺寸：原始尺寸 / 适应页宽 / 自定义宽度（未选中图片时禁用） */
  const imageSizeMenu = createMenuButton({
    icon: 'ri-image-edit-line',
    title: t('office.imageSize'),
    priority: 3,
    items: (): OfficeMenuItem[] => {
      const view = deps.getView()
      const inImage = !!view && selectedImages(view).length > 0
      return [
        {
          label: t('office.imageSizeOriginal'),
          icon: 'ri-fullscreen-line',
          disabled: !inImage,
          run: () => {
            const v = deps.getView()
            if (v) setImageSize(v, null, null)
          },
        },
        {
          label: t('office.imageSizeFitWidth'),
          icon: 'ri-layout-column-line',
          disabled: !inImage,
          run: () => {
            const v = deps.getView()
            if (!v) return
            const host = v.dom.closest('.scloud-swd-editor') as HTMLElement | null
            const w = host?.clientWidth ?? 0
            if (w > 0) setImageSize(v, Math.round(w * 0.9), null)
          },
        },
        {
          label: t('office.imageSizeCustom'),
          icon: 'ri-ruler-line',
          separatorBefore: true,
          disabled: !inImage,
          run: () => {
            const v = deps.getView()
            if (!v) return
            void inputDialog({
              title: t('office.imageSize'),
              label: t('office.imageSizeWidth'),
              value: String(selectedImages(v)[0]?.attrs.width ?? ''),
              type: 'number',
            }).then((raw) => {
              const vv = deps.getView()
              if (raw === null || !vv) return
              setImageSize(vv, Math.max(16, Math.round(Number(raw) || 0)), null)
            })
          },
        },
      ]
    },
  })

  const imageItem = {
    run: () => {
      const view = deps.getView()
      if (view) pickAndInsertImage(view, deps.writeAsset)
    },
    icon: 'ri-image-add-line',
    label: () => t('office.fmtImage'),
  }
  /** 关键功能：撤销 / 重做 / 打印 / 打印预览（左栏固定，折叠工具栏后仍保留） */
  const keyItems: { run: () => void; icon: string; label: () => string }[] = [
    { run: () => deps.undo(), icon: 'ri-arrow-go-back-line', label: () => t('office.undo') },
    { run: () => deps.redo(), icon: 'ri-arrow-go-forward-line', label: () => t('office.redo') },
    { run: () => printElement(container), icon: 'ri-printer-line', label: () => t('office.print') },
    {
      // 打印预览：按当前页面设置渲染连续长文（不做硬分页，浏览器打印时才真正分页）
      run: () => {
        const page = deps.currentPage()
        const { width, height } = pagePixelSize(page)
        openPrintPreview({
          pageW: width,
          pageH: height,
          padding: pagePixelMargins(page).left,
          continuous: true,
          buildPages: () => [container.cloneNode(true) as HTMLElement],
          onPrint: () => printElement(container),
        })
      },
      icon: 'ri-eye-line',
      label: () => t('office.printPreview'),
    },
  ]

  // ---- 组装 ----
  const fmtGroup = document.createElement('div')
  fmtGroup.style.cssText = 'display:flex;align-items:center;gap:2px'

  const buildFmtBtn = (
    item: { run: () => void; icon: string; label: () => string },
    priority: ToolbarPriority = 0,
  ): HTMLElement => {
    const btn = createCompactIconBtn(item.icon, item.label(), 28, 16)
    markToolbarPriority(btn, priority)
    // 阻止按下时的默认焦点转移，保住编辑器焦点与选区
    btn.addEventListener('mousedown', (e) => e.preventDefault())
    btn.addEventListener('click', () => item.run())
    return btn
  }
  const mkSep = (): HTMLElement => {
    const sep = document.createElement('span')
    sep.className = 'scloud-editor-sep'
    return sep
  }

  /** 开关型按钮（粗 / 斜 / 下划线 / 删除线 / 标题）：高亮反映当前选区状态 */
  const stateBtns: { btn: HTMLElement; on: (view: EditorView) => boolean }[] = []
  for (const item of inlineItems) {
    const btn = buildFmtBtn({
      icon: item.icon,
      label: item.label,
      run: () => {
        const view = deps.getView()
        if (view) item.run(view)
      },
    })
    // buildFmtBtn 默认优先级 0（粗/斜/下划线/删除线 = 主要格式，永不收纳）
    fmtGroup.appendChild(btn)
    stateBtns.push({ btn, on: item.on })
  }

  // 链接：弹窗输入（schema 支持 link 标记，工具栏提供入口）；最次要（优先级 3）
  const linkBtn = createCompactIconBtn('ri-link', t('editor.fmtLink'), 28, 16)
  markToolbarPriority(linkBtn, 3)
  linkBtn.addEventListener('mousedown', (e) => e.preventDefault())
  linkBtn.addEventListener('click', () => {
    const view = deps.getView()
    void inputDialog({
      title: t('editor.fmtLink'),
      label: 'URL',
      placeholder: 'https://',
      value: view ? currentHref(view) : '',
    }).then((href) => {
      const v = deps.getView()
      if (href === null || !v) return
      const url = href.trim()
      // 清空 → 移除链接（toggleMark 不带 attrs 即按类型移除）
      const cmd = url
        ? toggleMark(swdSchema.marks.link, { href: url })
        : toggleMark(swdSchema.marks.link)
      cmd(v.state, v.dispatch)
      v.focus()
    })
  })

  // 颜色 / 字号 / 链接：紧随行内格式组
  fmtGroup.append(colorMenu.el, sizeMenu.el, linkBtn)
  fmtGroup.appendChild(mkSep())
  fmtGroup.appendChild(alignMenu.el)
  fmtGroup.appendChild(mkSep())
  fmtGroup.appendChild(levelMenu.el)
  fmtGroup.appendChild(mkSep())
  fmtGroup.append(listMenu.el, tableMenu.el, tableOpsMenu.el, cellMenu.el, buildFmtBtn(imageItem, 2))
  fmtGroup.appendChild(mkSep())
  // 段落版式：行距 / 段间距 / 缩进 / 分页符 / 图片尺寸
  fmtGroup.append(
    lineMenu.el,
    spaceMenu.el,
    buildFmtBtn({
      icon: 'ri-indent-increase',
      label: () => t('office.indentInc'),
      run: () => {
        const v = deps.getView()
        if (v) bumpIndent(v, 1)
      },
    }, 3),
    buildFmtBtn({
      icon: 'ri-indent-decrease',
      label: () => t('office.indentDec'),
      run: () => {
        const v = deps.getView()
        if (v) bumpIndent(v, -1)
      },
    }, 3),
    buildFmtBtn({
      icon: 'ri-page-separator',
      label: () => t('office.pageBreak'),
      run: () => {
        const v = deps.getView()
        if (v) insertPageBreak(v)
      },
    }, 3),
    imageSizeMenu.el,
  )

  /** 选区变化后刷新按钮高亮与菜单按钮的当前值指示（图标 / 色条） */
  const syncFmt = (): void => {
    const view = deps.getView()
    if (!view) return
    for (const { btn, on } of stateBtns) btn.classList.toggle('active', on(view))
    alignMenu.setIcon(ALIGN_ICON[currentAlign(view) ?? 'left'] ?? 'ri-align-left')
    const lv = currentLevel(view)
    levelMenu.setIcon(LEVEL_ICON[lv >= 0 && lv <= 6 ? lv : 0] ?? 'ri-text')
    // 字色按钮图标**不跟随光标处文字颜色**：只表示"上次选择的颜色"，
    // 否则图标显示的是选区状态，和"点主区应用上次选择"不是一回事
  }

  // 关键功能组（撤销 / 重做 / 打印导出）：独立容器，放左栏最前，折叠后保留
  const keyGroup = document.createElement('div')
  keyGroup.style.cssText = 'display:flex;align-items:center;gap:2px'
  for (const item of keyItems) keyGroup.appendChild(buildFmtBtn(item))

  // 页面设置：单机写文档根节点 attrs，协作写 Y.Map meta
  // （deps.currentPage / deps.applyPage 内部按运行模式分流）；只读会话不给写入口
  if (!readOnly) {
    const pageBtn = createCompactIconBtn('ri-article-line', t('office.pageSetup'), 28, 16)
    pageBtn.addEventListener('mousedown', (e) => e.preventDefault())
    pageBtn.addEventListener('click', () => {
      openPageSetupDialog(deps.currentPage(), deps.applyPage)
    })
    keyGroup.appendChild(pageBtn)
  }

  // 导出 docx / 另存为 docx / 保存到…：三合一菜单（与 sxl / spt 一致）。
  // 三项都是只读导出动作，单机与协作均可（资产分别从本地容器 / 协作 Y.Map 收集）
  const exportBtn = createExportMenuButton({
    path,
    title: t('office.exportMenu'),
    ext: 'docx',
    icon: 'ri-file-word-2-line',
    exportLabel: t('office.fmtExportDocx'),
    saveAsLabel: t('office.docSaveAsDocx'),
    readOnly,
    buildBlob: async () => {
      const view = deps.getView()
      if (!view) throw new Error('view unavailable')
      const { exportSwdToDocx, collectUsedAssets } = await import('@/lib/office/docx-export')
      const json = view.state.doc.toJSON() as PMJSON
      // 页面设置不在 doc attrs（协作模式存 meta）→ 导出前补上，否则退回 A4 纵向
      json.attrs = { ...(json.attrs ?? {}), page: deps.currentPage() }
      const used = collab
        ? (() => {
            const m = new Map<string, Blob>()
            forEachImageSrc(json, (src) => {
              if (!src.startsWith('assets/')) return
              const name = src.slice('assets/'.length)
              const b = deps.getAssetBlob(name)
              if (b && !m.has(name)) m.set(name, b)
            })
            return m
          })()
        : collectUsedAssets(json, deps.getAssets())
      return exportSwdToDocx(json, used)
    },
  })
  // 与 sxl / spt 一致：导出菜单放保存按钮左侧
  const keysHost = toolbarHost(toolbar, 'keys')
  const saveBtn = keysHost.querySelector<HTMLElement>('.scloud-editor-save')
  if (saveBtn) keysHost.insertBefore(exportBtn, saveBtn)
  else keyGroup.appendChild(exportBtn)
  // 关键功能（撤销 / 重做 / 打印 / 导出 / 页面设置）→ 左栏；格式组 → 中栏格式区
  toolbarHost(toolbar, 'keys').appendChild(keyGroup)
  // 只读会话不挂格式组（所有格式按钮都是写操作；撤销/打印/导出保留）
  if (!readOnly) toolbarHost(toolbar, 'fmt').appendChild(fmtGroup)

  /** 复制 / 剪切：走浏览器原生命令 —— ProseMirror 自己把富文本写进剪贴板 */
  const execClipboard = (cmd: 'copy' | 'cut'): void => {
    const view = deps.getView()
    if (!view) return
    view.focus()
    try {
      document.execCommand(cmd)
    } catch {
      /* 浏览器拒绝执行：忽略（键盘快捷键仍然可用） */
    }
  }

  /**
   * 粘贴：优先富文本（read() 取 text/html → view.pasteHTML），退化纯文本。
   * 浏览器不允许脚本直接触发粘贴，剪贴板读取被拒时提示改用 Ctrl+V。
   */
  const pasteIntoDoc = (): void => {
    void (async () => {
      const view = deps.getView()
      if (!view) return
      try {
        const items = navigator.clipboard?.read ? await navigator.clipboard.read() : []
        for (const item of items) {
          if (!item.types.includes('text/html')) continue
          const html = await (await item.getType('text/html')).text()
          view.focus()
          view.pasteHTML(html)
          return
        }
        const text = (await navigator.clipboard?.readText?.()) ?? ''
        if (!text) return
        view.focus()
        view.pasteText(text)
      } catch {
        toast({ message: t('office.pasteDenied'), type: 'error' })
      }
    })()
  }

  /**
   * 右键菜单（定位菜单）：先右键选中光标所在位置，再按"在不在表格里"给对应动作。
   *
   * 结构（WPS 顺序）：剪贴板与全选最前；表格内给行列增删 / 合并拆分 / 单元格样式；
   * 表格外给字体、段落（对齐 / 缩进 / 行距 / 段间距）、列表、链接、段落样式、插入。
   */
  editHost.addEventListener('contextmenu', (e) => {
    const view = deps.getView()
    if (!view || readOnly) return // 只读会话不提供编辑型右键菜单
    const coords = view.posAtCoords({ left: e.clientX, top: e.clientY })
    if (!coords) return
    e.preventDefault()
    const { from, to } = view.state.selection
    // 右键点在选区之外 → 先把光标移过去，否则动作会作用在旧选区上
    if (coords.pos < from || coords.pos > to) {
      view.dispatch(
        view.state.tr.setSelection(TextSelection.near(view.state.doc.resolve(coords.pos))),
      )
    }
    const ctx = tableContext(view)
    const hasSelection = !view.state.selection.empty
    const menu = new ContextMenu()

    // ---- 剪贴板 / 全选：表格内外都常用；图标横向平铺（参考 sxl 右键的紧凑布局）----
    menu.commandRow([
      { icon: 'ri-scissors-cut-line', label: t('office.cut'), disabled: !hasSelection, onClick: () => execClipboard('cut') },
      { icon: 'ri-file-copy-line', label: t('office.copy'), disabled: !hasSelection, onClick: () => execClipboard('copy') },
      { icon: 'ri-clipboard-line', label: t('office.paste'), onClick: pasteIntoDoc },
      { icon: 'ri-checkbox-multiple-line', label: t('office.selectAll'), onClick: () => selectAll(view.state, view.dispatch) },
    ])

    if (ctx) {
      const locked = selectionHasSpan(view)
      menu.separator()
      // 行列增删：图标横向平铺一行（删除项标红）
      menu.commandRow([
        { icon: 'ri-insert-row-top', label: t('office.fmtRowBefore'), disabled: locked, onClick: () => addRowBefore(view) },
        { icon: 'ri-insert-row-bottom', label: t('office.fmtRowAfter'), disabled: locked, onClick: () => addRowAfter(view) },
        { icon: 'ri-insert-column-left', label: t('office.fmtColumnBefore'), disabled: locked, onClick: () => addColumnBefore(view) },
        { icon: 'ri-insert-column-right', label: t('office.fmtColumnAfter'), disabled: locked, onClick: () => addColumnAfter(view) },
        { icon: 'ri-delete-row', label: t('office.fmtRowDelete'), disabled: locked, danger: true, onClick: () => deleteRow(view) },
        { icon: 'ri-delete-column', label: t('office.fmtColumnDelete'), disabled: locked, danger: true, onClick: () => deleteColumn(view) },
      ])
      menu.separator()
      // 合并 / 拆分 / 平均列宽（与工具栏「表格行列」菜单同款动作）：带文字平铺，拆分 2/3 靠文字区分
      menu.commandRow([
        { icon: 'ri-merge-cells-horizontal', label: t('office.cellMerge'), disabled: locked, onClick: () => mergeCells(view) },
        { icon: 'ri-split-cells-horizontal', label: t('office.cellSplit2'), disabled: locked, onClick: () => splitCell(view, 2) },
        { icon: 'ri-split-cells-horizontal', label: t('office.cellSplit3'), disabled: locked, onClick: () => splitCell(view, 3) },
        { icon: 'ri-layout-column-line', label: t('office.tableEqualCols'), disabled: locked || !tableHasCustomCols(view), onClick: () => equalizeTableCols(view) },
      ], { labeled: true })
      menu.separator()
      menu.item({
        label: t(rowIsHeader(view) ? 'office.rowHeaderUnset' : 'office.rowHeaderSet'),
        icon: 'ri-layout-row-line',
        onClick: () => toggleHeaderRow(view),
      })
      menu.separator()
      // 单元格底色：一键换色行（点一下即应用，悬停预览）
      {
        const cells = selectedCells(view)
        const setBg = (color: string | null, history: boolean): void =>
          setCellAttrs(
            view,
            cells.map((c) => ({ pos: c.pos, attrs: { ...c.attrs, bg: color } })),
            history,
          )
        menu.custom(
          quickColorRow({
            onPick: (color) => {
              setBg(color, true)
              view.focus()
              menu.close('click-item')
            },
            onHover: (color) => setBg(color, false),
            onLeave: () => setCellAttrs(view, cells, false),
          }),
        )
      }
      menu.separator()
      // 单元格样式：垂直对齐 / 清除
      menu.submenu({
        label: t('office.cellMenu'),
        icon: 'ri-table-3',
        items: (m) => {
          const snapshot = selectedCells(view)
          const cur = currentCellStyle(view)
          const setValign = (v: 'top' | 'middle' | 'bottom'): void =>
            setCellAttrs(
              view,
              snapshot.map((cell) => ({ pos: cell.pos, attrs: { ...cell.attrs, valign: v } })),
              true,
            )
          m.item({ label: t('office.valignTop'), icon: 'ri-align-top', checked: cur.valign === 'top', onClick: () => setValign('top') })
          m.item({ label: t('office.valignMiddle'), icon: 'ri-align-vertically', checked: cur.valign === 'middle', onClick: () => setValign('middle') })
          m.item({ label: t('office.valignBottom'), icon: 'ri-align-bottom', checked: cur.valign === 'bottom', onClick: () => setValign('bottom') })
          m.separator()
          m.item({
            label: t('office.cellStyleClear'),
            icon: 'ri-eraser-line',
            onClick: () =>
              setCellAttrs(
                view,
                snapshot.map((cell) => ({ pos: cell.pos, attrs: { ...cell.attrs, bg: null, valign: null } })),
                true,
              ),
          })
          return m
        },
      })
      menu.separator()
      menu.item({ label: t('office.fmtTableDelete'), icon: 'ri-delete-bin-line', danger: true, onClick: () => deleteTable(view) })
    } else {
      menu.separator()
      // 粗 / 斜 / 下划线 / 删除线：最高频行内格式，图标横向平铺
      menu.commandRow(inlineItems.map((item) => ({
        icon: item.icon,
        label: item.label(),
        onClick: () => item.run(view),
      })))
      menu.separator()
      // 对齐：高频，图标横向平铺（含两端 / 分散）
      {
        const snapshot = blockTargets(view)
        menu.commandRow(
          ([
            ['left', 'office.alignLeft'],
            ['center', 'office.alignCenter'],
            ['right', 'office.alignRight'],
            ['justify', 'office.alignJustify'],
            ['distributed', 'office.alignDistributed'],
          ] as [string, string][]).map(([value, key]) => ({
            icon: ALIGN_ICON[value]!,
            label: t(key),
            onClick: () =>
              setBlockAttrs(
                view,
                snapshot.map((b) => ({ pos: b.pos, attrs: { ...b.attrs, align: value } })),
                true,
              ),
          })),
        )
      }
      menu.separator()
      // 一键换色：文字颜色（点一下即应用，悬停预览；更细的颜色开工具栏色板）
      {
        const colorOrig = markAttrs(view, swdSchema.marks.color)
        menu.custom(
          quickColorRow({
            onPick: (color) => {
              setMark(view, swdSchema.marks.color, color ? { color } : null, true)
              view.focus()
              menu.close('click-item')
            },
            onHover: (color) => setMark(view, swdSchema.marks.color, color ? { color } : null, false),
            onLeave: () => setMark(view, swdSchema.marks.color, colorOrig, false),
          }),
        )
      }
      menu.separator()
      // 段落：缩进 / 行距 / 段间距（长尾，收进子菜单）
      menu.submenu({
        label: t('office.fmtParagraph'),
        icon: 'ri-paragraph',
        items: (m) => {
          m.item({ label: t('office.indentInc'), icon: 'ri-indent-increase', onClick: () => bumpIndent(view, 1) })
          m.item({ label: t('office.indentDec'), icon: 'ri-indent-decrease', onClick: () => bumpIndent(view, -1) })
          m.separator()
          const curLh = blockAttrValue(view, 'lineHeight') as number | null
          for (const v of LINE_HEIGHTS) {
            m.item({
              label: t('office.lineHeightValue', { v: String(v) }),
              checked: curLh === v,
              onClick: () => setParaAttr(view, 'lineHeight', v),
            })
          }
          m.item({
            label: t('office.lineHeightDefault'),
            icon: 'ri-refresh-line',
            checked: curLh === null,
            onClick: () => setParaAttr(view, 'lineHeight', null),
          })
          m.separator()
          const curSpace = Number(blockAttrValue(view, 'spaceAfter') ?? 0)
          for (const n of PARA_SPACES) {
            m.item({
              label: n === 0 ? t('office.paraSpaceNone') : t('office.paraSpaceValue', { n: String(n) }),
              checked: curSpace === n,
              onClick: () => {
                setParaAttr(view, 'spaceBefore', n || null)
                setParaAttr(view, 'spaceAfter', n || null)
              },
            })
          }
          return m
        },
      })
      // 列表：项目符号 / 编号 / 退出列表
      menu.submenu({
        label: t('editor.fmtList'),
        icon: 'ri-list-unordered',
        items: (m) => {
          const bullet = inList(view, 'bulletList')
          const ordered = inList(view, 'orderedList')
          m.item({
            label: t('editor.fmtList'),
            icon: 'ri-list-unordered',
            checked: bullet,
            onClick: () => wrapIn(swdSchema.nodes.bulletList)(view.state, view.dispatch),
          })
          m.item({
            label: t('editor.fmtOrderedList'),
            icon: 'ri-list-ordered',
            checked: ordered,
            onClick: () => wrapIn(swdSchema.nodes.orderedList)(view.state, view.dispatch),
          })
          m.separator()
          m.item({
            label: t('office.fmtListNone'),
            icon: 'ri-list-check-3',
            disabled: !bullet && !ordered,
            onClick: () => exitList(view),
          })
          return m
        },
      })
      // 链接：有链接时给「编辑 / 移除」，没有则「插入链接」
      const href = currentHref(view)
      const askHref = (): void => {
        void inputDialog({ title: t('editor.fmtLink'), label: 'URL', placeholder: 'https://', value: href }).then((url) => {
          const v = deps.getView()
          if (v == null || url == null) return
          if (!url) setMark(v, swdSchema.marks.link, null, true)
          else setMark(v, swdSchema.marks.link, { href: url }, true)
          v.focus()
        })
      }
      menu.item({ label: href ? t('editor.fmtLinkEdit') : t('editor.fmtLink'), icon: 'ri-link', onClick: askHref })
      if (href) {
        menu.item({
          label: t('editor.fmtLinkRemove'),
          icon: 'ri-link-unlink',
          onClick: () => setMark(view, swdSchema.marks.link, null, true),
        })
      }
      menu.separator()
      menu.submenu({
        label: t('office.fmtBlockType'),
        icon: LEVEL_ICON[currentLevel(view)] ?? 'ri-text',
        items: (m) => {
          const cur = currentLevel(view)
          for (let lv = 0; lv <= 6; lv++) {
            m.item({
              label: t(LEVEL_LABEL[lv]!),
              icon: LEVEL_ICON[lv]!,
              checked: cur === lv,
              onClick: () => applyLevel(view, lv),
            })
          }
          return m
        },
      })
      // 插入：图片 / 分页符 / 表格，图标横向平铺
      menu.commandRow([
        { icon: 'ri-image-add-line', label: t('office.fmtImage'), onClick: () => pickAndInsertImage(view, deps.writeAsset) },
        { icon: 'ri-page-separator', label: t('office.pageBreak'), onClick: () => insertPageBreak(view) },
        { icon: 'ri-table-line', label: t('office.fmtTable'), onClick: () => insertTableAt(view, 3, 3) },
      ])
      menu.separator()
      // 撤销 / 重做，图标横向平铺
      menu.commandRow([
        { icon: 'ri-arrow-go-back-line', label: t('office.undo'), onClick: () => deps.undo() },
        { icon: 'ri-arrow-go-forward-line', label: t('office.redo'), onClick: () => deps.redo() },
      ])
    }
    // 锚点用编辑器根节点：右键会先移动光标，被点的行内元素可能已被重绘替换
    menu.show(e, { anchor: editHost })
  })

  return { fmtGroup, keyGroup, syncFmt }
}
