import { createCompactIconBtn } from '@/components/md'
import { ownsKeyboardFocus } from '@/components/window-manager'
import { safeCssColor, safeCssPx } from '@/lib/css-safe'
import { printElement } from '../print'
import { openSheetPrintPreview } from './sheet-print-preview'
import { markToolbarPriority, toolbarHost, type ToolbarPriority } from '@/components/editor-toolbar'
import {
  borderPreviewSvg,
  createMenuButton,
  openAlignGrid,
  openColorMenu,
  openBorderMenu,
  openFontSizeGrid,
  type AlignPatch,
  type BorderApplyKind,
  type OfficeMenuItem,
} from '../office-menu'
import { createExportMenuButton } from '../save-menu'
import { CELL_INDENT_UNIT } from './sheet-canvas'
import { t } from '@/stores/i18n-store'
import { FONT_SIZES, NUM_FMTS, NUM_FMT_ICON, NUM_FMT_LABEL, NUM_FMT_SAMPLE } from './sheet-format'
import {
  cellKey,
  displayValue,
  type SxlBorderStyle,
  type SxlCell,
  type SxlCellStyle,
} from '@/lib/office/sheet-model'
import type { SheetEditorCtx } from './sheet-editor-ctx'

/**
 * 工具栏：格式（对齐 / 底色 / 字色 / 数字格式 / 格式刷 / 加粗斜体下划线）+
 * 结构（插入 / 删除 / 移动 / 行列尺寸 / 隐藏 / 合并 / 排序 / 冻结 / 筛选 / 清除）+
 * 键组（撤销 / 重做 / 打印 / 导出 xlsx）。
 *
 * 全部动作走共享上下文 SheetEditorCtx，菜单项悬停时预览样式、禁用项说明原因，
 * 与右键菜单共用同一套核心能力。选区变化后通过 ctx.syncFmtHandler 刷新按钮高亮。
 * 数字格式菜单原置于公式栏块，按 Excel 划分归入此处数字组。
 */
export function installToolbar(ctx: SheetEditorCtx, toolbar: HTMLElement, path: string): { destroy(): void } {
  // 数字格式菜单（原置于公式栏块，按 Excel 划分归入工具栏数字组）
  let numFmtRevert: () => void = () => {}
  /** 数字格式 → 按钮文案（WPS 文本主区：常规 / 数值 / 百分比 …） */
  const numFmtLabel = (f: unknown): string => {
    const key = NUM_FMT_LABEL[String(f ?? 'general')]
    return key ? t(key) : t(NUM_FMT_LABEL.general!)
  }
  const numFmtMenu = createMenuButton({
    icon: 'ri-hashtag',
    title: t('office.sheetNumFmt'),
    priority: 2,
    // 主区文案 = 上次选择的格式（点主区会应用的那个）；首次取当前单元格格式
    label: numFmtLabel(ctx.anchorStyle()?.numFmt ?? 'general'),
    onRemember: (v) => numFmtMenu.setLabel(numFmtLabel(v)),
    // 主区直接应用上次数字格式（WPS 直觉）：首次默认"常规"
    initialValue: ctx.anchorStyle()?.numFmt ?? 'general',
    onApply: (v) => {
      ctx.applyStyle({ numFmt: v == null || v === 'general' ? undefined : (v as SxlCellStyle['numFmt']) })
    },
    items: () => {
      const orig = { ...(ctx.anchorStyle() ?? {}) }
      numFmtRevert = () => ctx.revertStyle(orig, ['numFmt'])
      const cur = orig.numFmt ?? 'general'
      return NUM_FMTS.map((f) => ({
        icon: NUM_FMT_ICON[f],
        label: t(NUM_FMT_LABEL[f]!),
        // 右侧特殊字符预览：直接显示各格式应用后的样子（1235 / 1,234.57 / ¥1,234.57 …）
        hint: NUM_FMT_SAMPLE[f],
        checked: cur === f,
        preview: () => ctx.applyStyle({ numFmt: f === 'general' ? undefined : f }, true),
        run: () => {
          ctx.applyStyle({ numFmt: f === 'general' ? undefined : f })
          numFmtMenu.remember(f)
        },
      }))
    },
    revertPreview: () => numFmtRevert(),
  })

  /** 字号：网格菜单（4 列平铺，WPS 式），当前值打勾（悬停预览同其它样式菜单） */
  let sizeRevert: () => void = () => {}
  const sizeMenu = createMenuButton({
    icon: 'ri-font-size-2',
    title: t('office.sheetFontSize'),
    priority: 3,
    // 主区直接应用上次字号：首次取当前字号（无则走默认档）
    initialValue: ctx.anchorStyle()?.fontSize ?? FONT_SIZES[2],
    onApply: (v) => {
      const n = v == null ? undefined : Number(v)
      ctx.applyStyle({ fontSize: n && n > 0 ? n : undefined })
    },
    open: (anchor) => {
      // 与行式菜单同契约：开菜单时拍快照，供悬停预览还原
      const orig = { ...(ctx.anchorStyle() ?? {}) }
      sizeRevert = () => ctx.revertStyle(orig, ['fontSize'])
      openFontSizeGrid(anchor, {
        sizes: FONT_SIZES,
        current: orig.fontSize ?? null,
        defaultLabel: t('office.sheetFontSizeDefault'),
        onPreview: (n) => ctx.applyStyle({ fontSize: n ?? undefined }, true),
        onPick: (n) => {
          ctx.applyStyle({ fontSize: n ?? undefined })
          sizeMenu.remember(n)
        },
        revertPreview: () => sizeRevert(),
      })
    },
  })

  /** 边框：面板（位置操作 + 线型 + 颜色）。线型/颜色为「当前样式」，位置操作时一并应用。 */
  let borderStyle: SxlBorderStyle = 'thin'
  let borderColor: string | null = null
  /** 上次套用的边框位置：面板里选线型 / 颜色时按它立即套用（省掉"再点一次"） */
  let borderKind: BorderApplyKind = 'all'
  const borderMenu = createMenuButton({
    icon: 'ri-layout-grid-line',
    title: t('office.sheetBorder'),
    priority: 2,
    // 主区应用上次边框设置；首次默认"所有边框 + 细线"（WPS 主区点击 = 套用上次设置）
    initialValue: borderKind,
    onApply: (v) => {
      borderKind = (v as BorderApplyKind) ?? 'all'
      ctx.applyBorder(borderKind, borderStyle, borderColor ?? undefined)
      syncBorderIcon(borderKind)
    },
    open: (anchor) => {
      openBorderMenu(anchor, {
        kind: borderKind,
        style: borderStyle,
        color: borderColor,
        onPickStyle: (st) => {
          borderStyle = st
        },
        onPickColor: (c) => {
          borderColor = c
        },
        onApply: (kind) => {
          borderKind = kind
          ctx.applyBorder(kind, borderStyle, borderColor ?? undefined)
          borderMenu.remember(kind)
          syncBorderIcon(kind)
        },
        // 悬停预览：先拍选区边框快照，再以当前线型/颜色试套（不进撤销栈）
        onPreview: (kind, style, color) => {
          ctx.beginBorderPreview()
          ctx.applyBorder(kind, style, color ?? undefined, true)
        },
        revertPreview: () => ctx.revertBorderPreview(),
      })
    },
  })
  /** 按钮主区图标 = 当前边框设置的迷你网格预览（WPS 式：一眼看出上次用的框线） */
  const syncBorderIcon = (kind: BorderApplyKind): void => {
    borderMenu.setIconNode(borderPreviewSvg(kind))
  }
  syncBorderIcon(borderKind)

  /** 对齐方式 → 图标（横向；按钮主区图标随当前对齐变，WPS 同此行为） */
  const ALIGN_ICON: Record<string, string> = {
    left: 'ri-align-left',
    center: 'ri-align-center',
    right: 'ri-align-right',
    justify: 'ri-align-justify',
  }

  // ---- 多值功能：下拉菜单（可选值可见 + 悬停预览） ----
  /** 对齐：一个工具按钮 + 网格菜单（横向 左/中/右/两端 × 纵向 上/中/下） */
  let alignRevert: () => void = () => {}
  /** 上次对齐设置（横向 / 纵向 / 缩进成组记忆；主区点一下 = 重新套用这一组） */
  let lastAlign: AlignPatch = {
    align: ctx.anchorStyle()?.align ?? 'left',
    valign: ctx.anchorStyle()?.valign ?? 'bottom',
    indent: ctx.anchorStyle()?.indent ?? 0,
  }
  const alignMenu = createMenuButton({
    icon: ALIGN_ICON[lastAlign.align ?? 'left'] ?? 'ri-align-left',
    title: t('office.sheetAlign'),
    priority: 1,
    // 主区直接套用上次对齐设置；图标随当前对齐变（WPS 对齐按钮反映当前值）
    initialValue: lastAlign,
    onApply: (v) => ctx.applyStyle((v as AlignPatch | undefined) ?? lastAlign),
    onRemember: (v) => {
      lastAlign = (v as AlignPatch) ?? lastAlign
      alignMenu.setIcon(ALIGN_ICON[lastAlign.align ?? 'left'] ?? 'ri-align-left')
    },
    open: (anchor) => {
      const orig = { ...(ctx.anchorStyle() ?? {}) }
      alignRevert = () => ctx.revertStyle(orig, ['align', 'valign', 'indent'])
      openAlignGrid(anchor, {
        align: orig.align ?? 'left',
        valign: orig.valign ?? 'bottom',
        indent: orig.indent ?? 0,
        onPick: (patch) => {
          ctx.applyStyle(patch)
          // 成组记：只改了其中一项，其余沿用上次值
          alignMenu.remember({ ...lastAlign, ...patch })
        },
        onPreview: (patch) => ctx.applyStyle(patch, true),
        revertPreview: () => alignRevert(),
      })
    },
    revertPreview: () => alignRevert(),
  })

  /** 背景色：色板 + 无填充，按钮色条反映当前值 */
  let bgRevert: () => void = () => {}
  const bgMenu = createMenuButton({
    icon: 'ri-palette-line',
    title: t('office.sheetBg'),
    priority: 1,
    // 主区直接套用上次底色；图标色反映上次选择的颜色（不跟随选区）
    initialValue: ctx.anchorStyle()?.bg ?? null,
    onApply: (v) => ctx.applyStyle({ bg: v == null ? undefined : (v as string) }),
    onRemember: (v) => bgMenu.setAccent((v as string) ?? null),
    open: (anchor) => {
      const orig = { ...(ctx.anchorStyle() ?? {}) }
      bgRevert = () => ctx.revertStyle(orig, ['bg'])
      openColorMenu(anchor, {
        current: orig.bg ?? null,
        noneLabel: t('office.menuColorNone'),
        onPreview: (color) => ctx.applyStyle({ bg: color ?? undefined }, true),
        onPick: (color) => {
          ctx.applyStyle({ bg: color ?? undefined })
          bgMenu.remember(color)
        },
        revertPreview: () => bgRevert(),
      })
    },
  })

  /** 字体颜色：同色板（模型 SxlCellStyle.color 一直有字段但缺 UI） */
  let fgRevert: () => void = () => {}
  const fgMenu = createMenuButton({
    icon: 'ri-font-color',
    title: t('office.sheetColor'),
    priority: 1,
    // 主区直接套用上次字色；图标色反映上次选择的颜色（不跟随选区）
    initialValue: ctx.anchorStyle()?.color ?? null,
    onApply: (v) => ctx.applyStyle({ color: v == null ? undefined : (v as string) }),
    onRemember: (v) => fgMenu.setAccent((v as string) ?? null),
    open: (anchor) => {
      const orig = { ...(ctx.anchorStyle() ?? {}) }
      fgRevert = () => ctx.revertStyle(orig, ['color'])
      openColorMenu(anchor, {
        current: orig.color ?? null,
        onPreview: (color) => ctx.applyStyle({ color: color ?? undefined }, true),
        onPick: (color) => {
          ctx.applyStyle({ color: color ?? undefined })
          fgMenu.remember(color)
        },
        revertPreview: () => fgRevert(),
      })
    },
  })

  // ---- 工具栏 ----
  /** priority 只对格式区有意义（窗口变窄时先收优先级大的），见 editor-toolbar.ts */
  const mkBtn = (
    icon: string,
    label: string,
    run: () => void,
    priority: ToolbarPriority = 0,
  ): HTMLElement => {
    const btn = createCompactIconBtn(icon, label, 28, 16)
    markToolbarPriority(btn, priority)
    btn.addEventListener('mousedown', (e) => e.preventDefault())
    btn.addEventListener('click', () => {
      ctx.grid.canvas.focus()
      run()
    })
    return btn
  }
  const mkSep = (): HTMLElement => {
    const s = document.createElement('span')
    s.className = 'scloud-editor-sep'
    return s
  }

  const keyGroup = document.createElement('div')
  keyGroup.style.cssText = 'display:flex;align-items:center;gap:2px'
  for (const [icon, label, run] of [
    ['ri-arrow-go-back-line', 'office.undo', () => ctx.undo()],
    ['ri-arrow-go-forward-line', 'office.redo', () => ctx.redo()],
  ] as const) {
    // 左栏关键区不参与收纳，统一按优先级 0 标记
    keyGroup.appendChild(mkBtn(icon, t(label), run))
  }
  /**
   * 打印 / 导出 PDF：把**整张工作表**（使用区域）渲染成 DOM 表格再打印。
   * 直接打印画布只能得到当前视口的位图（行数少、还带滚动偏移），
   * 走 DOM 表格才能跨页、随打印设置缩放。
   */
  const buildPrintTable = (): HTMLElement => {
    const sheet = ctx.sheet()
    const used = new Map<string, SxlCell>()
    let maxR = 0
    let maxC = 0
    for (const [key, cell] of Object.entries(sheet.cells)) {
      used.set(key, cell)
      const [rs, cs] = key.split(':')
      const r = Number(rs)
      const c = Number(cs)
      if (r > maxR) maxR = r
      if (c > maxC) maxC = c
    }
    const tbody = document.createElement('tbody')
    for (let r = 0; r <= maxR; r++) {
      // 尺寸 0 即隐藏行 / 列（筛选结果与手工隐藏共用这套语义）
      if (sheet.rowHeights?.[String(r)] === 0) continue
      const tr = document.createElement('tr')
      for (let c = 0; c <= maxC; c++) {
        if (sheet.colWidths?.[String(c)] === 0) continue
        const key = cellKey(r, c)
        if (ctx.coveredBy.has(key)) continue // 被合并吸收的格
        const span = ctx.mergeOf.get(key)
        const cell = used.get(key)
        const td = document.createElement('td')
        if (span) {
          // 合并区内含隐藏行/列时要按"可见行/列数"收缩 rowSpan/colSpan，
          // 否则 DOM 实际行列数比 span 少，表格错位或多出空行空列
          let visR = 0
          for (let rr = r; rr < r + span.rs; rr++) {
            if (sheet.rowHeights?.[String(rr)] !== 0) visR++
          }
          if (visR > 1) td.rowSpan = visR
          let visC = 0
          for (let cc = c; cc < c + span.cs; cc++) {
            if (sheet.colWidths?.[String(cc)] !== 0) visC++
          }
          if (visC > 1) td.colSpan = visC
        }
        // 公式格取求值结果（编辑中输入的公式 v 已被清掉，只用 cell.v 会整格空白）
        const val = cell?.f ? ctx.evaluator.value(r, c) : (cell?.v ?? null)
        td.textContent = displayValue(val, cell?.s)
        const s = cell?.s
        // 分散对齐在 CSS 里没有对应值（text-align 只有 justify）→ 印刷时退化成两端对齐，
        // 至少保证"撑满整格"的观感一致
        if (s?.align) td.style.textAlign = s.align === 'distributed' ? 'justify' : s.align
        if (s?.indent) td.style.paddingLeft = `${s.indent * CELL_INDENT_UNIT}px`
        if (s?.bold) td.style.fontWeight = '700'
        if (s?.italic) td.style.fontStyle = 'italic'
        // 单元格样式来自工作簿数据（xlsx 导入 / 协作远端）：过白名单后再写 style，
        // 拒绝 `red;background-image:url(//evil)` 这类注入（见 lib/css-safe.ts）
        const cellBg = safeCssColor(s?.bg)
        if (cellBg) td.style.background = cellBg
        const cellColor = safeCssColor(s?.color)
        if (cellColor) td.style.color = cellColor
        const cellFontSize = safeCssPx(s?.fontSize, 1, 1000)
        if (cellFontSize) td.style.fontSize = cellFontSize
        tr.appendChild(td)
      }
      tbody.appendChild(tr)
    }
    const table = document.createElement('table')
    table.className = 'scloud-sxl-print-table'
    table.appendChild(tbody)
    const host = document.createElement('div')
    host.className = 'scloud-sxl-print'
    const title = document.createElement('h2')
    title.textContent = sheet.name
    host.append(title, table)
    return host
  }
  // 关键功能区（keys）常驻，不参与收纳，无需标优先级。
  // 打印 / 打印预览是高频动作，独立成按钮；导出 xlsx / 另存为 / 保存到 收进三横菜单，
  // 菜单按钮插在保存按钮之前。
  const keysHost = toolbarHost(toolbar, 'keys')
  const saveBtn = keysHost.querySelector<HTMLElement>('.scloud-editor-save')

  const printBtn = createCompactIconBtn('ri-printer-line', t('office.print'), 28, 16)
  printBtn.addEventListener('mousedown', (e) => e.preventDefault())
  printBtn.addEventListener('click', () => {
    ctx.commitEdit()
    printElement(buildPrintTable())
  })
  const previewBtn = createCompactIconBtn('ri-eye-line', t('office.printPreview'), 28, 16)
  previewBtn.addEventListener('mousedown', (e) => e.preventDefault())
  previewBtn.addEventListener('click', () => {
    ctx.commitEdit()
    openSheetPrintPreview(buildPrintTable)
  })
  keyGroup.append(printBtn, previewBtn)

  const exportBtn = createExportMenuButton({
    path,
    title: t('office.exportMenu'),
    ext: 'xlsx',
    icon: 'ri-file-excel-2-line',
    exportLabel: t('office.sheetExportXlsx'),
    saveAsLabel: t('office.sheetSaveAsXlsx'),
    buildBlob: async () => {
      ctx.commitEdit()
      const { exportSxlToXlsx } = await import('@/lib/office/xlsx-export')
      return exportSxlToXlsx(ctx.doc)
    },
  })
  if (saveBtn) keysHost.insertBefore(exportBtn, saveBtn)
  else keysHost.appendChild(exportBtn)

  toolbarHost(toolbar, 'keys').appendChild(keyGroup)

  const fmtGroup = document.createElement('div')
  fmtGroup.style.cssText = 'display:flex;align-items:center;gap:2px'
  /** 开关型样式：bold / italic / underline（高亮反映当前选区） */
  const stateBtns: { btn: HTMLElement; on: () => boolean }[] = []
  for (const [icon, label, run, on] of [
    ['ri-bold', 'editor.fmtBold', () => ctx.toggleStyle('bold'), () => !!ctx.anchorStyle()?.bold],
    ['ri-italic', 'editor.fmtItalic', () => ctx.toggleStyle('italic'), () => !!ctx.anchorStyle()?.italic],
    [
      'ri-underline',
      'office.fmtUnderline',
      () => ctx.toggleStyle('underline'),
      () => !!ctx.anchorStyle()?.underline,
    ],
  ] as [string, string, () => void, () => boolean][]) {
    // 主要格式（优先级 0）：窗口再窄也保留
    const btn = mkBtn(icon, t(label), run)
    fmtGroup.appendChild(btn)
    stateBtns.push({ btn, on })
  }
  // 对齐 / 底色 / 字色 / 数字格式 / 字号 / 边框：菜单（可选值 + 悬停预览）
  fmtGroup.append(alignMenu.el, bgMenu.el, fgMenu.el, numFmtMenu.el, sizeMenu.el, borderMenu.el)
  // 自动换行：开关型（当前选区状态打亮）；最次要（优先级 3）
  const wrapBtn = mkBtn(
    'ri-text-wrap',
    t('office.sheetWrap'),
    () => ctx.applyStyle({ wrap: !ctx.anchorStyle()?.wrap }),
    3,
  )
  fmtGroup.appendChild(wrapBtn)
  stateBtns.push({ btn: wrapBtn, on: () => !!ctx.anchorStyle()?.wrap })
  // 与 mkBtn 一致：菜单打开后把焦点还给画布，键盘操作仍落在表格上
  for (const m of [alignMenu, bgMenu, fgMenu, borderMenu, sizeMenu]) {
    m.el.addEventListener('click', () => ctx.grid.canvas.focus())
  }
  // 清除样式已收进「清除」菜单（工具栏与右键菜单同一套动作），这里只留格式刷（优先级 3）
  fmtGroup.appendChild(mkBtn('ri-brush-line', t('office.sheetFormatPainter'), () => ctx.startBrush(), 3))

  /** 选区变化后刷新按钮高亮与菜单按钮的当前值指示 */
  const syncFmt = (): void => {
    for (const { btn, on } of stateBtns) btn.classList.toggle('active', on())
    const s = ctx.anchorStyle()
    alignMenu.setIcon(ALIGN_ICON[s?.align ?? 'left'] ?? 'ri-align-left')
    // 颜色类按钮的图标**不跟随选区**：它表示"上次选择的颜色"（主区点击会应用的那个），
    // 跟随选区会出现"图标是蓝色、点下去却应用上次选的红色"这种自相矛盾的指示
  }
  ctx.syncFmtHandler = syncFmt

  // 结构 / 数据操作（优先级 2：标在组容器上，窗口变窄时整组一起收）
  const opsGroup = document.createElement('div')
  markToolbarPriority(opsGroup, 2)
  opsGroup.style.cssText = 'display:flex;align-items:center;gap:2px;flex-wrap:wrap'
  // ---- 多选项动作：一律收成菜单（可选值可见，条件不满足时整项禁用而非静默无反应） ----
  /** 插入：行上 / 行下 / 列左 / 列右 */
  const insertMenu = createMenuButton({
    icon: 'ri-insert-row-top',
    title: t('office.sheetInsert'),
    items: () => [
      { label: t('office.sheetInsertRowAbove'), icon: 'ri-insert-row-top', run: () => ctx.insertRow(false) },
      { label: t('office.sheetInsertRowBelow'), icon: 'ri-insert-row-bottom', run: () => ctx.insertRow(true) },
      { label: t('office.sheetInsertColLeft'), icon: 'ri-insert-column-left', separatorBefore: true, run: () => ctx.insertCol(false) },
      { label: t('office.sheetInsertColRight'), icon: 'ri-insert-column-right', run: () => ctx.insertCol(true) },
    ],
  })
  /** 删除：行 / 列 */
  const deleteMenu = createMenuButton({
    icon: 'ri-delete-row',
    title: t('office.sheetDeleteRC'),
    items: () => [
      { label: t('office.sheetDeleteRow'), icon: 'ri-delete-row', run: () => ctx.removeRow() },
      { label: t('office.sheetDeleteCol'), icon: 'ri-delete-column', run: () => ctx.removeCol() },
    ],
  })
  /** 移动：行上移 / 行下移 / 列左移 / 列右移 */
  const moveMenu = createMenuButton({
    icon: 'ri-arrow-up-down-line',
    title: t('office.sheetMove'),
    items: () => [
      { label: t('office.sheetMoveRowUp'), icon: 'ri-arrow-up-line', run: () => ctx.shiftRow(-1) },
      { label: t('office.sheetMoveRowDown'), icon: 'ri-arrow-down-line', run: () => ctx.shiftRow(1) },
      { label: t('office.sheetMoveColLeft'), icon: 'ri-arrow-left-line', separatorBefore: true, run: () => ctx.shiftCol(-1) },
      { label: t('office.sheetMoveColRight'), icon: 'ri-arrow-right-line', run: () => ctx.shiftCol(1) },
    ],
  })
  /** 行列：自适应尺寸 + 隐藏 / 取消隐藏（尺寸与可见性集中在一处，与右键菜单同动作） */
  const rowColMenu = createMenuButton({
    icon: 'ri-table-line',
    title: t('office.sheetRowCol'),
    items: () => {
      const n = ctx.norm(ctx.sel)
      const hasHiddenRow = ctx.rangeHasHiddenRow(n)
      const hasHiddenCol = ctx.rangeHasHiddenCol(n)
      return [
        { label: t('office.sheetFitRow'), icon: 'ri-expand-height-line', run: () => ctx.autofitRows(n.r1, n.r2) },
        { label: t('office.sheetFitCol'), icon: 'ri-expand-width-line', run: () => ctx.autofitCols(n.c1, n.c2) },
        { label: t('office.sheetHideRow'), icon: 'ri-eye-off-line', separatorBefore: true, run: () => ctx.setRowHidden(n.r1, n.r2, true) },
        { label: t('office.sheetShowRow'), icon: 'ri-eye-line', disabled: !hasHiddenRow, run: () => ctx.setRowHidden(n.r1, n.r2, false) },
        { label: t('office.sheetHideCol'), icon: 'ri-eye-off-line', separatorBefore: true, run: () => ctx.setColHidden(n.c1, n.c2, true) },
        { label: t('office.sheetShowCol'), icon: 'ri-eye-line', disabled: !hasHiddenCol, run: () => ctx.setColHidden(n.c1, n.c2, false) },
      ]
    },
  })
  /** 合并：合并 / 取消合并（取消仅在选区含合并区时可用） */
  const mergeMenu = createMenuButton({
    icon: 'ri-merge-cells-horizontal',
    title: t('office.sheetMergeGroup'),
    items: () => {
      const n = ctx.norm(ctx.sel)
      const single = n.r1 === n.r2 && n.c1 === n.c2
      return [
        { label: t('office.sheetMerge'), icon: 'ri-merge-cells-horizontal', disabled: single, run: () => ctx.mergeSelection() },
        {
          label: t('office.sheetUnmerge'),
          icon: 'ri-split-cells-horizontal',
          disabled: !ctx.rangeTouchesMerge(n),
          run: () => ctx.unmergeSelection(),
        },
      ]
    },
  })
  /** 排序：升序 / 降序（选区含合并单元格时禁用并说明原因） */
  const sortMenu = createMenuButton({
    icon: 'ri-sort-asc',
    title: t('office.sheetSort'),
    items: () => {
      const n = ctx.norm(ctx.sel)
      const blocked = ctx.rangeTouchesMerge(n)
      const disabled = n.r2 === n.r1 || blocked
      const items: OfficeMenuItem[] = [
        { label: t('office.sheetSortAsc'), icon: 'ri-sort-asc', disabled, run: () => ctx.sortSelection('asc') },
        { label: t('office.sheetSortDesc'), icon: 'ri-sort-desc', disabled, run: () => ctx.sortSelection('desc') },
      ]
      if (blocked) {
        items.push({
          label: t('office.sheetSortMergeBlocked'),
          icon: 'ri-error-warning-line',
          separatorBefore: true,
          disabled: true,
          run: () => {},
        })
      }
      return items
    },
  })
  /** 筛选：打开当前列面板 / 清除 / 取消（列头漏斗是主入口，这里是键盘与触达的补充） */
  const filterMenu = createMenuButton({
    icon: 'ri-filter-3-line',
    title: t('office.sheetFilter'),
    items: (): OfficeMenuItem[] => {
      const s = ctx.sheet()
      const f = s.autoFilter
      const col = Math.min((ctx.activeCell ?? { r: ctx.sel.r1, c: ctx.sel.c1 }).c, s.cols - 1)
      return [
        {
          label: t('office.filterColumn'),
          icon: 'ri-filter-3-line',
          run: () => ctx.openFilterPanel(filterMenu.el, col),
        },
        {
          label: t('office.filterClearCol'),
          icon: 'ri-filter-off-line',
          disabled: !f?.criteria?.[String(col)],
          run: () => ctx.applyFilterCriteria(col, null),
        },
        {
          label: t('office.filterClearAll'),
          icon: 'ri-filter-off-line',
          disabled: !ctx.hasFilterCriteria(),
          run: () => ctx.clearAllCriteria(),
        },
        {
          label: t('office.filterRemove'),
          icon: 'ri-close-circle-line',
          separatorBefore: true,
          disabled: !f,
          run: () => ctx.removeFilter(),
        },
      ]
    },
  })
  /** 清除：内容 / 样式 / 全部 */
  const clearMenu = createMenuButton({
    icon: 'ri-eraser-fill',
    title: t('office.sheetClear'),
    items: () => [
      { label: t('office.sheetClearContents'), icon: 'ri-eraser-fill', run: () => ctx.clearSelection() },
      { label: t('office.sheetClearFmt'), icon: 'ri-eraser-line', run: () => ctx.applyStyle(null) },
      {
        label: t('office.sheetClearAll'),
        icon: 'ri-delete-bin-line',
        run: () => {
          ctx.clearSelection()
          ctx.applyStyle(null)
        },
      },
    ],
  })
  /** 冻结窗格：当前生效项打勾 */
  const freezeMenu = createMenuButton({
    icon: 'ri-pushpin-line',
    title: t('office.sheetFreeze'),
    items: () => {
      const a = ctx.activeCell ?? { r: ctx.sel.r1, c: ctx.sel.c1 }
      const f = ctx.sheet().freeze ?? null
      const on = (rows: number, cols: number): boolean => !!f && f.rows === rows && f.cols === cols
      return [
        { label: t('office.sheetFreezeToRow'), icon: 'ri-pushpin-line', checked: on(a.r + 1, 0), run: () => ctx.setFreeze({ rows: a.r + 1, cols: 0 }) },
        { label: t('office.sheetFreezeToCol'), icon: 'ri-pushpin-line', checked: on(0, a.c + 1), run: () => ctx.setFreeze({ rows: 0, cols: a.c + 1 }) },
        { label: t('office.sheetFreezeToCell'), icon: 'ri-pushpin-2-line', checked: on(a.r + 1, a.c + 1), run: () => ctx.setFreeze({ rows: a.r + 1, cols: a.c + 1 }) },
        { label: t('office.sheetUnfreeze'), icon: 'ri-close-line', separatorBefore: true, disabled: !f, run: () => ctx.setFreeze(null) },
      ]
    },
  })
  // 剪贴板：语义唯一的单动作，保留按钮
  for (const [icon, label, run] of [
    ['ri-file-copy-line', 'office.sheetCopy', () => ctx.copySel()],
    ['ri-scissors-2-line', 'office.sheetCut', () => ctx.cutSel()],
    ['ri-clipboard-line', 'office.sheetPaste', () => ctx.pasteFromClipboard()],
  ] as [string, string, () => void][]) {
    opsGroup.appendChild(mkBtn(icon, t(label), run))
  }
  opsGroup.append(
    mkSep(),
    insertMenu.el,
    deleteMenu.el,
    moveMenu.el,
    rowColMenu.el,
    mkSep(),
    mergeMenu.el,
    sortMenu.el,
    filterMenu.el,
    clearMenu.el,
    mkSep(),
    freezeMenu.el,
  )
  toolbarHost(toolbar, 'fmt').append(fmtGroup, opsGroup)

  /**
   * 拦截系统打印（Ctrl/Cmd+P）：
   * 不拦截的话浏览器会直接弹出系统打印对话框，而它打印的是**整个应用界面**
   * （桌面、其他窗口、工具栏……），而不是当前工作表。这里改开应用内「打印预览」，
   * 由预览里的「打印」再走 printElement（打印前会把整表 DOM 提到 body 下）。
   * 用捕获阶段：早于浏览器默认行为与其它冒泡监听。
   */
  const onPrintKey = (e: KeyboardEvent): void => {
    if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey) return
    if (e.key.toLowerCase() !== 'p') return
    // 同样是抢占型（preventDefault + stopPropagation）：焦点不在本窗口就别抢
    if (!ownsKeyboardFocus(toolbar)) return
    // 预览已打开时不重复开（多个工具栏实例各自监听）
    if (document.querySelector('.spp-overlay')) return
    e.preventDefault()
    e.stopPropagation()
    ctx.commitEdit()
    openSheetPrintPreview(buildPrintTable)
  }
  window.addEventListener('keydown', onPrintKey, true)

  return {
    destroy() {
      window.removeEventListener('keydown', onPrintKey, true)
      keyGroup.remove()
      fmtGroup.remove()
      opsGroup.remove()
    },
  }
}
