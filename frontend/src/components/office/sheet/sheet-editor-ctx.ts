/**
 * sheet-editor 共享上下文。
 *
 * `mountOfficeSheetEditor` 原是一个 3000 行的「上帝函数」：约 200 个嵌套闭包共享
 * `sel` / `evaluator` / `grid` / `doc` / `coveredBy` 等可变状态，且相互递归引用。
 * 为可维护拆分，抽出本上下文对象：
 * - **状态字段**：主函数持有，子模块通过 getter/setter 读写（保持与原闭包同一引用）。
 *   注意：会被赋值的状态字段必须**同时提供 getter 与 setter**（如 `editing` / `sel` /
 *   `anchor` / `activeCell`），只有 getter 时严格模式下的赋值会抛
 *   "Cannot set property ... which has only a getter"。
 * - **必填方法**：已抽出的子系统依赖的核心服务，由主函数 ctx 字面量直接接线；
 * - **可选方法（`?`）**：两种来源——① 子系统在 `install*` 中挂回（如 `startEdit` /
 *   `commitEdit`、`copySel`、`refreshStats`），字面量里先放 `() => {}` 占位，install
 *   时覆盖；② 尚未抽出的逻辑块（选区 / 结构 / 填充 …）仍留在主函数，抽离时升为必填并
 *   挂回 ctx，调用点改为 `ctx.xxx()`。
 *
 * 所有跨模块调用统一走 `ctx.`，可在编译期捕获遗漏的依赖。
 *
 * **初始化顺序约束（TDZ）**：`const ctx` 在主函数中声明得较晚，任何引用 `ctx` 的函数都
 * 不得在它初始化之前被调用。此前 `refreshPanels()` 被放在 ctx 声明之前调用，抛
 * "Cannot access 'ctx' before initialization"。setup 期的刷新必须放到所有
 * `install*()` 之后。
 */
import type { CanvasGrid } from './sheet-canvas'
import type { SheetEvaluator, SxlBorderStyle, SxlCellStyle, SxlDoc, SxlFilterCriteria, SxlSheet } from '@/lib/office/sheet-model'

/** 归一化矩形选区 */
export interface Selection {
  r1: number
  c1: number
  r2: number
  c2: number
}

/** 编辑中的单元格覆盖层 */
export interface EditingCell {
  r: number
  c: number
  input: HTMLTextAreaElement
}

export interface SheetEditorCtx {
  // ---- 容器 / 宿主（必填） ----
  container: HTMLElement
  scrollEl: HTMLElement
  wrap: HTMLElement
  grid: CanvasGrid
  saveBtn: HTMLElement

  // ---- 文档与当前表（必填） ----
  doc: SxlDoc
  sheetIdx: number
  evaluator: SheetEvaluator
  sheet(): SxlSheet

  // ---- 选区 / 编辑状态（必填，getter 透传主函数 let 变量） ----
  sel: Selection
  extra: Selection[]
  anchor: { r: number; c: number }
  activeCell: { r: number; c: number } | null
  editing: EditingCell | null
  modified: boolean
  saving: boolean
  destroyed: boolean
  zoom: number
  fxEditing: boolean
  /** 公式栏 fx 输入框（内联编辑时由主函数镜像写入；公式栏模块挂载时赋值） */
  fxInput?: HTMLInputElement

  // ---- 合并映射（必填） ----
  coveredBy: Map<string, { r: number; c: number }>
  mergeOf: Map<string, { rs: number; cs: number }>

  // ---- 筛选 UI 状态（必填，getter/setter 透传主函数 let） ----
  filterUiState: { inRange: Set<number>; active: Set<number> } | null

  // ---- 格式刷（必填） ----
  brushStyle: SxlCellStyle | undefined
  brushing: boolean

  // ---- tabs 重命名（必填） ----
  renamingIdx: number | null

  // ---- 核心服务（当前必填：筛选子系统依赖） ----
  markModified(): void
  clampSel(): void
  repaint(): void
  refreshPanels(): void
  pushUndo(): void
  rowHeightOf(r: number): number
  colWidthOf(c: number): number
  /**
   * 工作表保护门禁：当前表受保护时提示并返回 false。
   * 所有会改动内容的入口（编辑 / 粘贴 / 样式 / 行列增删 / 合并排序 / 隐藏 …）开头调用。
   */
  guardWritable(): boolean

  // 选区变化后刷新工具栏按钮态（工具栏 install 时赋值）
  syncFmtHandler: (() => void) | null

  // ---- 筛选子系统对外能力（sheet-filter-ui 挂回） ----
  refreshFilterUiState(): void
  applyFilterHiddenRows(next: number[]): void
  recomputeFilter(): void
  detectFilterRange(): { r1: number; c1: number; r2: number; c2: number } | null
  applyFilterCriteria(col: number, criteria: SxlFilterCriteria | null): void
  clearAllCriteria(): void
  removeFilter(): void
  reapplyFilter(): void
  setGridSheet(): void
  hasFilterCriteria(): boolean
  openFilterPanel(anchor: HTMLElement, col: number): void

  // ---- 已抽出子系统挂回 / 仍留在主函数的能力（抽离时升为必填） ----
  toCss(v: number): number
  anchorOf(r: number, c: number): { r: number; c: number }
  undo(): void
  redo(): void
  refreshStats(): void
  // 公式栏（sheet-formula-bar 挂回）
  refreshFormulaBar(): void
  /** 单元格原始文本写入：= → 公式；数字/布尔转换；空 → 清除（公式栏 / 内联编辑共用） */
  applyRawToCell(sheet: SxlSheet, key: string, raw: string): void
  // 已抽出：右键菜单（sheet-context-menu）
  setSelection(r0: number, c0: number, extend?: boolean): void
  moveSel(dr: number, dc: number, extend?: boolean): void
  clearSelection(): void
  selectAll(): void
  startEdit(initial?: string): void
  commitEdit(opts?: { fill?: boolean }): void
  cancelEdit(): void
  discardEditor(): void
  syncEditOverlay(): void
  copySel(): void
  cutSel(): void
  pasteAt(text: string): void
  pasteFromClipboard(): void
  /** 原生 paste 事件入口：事件携带的 text/plain 与内存快照指纹比对（命中带样式还原） */
  pasteFromEventData(text: string, html: string | null): void
  /** 选择性粘贴：全部 / 只粘贴值 / 只粘贴格式 */
  pasteSpecial(mode: 'all' | 'values' | 'formats'): void
  setRowHidden(r1: number, r2: number, hidden: boolean): void
  setColHidden(c1: number, c2: number, hidden: boolean): void
  setRowHeight(r1: number, r2: number, h: number): void
  setColWidth(c1: number, c2: number, w: number): void
  rangeHasHiddenRow(n: Selection): boolean
  rangeHasHiddenCol(n: Selection): boolean
  autofitCols(c1: number, c2: number): void
  autofitRows(r1: number, r2: number): void
  insertRow(below: boolean, count?: number): void
  insertCol(right: boolean, count?: number): void
  removeRow(): void
  removeCol(): void
  shiftRow(delta: number): void
  shiftCol(delta: number): void
  rangeTouchesMerge(n: Selection): boolean
  mergeSelection(): void
  unmergeSelection(): void
  sortSelection(dir: 'asc' | 'desc'): void
  setFreeze(f: { rows: number; cols: number } | null): void
  applyStyle(patch: Partial<SxlCellStyle> | null, preview?: boolean): void
  anchorStyle(): SxlCellStyle | undefined
  toggleStyle(k: 'bold' | 'italic' | 'underline'): void
  revertStyle(orig: SxlCellStyle, keys: (keyof SxlCellStyle)[]): void
  /**
   * 边框：给选区套边框（无 / 所有 / 外侧 / 粗匣 / 上 / 下 / 左 / 右）；可选线型与颜色。
   * preview=true 为菜单悬停预览：不进撤销栈、不算脏。
   */
  applyBorder(
    kind: 'outside' | 'all' | 'bottom' | 'none' | 'thickBox' | 'top' | 'left' | 'right',
    style?: SxlBorderStyle,
    color?: string,
    preview?: boolean,
  ): void
  /** 边框悬停预览：记录选区现有边框，配合 applyBorder(preview) 用，结束调 revertBorderPreview */
  beginBorderPreview(): void
  /** 结束边框预览：还原到 beginBorderPreview 时的边框 */
  revertBorderPreview(): void
  startBrush(): void
  // 工作表管理（sheet-tabs 挂回）
  uniqueSheetName(base: string): string
  switchSheet(i: number): void
  duplicateSheet(i: number): void
  deleteSheet(i: number): void
  renderTabs(): void
  /** 工作表标签颜色（null = 清除颜色） */
  setSheetColor(i: number, color: string | null): void
  /** 隐藏 / 取消隐藏工作表（至少保留一张可见表；隐藏当前表会自动切表） */
  setSheetHidden(i: number, hidden: boolean): void
  /** 保护 / 撤销保护工作表（保护瞬间会先提交进行中的编辑） */
  setSheetProtected(i: number, value: boolean): void
  rebuildMerges(): void
  // 公式栏（sheet-formula-bar 挂回）
  commitFx(): void
  syncFxButtons(): void
  // 选区规整纯函数（已抽到 sheet-format，供各子模块与本函数共用）
  norm(n: Selection): Selection
  // 右键菜单（sheet-context-menu 挂回）
  openSheetContextMenu(e: MouseEvent): void
}
