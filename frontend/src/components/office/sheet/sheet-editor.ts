/**
 * sxl 表格编辑器 — 自研 canvas 网格（虚拟滚动 + Pretext 行高预计算）。
 *
 * 架构（2026-09 二次重构）：Univer 因体积与掌控力权衡移除，改为自研 canvas 内核
 * （sheet-canvas.ts）；Pretext（@chenglou/pretext，5KB gzip）承担文本度量——
 * 行高/换行预计算绕过 DOM reflow，是旧 DOM 网格性能短板的正道解法。
 * 本文件保留「宿主编排 + 交互 + 数据 + 持久化」：
 * - 打开：下载 .sxl 容器 → 解析 SxlDoc → canvas 渲染（数据模型直连，无中间层）
 * - 编辑：网格内原地输入 + 公式栏（名称框定位 / fx 编辑 / Σ 自动求和）
 * - 结构：行列增删与移动、合并/取消合并、排序、冻结窗格、工作表增删改名
 * - 选区统计：状态栏实时给出 求和 / 平均 / 计数 / 最大 / 最小 / 非空计数
 * - 保存：SxlDoc → 打包容器 → PUT /files/binary（乐观锁，冲突码 3005）
 * - 导出 xlsx：SxlDoc → SheetJS 管线；打印：浏览器排版
 */
import { buildOfficeContainer, readOfficeContainer } from '@/lib/office/container'
import { OFFICE_CONVERTER_VERSION, type OfficeContainerData, type OfficeManifest } from '@/lib/office/types'
import {
  a1ToRC,
  cellKey,
  createSheetEvaluator,
  insertRefIntoFormula,
  deleteCols,
  deleteRows,
  displayValue,
  cloneCell,
  filterRange,
  insertCols,
  insertRows,
  mergeRange,
  moveCol,
  moveRow,
  rcToA1,
  shiftFormulaRefs,
  sortRows,
  unmergeRange,
  type SxlAutoFilter,
  type SxlCell,
  type SxlCellBorder,
  type SxlBorderStyle,
  type SxlCellStyle,
  type SxlDoc,
  type SxlSheet,
} from '@/lib/office/sheet-model'
import { filesApi } from '@/lib/api/files'
import { basename } from '@/lib/path'
import { t } from '@/stores/i18n-store'
import { toast } from '@/components/ui'
import { showTitlebarHint } from '@/components/titlebar-hint'
import { ApiError } from '@/types/api'
import { ownsKeyboardFocus } from '@/components/window-manager'

import { bindZoomShortcuts, createOfficeStatusbar, createZoomControl } from '../zoom-control'
import { createSxlModelPublisher } from '../collab-codec'
import { startModelCollab } from '../collab-model'
import { createCollabSaveScheduler } from '../collab-autosave'
import { installOfficeCollabStatus, type OfficeCollabStatus } from '../collab-status'
import { CanvasGrid, HEAD_COL_W, BASE_ROW_HEIGHT, BASE_COL_WIDTH, type RemotePresence, type GridRect } from './sheet-canvas'
import { installFilterSheet } from './sheet-filter-ui'
import { installSheetContextMenu } from './sheet-context-menu'
import { installSheetTabs } from './sheet-tabs'
import { installToolbar } from './sheet-toolbar'
import { installFormulaBar } from './sheet-formula-bar'
import { installSheetStats } from './sheet-stats'
import { installSheetClipboard } from './sheet-clipboard'
import { installInlineEditor } from './sheet-inline-edit'
import { installSheetFind } from './sheet-find'
import { norm } from './sheet-format'
import { limits } from '@/lib/limits'
import type { SheetEditorCtx } from './sheet-editor-ctx'
import { isStaleBaseError, refreshWriteBase } from '../office-save'

const ERR_CODE_FILE_CONFLICT = 3005
const ERR_CODE_MISSING_WRITE_BASE = 4006
interface Selection {
  r1: number
  c1: number
  r2: number
  c2: number
}

/** 移动元素后当前索引的映射（cur 原下标，from → to 为移动；表格/演示共用口径） */


/** 焦点在输入类控件中（名称框 / 公式栏 / 工作表重命名）时不劫持快捷键 */
function inFormField(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLSelectElement
  )
}

/** 单元格原始文本写入：= → 公式；数字/布尔转换；空 → 清除 */
function applyRawToCell(sheet: SxlSheet, key: string, raw: string): void {
  // 受保护的工作表：静默拒绝写入。这是所有单元格写入路径（内联编辑 / 公式栏 /
  // 查找替换 / 填充）的最后一跳，交互入口已各自给出提示，这里只做兜底。
  if (sheet.protected) return
  if (raw === '') {
    delete sheet.cells[key]
    return
  }
  if (raw.startsWith('=')) {
    const cell: SxlCell = { ...(sheet.cells[key] ?? {}) }
    // 公式与字面值互斥：保留旧的 v 会让「改公式为常量 / 反之」出现歧义
    delete cell.v
    cell.f = raw.slice(1)
    sheet.cells[key] = cell
    return
  }
  const cell: SxlCell = { ...(sheet.cells[key] ?? {}) }
  delete cell.f
  const trimmed = raw.trim()
  if (raw.toUpperCase() === 'TRUE') cell.v = true
  else if (raw.toUpperCase() === 'FALSE') cell.v = false
  else if (trimmed !== '' && Number.isFinite(Number(trimmed)) && /[0-9]/.test(trimmed)) {
    cell.v = Number(trimmed)
  } else {
    cell.v = raw
  }
  sheet.cells[key] = cell
}


/**
 * 填充柄光标：用标准 `cell`（实心粗十字）替代细准星 `crosshair`。
 * 拖小方块铺数据时它更像"抓住这个点往外拉"，观感也与 Excel / WPS 的填充柄一致。
 */
const FILL_CURSOR = 'cell'

export interface OfficeSheetEditorHandle {
  destroy(): void
  isDirty(): boolean
  save(): Promise<void>
}

export interface OfficeSheetEditorOptions {
  /** 编辑区容器（编辑器自身接管其内容） */
  container: HTMLElement
  /** 页面工具栏（打印/导出按钮插入左栏） */
  toolbar: HTMLElement
  saveBtn: HTMLElement
  /** 文件路径 */
  path: string
  /** 脏状态变化（宿主负责启用/禁用保存按钮） */
  onSaveStateChange: (dirty: boolean) => void
  /** 协作在线者变化（已排除自己）：宿主用于在窗口标题栏显示实时编辑者头像 */
  onCollaboratorsChange?: (peers: { name: string; color?: string }[]) => void
}

export async function mountOfficeSheetEditor(
  opts: OfficeSheetEditorOptions,
): Promise<OfficeSheetEditorHandle> {
  const { container, toolbar, path, saveBtn, onSaveStateChange, onCollaboratorsChange } = opts

  // ---- 协作优先：票据 + 直连 office 服务（失败自动回退单机） ----
  const collabResult = await startModelCollab<SxlDoc>(path, createSxlModelPublisher())
  const collab = collabResult.ok ? collabResult.handle : null
  /** 只读协作（viewer 票据）：禁改、不参与保存 */
  const readOnly = !!collab && collab.role === 'viewer'
  if (!collabResult.ok) {
    // 回退单机是预期行为，但必须让用户看见降级原因，不能静默切换。
    // 4s 首同步超时、票据签发失败、容器下载失败等统一落在 unavailable。
    if (collabResult.reason === 'full') {
      toast({ message: t('office.collabFull'), type: 'error' })
    } else if (collabResult.reason === 'revoked') {
      toast({ message: t('office.collabRevoked'), type: 'error' })
    } else {
      toast({ message: t('office.collabUnavailable'), type: 'warning' })
    }
  } else if (collabResult.handle.staleExternalChange) {
    // 房间缓存的内容落后于容器：文件在本次协作之外被改动过，
    // 当前会话采用的是协作服务缓存的旧态，明确告知而不是静默丢弃外部改动
    toast({ message: t('office.collabStale'), type: 'error' })
  } else if (readOnly) {
    toast({ message: t('office.collabReadonly'), type: 'info' })
  }

  // ---- 模型来源：协作取房间权威态（空房间已在会话内播种容器内容）；
  //      单机在此下载解析（原始字节走 /files/download） ----
  let manifest: OfficeManifest
  let baseUpdatedAt: string | undefined
  let doc: SxlDoc
  if (collab) {
    manifest = collab.manifest
    baseUpdatedAt = collab.baseUpdatedAt
    doc = collab.readModel()
  } else {
    const { blob } = await filesApi.download(path)
    const parsed: OfficeContainerData = await readOfficeContainer(await blob.arrayBuffer())
    manifest = {
      ...parsed.manifest,
      title: parsed.manifest.title || basename(path),
      converterVersion: OFFICE_CONVERTER_VERSION,
    }
    doc = parsed.content as unknown as SxlDoc
    try {
      baseUpdatedAt = (await filesApi.properties(path)).updatedAt
    } catch {
      // 查询失败 → 无乐观锁基准，后端跳过冲突检测
    }
  }

  // ---- 协作：本地变更 → 延迟发布到 Y.Doc（远端据此实时刷新） ----
  /**
   * 发布去抖：把连续输入 / 连续粘贴合并成一次广播。
   * 比保存去抖（4s）短得多 —— 协作的体感由"别人看到得多快"决定，
   * 而落盘节奏由保存去抖决定，两者不该绑在一起。
   */
  const COLLAB_PUBLISH_DEBOUNCE_MS = 250
  let publishTimer: ReturnType<typeof setTimeout> | null = null
  /**
   * 协作保存排程在下方装配（依赖 saveCollab）；这里先占位，
   * 让 markModified / 发布回调可以无条件调用。
   */
  let scheduleCollabSave: (delayMs?: number) => void = () => {}
  const publishNow = (): void => {
    if (!collab || destroyed) return
    collab.publish(doc) // sxl 无图片资产：不传 resolveAsset → 不同步 assets
    scheduleCollabSave()
  }
  const scheduleCollabPublish = (): void => {
    if (!collab || readOnly || destroyed) return
    if (publishTimer) clearTimeout(publishTimer)
    publishTimer = setTimeout(() => {
      publishTimer = null
      publishNow()
    }, COLLAB_PUBLISH_DEBOUNCE_MS)
  }

  // ---- 布局：公式栏 + canvas 网格（虚拟滚动）+ 底部状态栏（tabs / 统计） ----
  container.innerHTML = ''
  const wrap = document.createElement('div')
  wrap.className = 'scloud-sxl-univer'
  const formula = document.createElement('div')
  formula.className = 'scloud-sxl-formula'
  const scrollEl = document.createElement('div')
  scrollEl.className = 'scloud-sxl-viewport'
  const tabs = document.createElement('div')
  tabs.className = 'scloud-sxl-tabs'
  wrap.append(formula, scrollEl)
  container.appendChild(wrap)

  let sheetIdx = Math.min(doc.active ?? 0, doc.sheets.length - 1)
  let evaluator = createSheetEvaluator(doc, doc.sheets[sheetIdx]!)
  const sheet = (): SxlSheet => doc.sheets[sheetIdx]!

  // ---- 合并映射 ----
  const coveredBy = new Map<string, { r: number; c: number }>()
  const mergeOf = new Map<string, { rs: number; cs: number }>()
  const rebuildMerges = (): void => {
    coveredBy.clear()
    mergeOf.clear()
    for (const m of sheet().merges ?? []) {
      const [a, b] = m.split(':')
      const sa = a ? a1ToRC(a) : null
      const ea = b ? a1ToRC(b) : null
      if (!sa || !ea) continue
      mergeOf.set(cellKey(sa.r, sa.c), { rs: ea.r - sa.r + 1, cs: ea.c - sa.c + 1 })
      for (let r = sa.r; r <= ea.r; r++) {
        for (let c = sa.c; c <= ea.c; c++) {
          if (r !== sa.r || c !== sa.c) coveredBy.set(cellKey(r, c), { r: sa.r, c: sa.c })
        }
      }
    }
  }
  rebuildMerges()

  // ---- 编辑/选区状态 ----
  /** sel 恒为已归一化矩形；扩选时矩形由 anchor 与光标共同决定 */
  let sel: Selection = { r1: 0, c1: 0, r2: 0, c2: 0 }
  /** Ctrl 加选的附加选区（多选批量操作：格式化 / 清除 / 统计都覆盖全部选区） */
  let extra: Selection[] = []
  let anchor: { r: number; c: number } = { r: 0, c: 0 }
  let activeCell: { r: number; c: number } | null = null
  let editing: { r: number; c: number; input: HTMLTextAreaElement } | null = null
  let modified = false
  let saving = false
  let destroyed = false
  /** 卸载钩子（awareness 监听等），destroy 时统一执行 */
  const onDestroyHooks: (() => void)[] = []
  /** 协作连接是否在线（单机恒 false；掉线时状态 chip 放出保存按钮供手动兜底） */
  let collabConnected = !!collab
  /**
   * 脏版本号：每次 markModified 自增。保存开始时记录，写回成功后只有"版本未变"
   * 才允许清脏 —— 否则 `await putBinary` 在途期间的编辑会被静默标记为已保存，
   * 之后再无保存入口（关闭守卫也失效）→ 慢网络下丢字。
   */
  let dirtySeq = 0
  /** 在途保存期间再次请求保存（Ctrl+S / 补存）→ 完成后补跑一次 */
  let saveAgain = false
  /** 保存期间又有新编辑 → 延时补存（合并连续输入，避免边打字边全量保存） */
  let catchUpTimer: ReturnType<typeof setTimeout> | null = null
  const scheduleCatchUpSave = (): void => {
    if (destroyed || catchUpTimer) return
    catchUpTimer = setTimeout(() => {
      catchUpTimer = null
      void save()
    }, 1200)
  }

  const setClean = (): void => {
    modified = false
    saveBtn.setAttribute('disabled', '')
    onSaveStateChange(false)
  }
  const markModified = (): void => {
    dirtySeq++
    if (!modified) {
      modified = true
      // 协作模式自动保存（保存按钮隐藏）；单机由用户手动保存
      if (!collab) saveBtn.removeAttribute('disabled')
    }
    // 协作：本端变更既要广播给其他端，也要排一次落盘
    scheduleCollabPublish()
    onSaveStateChange(true)
  }

  // ---- 撤销/重做（整表快照栈；跨表按对象引用定位） ----
  interface SheetSnapshot {
    /**
     * 工作表列表（引用快照，保留顺序）。
     * 只有它才能撤销"新建 / 删除 / 复制 / 拖拽调序"这类**结构**变化 ——
     * 只存单表内容时，删除工作表后 Ctrl+Z 是静默无反应的。
     */
    sheetList: SxlSheet[]
    sheet: SxlSheet
    cells: string
    rows: number
    cols: number
    merges?: string[]
    colWidths?: Record<string, number>
    rowHeights?: Record<string, number>
    freeze?: { rows: number; cols: number }
    /** 自动筛选（条件 + 筛选隐藏行；深拷贝，撤筛选时要连隐藏行一起回退） */
    autoFilter?: SxlAutoFilter
    /** 标签颜色 / 隐藏 / 保护 / 名称：也要随撤销回退（否则撤销后标签样式与门禁滞后） */
    color?: string
    hidden?: boolean
    protected?: boolean
    name: string
  }
  const undoStack: SheetSnapshot[] = []
  const redoStack: SheetSnapshot[] = []
  const UNDO_LIMIT = 60
  const snapshot = (): SheetSnapshot => {
    const s = sheet()
    return {
      sheetList: [...doc.sheets],
      sheet: s,
      cells: JSON.stringify(s.cells),
      rows: s.rows,
      cols: s.cols,
      ...(s.merges ? { merges: [...s.merges] } : {}),
      ...(s.colWidths ? { colWidths: { ...s.colWidths } } : {}),
      ...(s.rowHeights ? { rowHeights: { ...s.rowHeights } } : {}),
      ...(s.freeze ? { freeze: { ...s.freeze } } : {}),
      ...(s.autoFilter
        ? { autoFilter: JSON.parse(JSON.stringify(s.autoFilter)) as SxlAutoFilter }
        : {}),
      ...(s.color ? { color: s.color } : {}),
      ...(s.hidden ? { hidden: true } : {}),
      ...(s.protected ? { protected: true } : {}),
      name: s.name,
    }
  }
  const pushUndo = (): void => {
    undoStack.push(snapshot())
    if (undoStack.length > UNDO_LIMIT) undoStack.shift()
    redoStack.length = 0
  }
  /**
   * 写入门禁（两类，语义不同）：
   * - **只读协作**（viewer 票据）：整表不可改，任何写入口一律拒绝；
   * - **工作表保护**：当前表受保护时提示并返回 false。
   *   所有会改动内容的入口（编辑 / 粘贴 / 样式 / 行列增删 / 合并排序 / 隐藏 …）开头调用，
   *   保证"保护"不因某条路径漏判而被绕过。
   */
  const guardWritable = (): boolean => {
    if (readOnly) {
      toast({ message: t('office.collabReadonly'), type: 'warning' })
      return false
    }
    if (!sheet().protected) return true
    toast({ message: t('office.sheetProtected'), type: 'warning' })
    return false
  }
  const restore = (s: SheetSnapshot): void => {
    let tabsChanged = false
    // 先把工作表列表还原到快照顺序（新建 / 删除 / 复制 / 调序都能回退）
    if (
      doc.sheets.length !== s.sheetList.length ||
      doc.sheets.some((x, i) => x !== s.sheetList[i])
    ) {
      doc.sheets = [...s.sheetList]
      tabsChanged = true
    }
    if (sheet() !== s.sheet) {
      const idx = doc.sheets.indexOf(s.sheet)
      if (idx < 0) return
      sheetIdx = idx
      evaluator = createSheetEvaluator(doc, doc.sheets[sheetIdx]!)
      scrollEl.scrollTop = 0
      scrollEl.scrollLeft = 0
      grid.scrollTo(0, 0)
      tabsChanged = true
    }
    const sh = sheet()
    // 标签颜色 / 可见性 / 保护态变了 → 标签栏要重渲染（否则撤掉"隐藏"后标签不回来）
    if (
      !!sh.hidden !== !!s.hidden ||
      (sh.color ?? '') !== (s.color ?? '') ||
      !!sh.protected !== !!s.protected ||
      sh.name !== s.name
    ) {
      tabsChanged = true
    }
    sh.name = s.name
    sh.cells = JSON.parse(s.cells) as Record<string, SxlCell>
    sh.rows = s.rows
    sh.cols = s.cols
    sh.merges = s.merges ? [...s.merges] : undefined
    sh.colWidths = s.colWidths ? { ...s.colWidths } : undefined
    sh.rowHeights = s.rowHeights ? { ...s.rowHeights } : undefined
    sh.freeze = s.freeze ? { ...s.freeze } : undefined
    sh.autoFilter = s.autoFilter ? (JSON.parse(JSON.stringify(s.autoFilter)) as SxlAutoFilter) : undefined
    if (s.color) sh.color = s.color
    else delete sh.color
    if (s.hidden) sh.hidden = true
    else delete sh.hidden
    if (s.protected) sh.protected = true
    else delete sh.protected
    ctx.refreshFilterUiState()
    rebuildMerges()
    clampSel()
    evaluator.invalidate()
    markModified()
    grid.setSheet(sh)
    repaint()
    refreshPanels()
    if (tabsChanged) ctx.renderTabs!()
  }
  const undo = (): void => {
    if (ctx.editing) return
    // 保护表下撤销/重做会改写内容（"先编辑→再保护→撤销"可绕过保护）→ 拦截
    if (!guardWritable()) return
    const prev = undoStack.pop()
    if (!prev) return
    redoStack.push(snapshot())
    restore(prev)
  }
  const redo = (): void => {
    if (ctx.editing) return
    if (!guardWritable()) return
    const next = redoStack.pop()
    if (!next) return
    undoStack.push(snapshot())
    restore(next)
  }

  // ---- 渲染器 ----
  /**
   * 列头筛选漏斗的绘制状态（由 applyFilterCriteria / clearFilter 维护）。
   * 必须声明在 grid 之前：host 回调引用它，构造期若已开始绘制会踩 TDZ。
   */
  let filterUiState: { inRange: Set<number>; active: Set<number> } | null = null
  const grid = new CanvasGrid(
    {
      getSheet: sheet,
      getCell: (r, c) => {
        const cell = sheet().cells[cellKey(r, c)]
        const v = evaluator.value(r, c)
        return {
          text: displayValue(v, cell?.s),
          isFormula: !!cell?.f,
          isError: typeof v === 'string' && v.startsWith('#'),
        }
      },
      coveredBy: (r, c) => coveredBy.get(cellKey(r, c)) ?? null,
      mergeSpan: (r, c) => mergeOf.get(cellKey(r, c)) ?? null,
      getSelection: () => norm(sel),
      getExtraSelections: () => extra,
      getEditingCell: () => (ctx.editing ? { r: ctx.editing.r, c: ctx.editing.c } : null),
      getRemotePresence: () => remotePresence,
      getFreeze: () => sheet().freeze ?? null,
      getFilterState: () => filterUiState,
    },
    scrollEl,
  )

  /** 重算几何 + 重绘（rAF 合并） */
  let rafId = 0
  const repaint = (): void => {
    if (rafId) return
    rafId = requestAnimationFrame(() => {
      rafId = 0
      grid.relayout()
      grid.paint()
      // 几何变了（行高重算 / 缩放）→ 编辑覆盖层跟着重新定位
      ctx.syncEditOverlay()
    })
    // 选区/编辑态变化通常伴随 repaint：顺带上报本地单元格存在（节流）
    schedulePublishPresence()
  }

  // ---- 协作：单元格级存在（远端编辑/选区的名字标签） ----
  // awareness 已广播 user（名字/颜色）；这里额外广播本地选区与编辑格，
  // 供对端在 canvas 上画出对方的高亮与名字。自己永远不会出现在 remotePresence。
  const remotePresence: RemotePresence[] = []
  let presenceTimer: ReturnType<typeof setTimeout> | null = null

  const publishPresence = (): void => {
    if (!collab) return
    const a = ctx.editing ? { r: ctx.editing.r, c: ctx.editing.c } : activeCell
    const selN: GridRect = norm(sel)
    collab.provider.awareness.setLocalStateField('cell', {
      r: a?.r ?? 0,
      c: a?.c ?? 0,
      sel: selN,
      editing: !!ctx.editing,
    })
  }
  // 拖动选区 / 编辑态变化会高频触发 paint，合并到 ~100ms 一次上报
  const schedulePublishPresence = (): void => {
    if (!collab || presenceTimer) return
    presenceTimer = setTimeout(() => {
      presenceTimer = null
      publishPresence()
    }, 100)
  }
  /** 缩放（1 = 100%）；滚动偏移是 CSS px，换算成逻辑偏移交给 canvas */
  let zoom = 1
  const syncScroll = (): void => {
    // canvas 必须同步跟随滚动位置（见 sheet-canvas 的 syncOffset 说明）
    grid.scrollTo(scrollEl.scrollLeft / zoom, scrollEl.scrollTop / zoom)
  }
  scrollEl.addEventListener('scroll', () => {
    syncScroll()
    // 编辑中的覆盖层必须跟着滚动走（横向滚动时尤其明显）
    ctx.syncEditOverlay()
    repaint()
  })
  const ro = new ResizeObserver(() => grid.resize())
  ro.observe(scrollEl)

  const clampSel = (): void => {
    const s = sheet()
    const cl = (v: number, max: number): number => Math.max(0, Math.min(v, max))
    sel = {
      r1: cl(sel.r1, s.rows - 1),
      c1: cl(sel.c1, s.cols - 1),
      r2: cl(sel.r2, s.rows - 1),
      c2: cl(sel.c2, s.cols - 1),
    }
    anchor = { r: cl(anchor.r, s.rows - 1), c: cl(anchor.c, s.cols - 1) }
    if (activeCell) activeCell = { r: cl(activeCell.r, s.rows - 1), c: cl(activeCell.c, s.cols - 1) }
  }

  /** 逻辑坐标 → CSS px（缩放后同一逻辑坐标占更多屏幕像素） */
  const toCss = (v: number): number => v * zoom
  /** CSS px → 逻辑坐标 */
  const toLogical = (v: number): number => v / zoom

  /**
   * 合并区归一化：被覆盖的格 → 合并锚点。
   * 点/编辑/定位/写入统一走它，避免"点合并区选中了不可见的被覆盖格、
   * 名称框显示 B2、输入被静默吞掉"。
   */
  const anchorOf = (r: number, c: number): { r: number; c: number } => {
    const cov = coveredBy.get(cellKey(r, c))
    return cov ? { r: cov.r, c: cov.c } : { r, c }
  }

  const scrollCellIntoView = (r: number, c: number): void => {
    const a = anchorOf(r, c)
    // cellRect 已含合并跨度：合并单元格按整块判断，不会只把锚点露出来
    const rect = grid.cellRect(a.r, a.c)
    // rect 是逻辑坐标，滚动量是 CSS px → 统一到逻辑系比较
    const sl = toLogical(scrollEl.scrollLeft)
    const st = toLogical(scrollEl.scrollTop)
    const vw = toLogical(scrollEl.clientWidth)
    const vh = toLogical(scrollEl.clientHeight)
    // 左/上边界要额外让开冻结带：否则单元格被判定"可见"却藏在冻结列/行底下
    const left = HEAD_COL_W + grid.frozenWidth
    const top = BASE_ROW_HEIGHT + grid.frozenHeight
    if (rect.x < sl + left) scrollEl.scrollLeft = Math.max(0, toCss(rect.x - left))
    else if (rect.x + rect.w > sl + vw) scrollEl.scrollLeft = toCss(rect.x + rect.w - vw)
    if (rect.y < st + top) scrollEl.scrollTop = Math.max(0, toCss(rect.y - top))
    else if (rect.y + rect.h > st + vh) scrollEl.scrollTop = toCss(rect.y + rect.h - vh)
  }

  /** 全部选区（主选区 + Ctrl 加选） */
  const allRanges = (): Selection[] => [norm(sel), ...extra]


  // ---- 状态栏：工作表 tabs + 选区统计 ----
  const statsEl = document.createElement('div')
  statsEl.className = 'scloud-office-statusbar-stats'


  const refreshPanels = (): void => {
    ctx.refreshFormulaBar()
    ctx.refreshStats?.()
    ctx.syncFmtHandler?.()
  }

  // ---- 选区操作 ----
  const setSelection = (r0: number, c0: number, extend = false): void => {
    ctx.commitEdit()
    const a = anchorOf(r0, c0)
    const r = a.r
    const c = a.c
    if (extend) {
      sel = norm({ r1: anchor.r, c1: anchor.c, r2: r, c2: c })
    } else {
      // 键盘 / 名称框导航属于"重新选一块"：Ctrl 加选的附加选区随之清空
      extra = []
      anchor = { r, c }
      // 合并区整块选中（Excel 行为），而不是只选锚点一格
      const span = mergeOf.get(cellKey(r, c))
      sel = span
        ? { r1: r, c1: c, r2: r + span.rs - 1, c2: c + span.cs - 1 }
        : { r1: r, c1: c, r2: r, c2: c }
    }
    activeCell = { r, c }
    scrollCellIntoView(r, c)
    refreshPanels()
    repaint()
  }
  /** Ctrl+A 全选：选中整张表，但**不滚动视口**（否则会跳到右下角，画布乱动） */
  const selectAll = (): void => {
    ctx.commitEdit()
    const s = sheet()
    extra = []
    anchor = { r: 0, c: 0 }
    activeCell = { r: 0, c: 0 }
    sel = { r1: 0, c1: 0, r2: s.rows - 1, c2: s.cols - 1 }
    refreshPanels()
    repaint()
  }
  const moveSel = (dr: number, dc: number, extend = false): void => {
    const s = sheet()
    let base = activeCell ?? anchor
    // 合并区：以移动方向上的**边缘格**为基准。
    // 否则 activeCell 是锚点，↓ 时 +1 又落回同一合并区 → 方向键 / Tab / Enter 原地不动。
    const span = mergeOf.get(cellKey(base.r, base.c))
    if (span) {
      base = {
        r: dr > 0 ? base.r + span.rs - 1 : base.r,
        c: dc > 0 ? base.c + span.cs - 1 : base.c,
      }
    }
    const r = Math.max(0, Math.min(s.rows - 1, base.r + dr))
    const c = Math.max(0, Math.min(s.cols - 1, base.c + dc))
    setSelection(r, c, extend)
  }

  /** 清除内容作用于**全部选区**（含 Ctrl 加选的附加块） */
  const clearSelection = (): void => {
    if (!guardWritable()) return
    const s = sheet()
    let has = false
    for (const n of allRanges()) {
      for (let r = n.r1; r <= n.r2 && !has; r++) {
        for (let c = n.c1; c <= n.c2; c++) {
          if (s.cells[cellKey(r, c)]) {
            has = true
            break
          }
        }
      }
    }
    if (!has) return
    pushUndo()
    for (const n of allRanges()) {
      for (let r = n.r1; r <= n.r2; r++) {
        for (let c = n.c1; c <= n.c2; c++) delete s.cells[cellKey(r, c)]
      }
    }
    markModified()
    evaluator.invalidate()
    repaint()
    refreshPanels()
  }


  // ------------------------------------------------------------
  // 填充（填充柄拖拽 / 双击填充 / Ctrl+D 向下 / Ctrl+R 向右）
  // ------------------------------------------------------------
  const colWidthOf = (c: number): number => sheet().colWidths?.[String(c)] ?? BASE_COL_WIDTH
  const rowHeightOf = (r: number): number => sheet().rowHeights?.[String(r)] ?? BASE_ROW_HEIGHT
  /**
   * 隐藏 / 取消隐藏行列。
   *
   * 模型不引入新字段：**尺寸 0 即隐藏**（Excel 同口径，导出 xlsx 也写 hidden）。
   * 好处是画布的行列定位、插入删除时的尺寸平移、撤销快照全部天然跟随，
   * 不需要在每个渲染分支里再判一次 hidden。
   * 取消隐藏恢复默认尺寸（隐藏前的自定义尺寸不保留，与"尺寸即状态"的取舍一致）。
   */
  const isRowHidden = (r: number): boolean => rowHeightOf(r) === 0
  const isColHidden = (c: number): boolean => colWidthOf(c) === 0
  const setRowHidden = (r1: number, r2: number, hidden: boolean): void => {
    if (!guardWritable()) return
    const rows = sheet().rows
    const targets: number[] = []
    for (let r = Math.max(0, r1); r <= Math.min(rows - 1, r2); r++) {
      if (isRowHidden(r) !== hidden) targets.push(r)
    }
    if (!targets.length) return
    pushUndo()
    const s = sheet()
    const next = { ...(s.rowHeights ?? {}) }
    for (const r of targets) {
      if (hidden) next[String(r)] = 0
      else delete next[String(r)]
    }
    s.rowHeights = Object.keys(next).length ? next : undefined
    markModified()
    clampSel()
    repaint()
    refreshPanels()
  }
  const setColHidden = (c1: number, c2: number, hidden: boolean): void => {
    if (!guardWritable()) return
    const cols = sheet().cols
    const targets: number[] = []
    for (let c = Math.max(0, c1); c <= Math.min(cols - 1, c2); c++) {
      if (isColHidden(c) !== hidden) targets.push(c)
    }
    if (!targets.length) return
    pushUndo()
    const s = sheet()
    const next = { ...(s.colWidths ?? {}) }
    for (const c of targets) {
      if (hidden) next[String(c)] = 0
      else delete next[String(c)]
    }
    s.colWidths = Object.keys(next).length ? next : undefined
    markModified()
    clampSel()
    repaint()
    refreshPanels()
  }
  /** 选区里是否含隐藏行 / 列（决定"取消隐藏"是否可用） */
  const rangeHasHiddenRow = (n: Selection): boolean => {
    for (let r = n.r1; r <= n.r2; r++) if (isRowHidden(r)) return true
    return false
  }
  const rangeHasHiddenCol = (n: Selection): boolean => {
    for (let c = n.c1; c <= n.c2; c++) if (isColHidden(c)) return true
    return false
  }

  const autofitCols = (c1: number, c2: number): void => {
    if (!guardWritable()) return
    const sizes = new Map<number, number>()
    for (let c = Math.max(0, c1); c <= Math.min(sheet().cols - 1, c2); c++) {
      const w = grid.autofitCol(c)
      if (w !== colWidthOf(c)) sizes.set(c, w)
    }
    if (!sizes.size) return
    pushUndo()
    const s = sheet()
    const next = { ...(s.colWidths ?? {}) }
    for (const [c, w] of sizes) next[String(c)] = w
    s.colWidths = next
    markModified()
    repaint()
  }
  const autofitRows = (r1: number, r2: number): void => {
    if (!guardWritable()) return
    const sizes = new Map<number, number>()
    for (let r = Math.max(0, r1); r <= Math.min(sheet().rows - 1, r2); r++) {
      const h = grid.autofitRow(r)
      if (h !== rowHeightOf(r)) sizes.set(r, h)
    }
    if (!sizes.size) return
    pushUndo()
    const s = sheet()
    const next = { ...(s.rowHeights ?? {}) }
    for (const [r, h] of sizes) next[String(r)] = h
    s.rowHeights = next
    markModified()
    repaint()
  }

  /** 设置连续选定区的统一行高 / 列宽（px；与隐藏共用"尺寸即状态"的存储） */
  const setRowHeight = (r1: number, r2: number, h: number): void => {
    if (!guardWritable()) return
    const rows = sheet().rows
    const hh = Math.max(1, Math.min(2000, Math.round(h)))
    const targets: number[] = []
    for (let r = Math.max(0, r1); r <= Math.min(rows - 1, r2); r++) {
      if (rowHeightOf(r) !== hh) targets.push(r)
    }
    if (!targets.length) return
    pushUndo()
    const s = sheet()
    const next = { ...(s.rowHeights ?? {}) }
    for (const r of targets) next[String(r)] = hh
    s.rowHeights = next
    markModified()
    clampSel()
    repaint()
    refreshPanels()
  }
  const setColWidth = (c1: number, c2: number, w: number): void => {
    if (!guardWritable()) return
    const cols = sheet().cols
    const ww = Math.max(1, Math.min(2000, Math.round(w)))
    const targets: number[] = []
    for (let c = Math.max(0, c1); c <= Math.min(cols - 1, c2); c++) {
      if (colWidthOf(c) !== ww) targets.push(c)
    }
    if (!targets.length) return
    pushUndo()
    const s = sheet()
    const next = { ...(s.colWidths ?? {}) }
    for (const c of targets) next[String(c)] = ww
    s.colWidths = next
    markModified()
    clampSel()
    repaint()
    refreshPanels()
  }

  /** 源区是否为"单列等差数值序列"（1,2 → 拖出 3,4,5） */
  const numericStep = (s: SxlSheet, src: Selection): { base: number; step: number } | null => {
    const rows = src.r2 - src.r1 + 1
    if (src.c2 !== src.c1 || rows < 2) return null
    const vals: number[] = []
    for (let r = src.r1; r <= src.r2; r++) {
      const v = s.cells[cellKey(r, src.c1)]?.v
      if (typeof v !== 'number') return null
      vals.push(v)
    }
    const step = vals[1]! - vals[0]!
    for (let i = 1; i < vals.length; i++) {
      if (Math.abs(vals[i]! - vals[i - 1]! - step) > 1e-9) return null
    }
    return { base: vals[0]!, step }
  }

  /**
   * 把源区铺到（更大的）目标区：
   * - 内容按源区尺寸取模重复（拖 4 格填 12 格 = 重复 3 遍）；
   * - 公式引用按位移平移（拖拽后 =SUM(B2:B4) 会自动变成下一行对应的区域）；
   * - 源区是单列等值差数列时按等差延续（Excel 行为）；
   * - 目标格已有样式保留（避免拖拽填充意外洗掉格式）。
   */
  const performFill = (src: Selection, dst: Selection): void => {
    if (!guardWritable()) return
    const s = sheet()
    if (dst.r2 < src.r2 && dst.c2 < src.c2) return
    const srcRows = src.r2 - src.r1 + 1
    const srcCols = src.c2 - src.c1 + 1
    const seq = numericStep(s, src)
    pushUndo()
    for (let r = src.r1; r <= dst.r2; r++) {
      for (let c = src.c1; c <= dst.c2; c++) {
        if (r <= src.r2 && c <= src.c2) continue
        // 被合并覆盖的格跳过：拖过合并区不能写进不可见的格
        if (coveredBy.has(cellKey(r, c))) continue
        const key = cellKey(r, c)
        const target = s.cells[key]
        if (seq && srcCols === 1) {
          const idx = r - src.r1
          s.cells[key] = {
            v: Number((seq.base + seq.step * idx).toFixed(10)),
            ...(target?.s ? { s: target.s } : {}),
          }
          continue
        }
        const sr = src.r1 + ((r - src.r1) % srcRows)
        const sc = src.c1 + ((c - src.c1) % srcCols)
        const from = s.cells[cellKey(sr, sc)]
        if (!from) {
          delete s.cells[key]
          continue
        }
        const cell = cloneCell(from)!
        if (cell.f) cell.f = shiftFormulaRefs(cell.f, r - sr, c - sc)
        if (target?.s) cell.s = target.s
        s.cells[key] = cell
      }
    }
    markModified()
    evaluator.invalidate()
    repaint()
    refreshPanels()
  }

  /** Ctrl+D 向下填充 / Ctrl+R 向右填充（首行/首列 → 整个选区） */
  const fillDirection = (dir: 'down' | 'right'): void => {
    const n = norm(sel)
    if (dir === 'down' && n.r2 === n.r1) return
    if (dir === 'right' && n.c2 === n.c1) return
    const src: Selection =
      dir === 'down'
        ? { r1: n.r1, c1: n.c1, r2: n.r1, c2: n.c2 }
        : { r1: n.r1, c1: n.c1, r2: n.r2, c2: n.c1 }
    performFill(src, n)
  }

  /** 双击填充柄：向下填到"左侧相邻列最后一个连续非空行"（Excel 行为） */
  const fillHandleDoubleClick = (src: Selection): void => {
    const s = sheet()
    const col = src.c1
    let last = src.r2
    for (let r = src.r2 + 1; r < s.rows; r++) {
      const has = s.cells[cellKey(r, col)] || s.cells[cellKey(r, col - 1 >= 0 ? col - 1 : col)]
      if (!has) break
      last = r
    }
    if (last <= src.r2) return
    sel = { r1: src.r1, c1: src.c1, r2: last, c2: src.c2 }
    performFill(src, sel)
  }

  // ------------------------------------------------------------
  // 格式刷：一次性把源格样式刷到目标（刷完自动结束，Esc 取消）
  // ------------------------------------------------------------
  let brushStyle: SxlCellStyle | undefined
  let brushing = false
  const endBrush = (): void => {
    brushing = false
    brushStyle = undefined
    wrap.classList.remove('is-brushing')
  }
  const startBrush = (): void => {
    const a = activeCell ?? { r: sel.r1, c: sel.c1 }
    const cell = sheet().cells[cellKey(a.r, a.c)]
    brushStyle = cell?.s ? { ...cell.s } : undefined
    brushing = true
    wrap.classList.add('is-brushing')
  }
  const applyBrush = (range: Selection): void => {
    if (!guardWritable()) return
    const s = sheet()
    pushUndo()
    for (let r = range.r1; r <= range.r2; r++) {
      for (let c = range.c1; c <= range.c2; c++) {
        if (coveredBy.has(cellKey(r, c))) continue
        const key = cellKey(r, c)
        const cell: SxlCell = { ...(s.cells[key] ?? {}) }
        cell.s = brushStyle ? { ...brushStyle } : undefined
        if (cell.v === undefined && !cell.f && !cell.s) delete s.cells[key]
        else s.cells[key] = cell
      }
    }
    markModified()
    repaint()
    refreshPanels()
    endBrush()
  }

  // ------------------------------------------------------------
  // 指针交互：框选 / Ctrl 加选 / 表头拖拽改列宽行高 / 填充柄拖拽 / 格式刷落刷
  // ------------------------------------------------------------
  type DragMode = 'none' | 'select' | 'colresize' | 'rowresize' | 'fill'
  let dragMode: DragMode = 'none'
  let dragAnchor: { r: number; c: number } | null = null
  /** 坐标轴拖选进行中：'col' 从列标按下拖 / 'row' 从行号按下拖（沿轴扩选整列/整行） */
  let axisSelect: 'col' | 'row' | null = null
  let dragMoved = false

  // ---- 拖拽选区/填充时，指针靠近视口边缘自动滚动视野（Excel 式） ----
  const EDGE_SCROLL_ZONE = 48 // 距容器边缘多少 px 内触发自动滚动
  const EDGE_SCROLL_MAX = 26 // 每帧最大滚动量（px）
  let autoScrollRaf: number | null = null
  let lastClientX = 0
  let lastClientY = 0

  /**
   * 引用拾取（Excel 的「点单元格取引用」）：编辑公式（内容以 `=` 开头）时在网格上
   * 点 / 拖单元格，把 `A1` 或 `A1:B3` 插到输入框的插入点 —— 而不是提交编辑、
   * 也不是换个格子编辑。kind 决定插入单元格区间、整列（`A:A`）还是整行（`1:1`）。
   */
  let pickCtx: { kind: 'cell' | 'col' | 'row' } | null = null
  /** 正在输入公式的输入框（内联 textarea 优先，其次公式栏）；非公式编辑态返回 null */
  const formulaTarget = (): HTMLTextAreaElement | HTMLInputElement | null => {
    if (ctx.editing && ctx.editing.input.value.startsWith('=')) return ctx.editing.input
    if (ctx.fxEditing && ctx.fxInput!.value.startsWith('=')) return ctx.fxInput!
    return null
  }
  /** 当前选区 → 引用文本 */
  const refTextFor = (kind: 'cell' | 'col' | 'row'): string => {
    const n = norm(sel)
    if (kind === 'col') {
      // 列名：A1 记法去掉行号部分
      const a = rcToA1(0, n.c1).replace(/\d+/g, '')
      const b = rcToA1(0, n.c2).replace(/\d+/g, '')
      return a === b ? `${a}:${a}` : `${a}:${b}`
    }
    if (kind === 'row') {
      return n.r1 === n.r2 ? `${n.r1 + 1}:${n.r1 + 1}` : `${n.r1 + 1}:${n.r2 + 1}`
    }
    const a = rcToA1(n.r1, n.c1)
    const b = rcToA1(n.r2, n.c2)
    return a === b ? a : `${a}:${b}`
  }
  /**
   * 把引用插到插入点，并**覆盖紧邻在前的那个引用 token**：
   * 刚点完 A1 再点 B2 是"改引用"，而不是拼成 `A1B2`（Excel point 模式的手感）。
   */
  const insertRefAtCaret = (input: HTMLTextAreaElement | HTMLInputElement, ref: string): void => {
    const start = input.selectionStart ?? input.value.length
    const end = input.selectionEnd ?? start
    // 纯字符串规则在 sheet-model 里（带单测）：替换选区 / 覆盖紧邻引用 / 光标位置
    const { value, caret } = insertRefIntoFormula(input.value, start, end, ref)
    input.value = value
    input.setSelectionRange(caret, caret)
    // 内联编辑时公式栏是它的镜像：插入后同步，否则两边显示不一致
    if (input === ctx.editing?.input && !ctx.fxEditing) ctx.fxInput!.value = value
  }
  /** 进入引用拾取：保住输入框焦点（blur 会提交编辑）、不把焦点交给画布 */
  const beginPick = (kind: 'cell' | 'col' | 'row', ev: MouseEvent): void => {
    const target = formulaTarget()
    if (!target) return
    pickCtx = { kind }
    dragMoved = false
    dragMode = 'select'
    startAutoScroll(ev.clientX, ev.clientY)
    target.focus()
    ev.preventDefault()
    setCursor(FILL_CURSOR)
  }
  /** 填充柄拖拽：源区（拖拽期间选区随之长大，松手时按源区铺开） */
  let fillSource: Selection | null = null
  let resizeCtx: {
    kind: 'col' | 'row'
    index: number
    start: number
    orig: number
    /** 尺寸作用目标：被拖行列在整行/整列选区内时为选区全部行列（批量调节），否则只有自身 */
    targets: number[]
  } | null = null
  let resizeDirty = false

  /**
   * 拖拽改尺寸的作用目标：被拖的行列落在「整行/整列选区」内（点击/拖选坐标轴得到）
   * 时，批量作用于选区内全部行列（Excel 同款手感）；否则只作用自身。
   * 选区里的隐藏行列（尺寸 0）也会被设成新尺寸 —— 即批量调节会带出隐藏行列，Excel 同口径。
   */
  const resizeTargets = (kind: 'col' | 'row', index: number): number[] => {
    const s = sheet()
    const n = norm(sel)
    const coversFullAxis =
      kind === 'col'
        ? n.r1 === 0 && n.r2 >= s.rows - 1 && index >= n.c1 && index <= n.c2
        : n.c1 === 0 && n.c2 >= s.cols - 1 && index >= n.r1 && index <= n.r2
    if (!coversFullAxis) return [index]
    const from = kind === 'col' ? n.c1 : n.r1
    const to = kind === 'col' ? n.c2 : n.r2
    const out: number[] = []
    for (let i = from; i <= to; i++) out.push(i)
    return out
  }

  const setCursor = (v: string): void => {
    scrollEl.style.cursor = v
  }

  /** 边缘自动滚动速度：越界越远越快，封顶 EDGE_SCROLL_MAX */
  const edgeScrollSpeed = (dist: number): number =>
    Math.min(EDGE_SCROLL_MAX, Math.max(0, Math.ceil(dist / 3)))

  /**
   * 自动滚动循环：拖拽选区/填充时，指针进入容器边缘触发区（或越出容器）持续
   * 滚动视野，让选区能延伸到当前视口之外（Excel 式边缘滚动）。
   * 拖拽结束（dragMode 离开 select/fill）时自停。
   */
  const tickAutoScroll = (): void => {
    if (dragMode !== 'select' && dragMode !== 'fill') {
      autoScrollRaf = null
      return
    }
    const rect = scrollEl.getBoundingClientRect()
    let dx = 0
    let dy = 0
    if (lastClientX < rect.left + EDGE_SCROLL_ZONE) {
      dx = -edgeScrollSpeed(rect.left + EDGE_SCROLL_ZONE - lastClientX)
    } else if (lastClientX > rect.right - EDGE_SCROLL_ZONE) {
      dx = edgeScrollSpeed(lastClientX - (rect.right - EDGE_SCROLL_ZONE))
    }
    if (lastClientY < rect.top + EDGE_SCROLL_ZONE) {
      dy = -edgeScrollSpeed(rect.top + EDGE_SCROLL_ZONE - lastClientY)
    } else if (lastClientY > rect.bottom - EDGE_SCROLL_ZONE) {
      dy = edgeScrollSpeed(lastClientY - (rect.bottom - EDGE_SCROLL_ZONE))
    }
    if (dx !== 0 || dy !== 0) {
      scrollEl.scrollLeft += dx
      scrollEl.scrollTop += dy
    }
    autoScrollRaf = requestAnimationFrame(tickAutoScroll)
  }

  /** 进入拖拽时启动自动滚动（记录起点并起循环） */
  const startAutoScroll = (x: number, y: number): void => {
    lastClientX = x
    lastClientY = y
    if (autoScrollRaf === null) autoScrollRaf = requestAnimationFrame(tickAutoScroll)
  }

  /** 停止自动滚动（松手 / 销毁时调用） */
  const stopAutoScroll = (): void => {
    if (autoScrollRaf !== null) {
      cancelAnimationFrame(autoScrollRaf)
      autoScrollRaf = null
    }
  }

  /** 拖拽期间持续记录指针位置（指针可越出容器，须在 window 上监听） */
  const onDragMove = (e: MouseEvent): void => {
    if (dragMode !== 'select' && dragMode !== 'fill') return
    lastClientX = e.clientX
    lastClientY = e.clientY
  }
  window.addEventListener('mousemove', onDragMove)

  /** 拖拽改尺寸：只有真正产生变化才入撤销栈（按下即入栈会污染撤销、并误标脏） */
  const resizePushUndoOnce = (): void => {
    if (resizeDirty) return
    resizeDirty = true
    pushUndo()
  }

  // ---- 拖拽调列宽/行高时的数值提示气泡（Excel 式，跟随指针） ----
  let sizeTip: HTMLDivElement | null = null
  const showSizeTip = (e: MouseEvent, text: string): void => {
    if (!sizeTip) {
      sizeTip = document.createElement('div')
      sizeTip.style.cssText =
        'position:fixed;z-index:9999;pointer-events:none;white-space:nowrap;display:none;' +
        'padding:2px 8px;border-radius:6px;font-size:12px;line-height:18px;' +
        'background:var(--md-sys-color-inverse-surface,#323232);' +
        'color:var(--md-sys-color-inverse-on-surface,#fff);' +
        'box-shadow:var(--scloud-shadow-sm)'
      document.body.appendChild(sizeTip)
    }
    sizeTip.textContent = text
    sizeTip.style.display = 'block'
    // 指针右下偏移；贴近视口右/下边缘时往回收，避免溢出屏幕
    sizeTip.style.left = `${Math.min(e.clientX + 12, window.innerWidth - 110)}px`
    sizeTip.style.top = `${Math.min(e.clientY + 14, window.innerHeight - 30)}px`
  }
  const hideSizeTip = (): void => {
    if (sizeTip) sizeTip.style.display = 'none'
  }

  scrollEl.addEventListener('mousedown', (e) => {
    // 只处理左键：右键交给 contextmenu 弹菜单（改不改选区由菜单决定），
    // 否则多选后一按右键就被这里清成单格
    if (e.button !== 0) return
    const hit = grid.hitTest(e.clientX, e.clientY)
    if (!hit) return
    const s = sheet()

    if (hit.zone === 'corner') {
      extra = []
      anchor = { r: 0, c: 0 }
      sel = { r1: 0, c1: 0, r2: s.rows - 1, c2: s.cols - 1 }
      activeCell = { r: 0, c: 0 }
      refreshPanels()
      repaint()
      grid.canvas.focus()
      return
    }
    // 保护门禁：受保护时禁止拖拽改行高列宽与拖填充柄（选择 / 复制 / 滚动仍可用）
    if (
      sheet().protected &&
      (hit.zone === 'colresize' || hit.zone === 'rowresize' || hit.zone === 'fill')
    ) {
      guardWritable()
      e.preventDefault()
      return
    }
    // 列宽 / 行高拖拽（表头分隔线热区）；目标集合按下时确定（整列/整行选区 → 批量）
    if (hit.zone === 'colresize') {
      resizeCtx = {
        kind: 'col',
        index: hit.c,
        start: toLogical(e.clientX),
        orig: colWidthOf(hit.c),
        targets: resizeTargets('col', hit.c),
      }
      resizeDirty = false
      dragMode = 'colresize'
      e.preventDefault()
      return
    }
    if (hit.zone === 'rowresize') {
      resizeCtx = {
        kind: 'row',
        index: hit.r,
        start: toLogical(e.clientY),
        orig: rowHeightOf(hit.r),
        targets: resizeTargets('row', hit.r),
      }
      resizeDirty = false
      dragMode = 'rowresize'
      e.preventDefault()
      return
    }
    // 填充柄
    if (hit.zone === 'fill') {
      dragMode = 'fill'
      fillSource = norm(sel)
      startAutoScroll(e.clientX, e.clientY)
      e.preventDefault()
      return
    }
    // 列头筛选漏斗：开面板（活动单元格落到该列的表头行，探测"当前区域"时有依据）
    if (hit.zone === 'filter') {
      const fr = filterRange(sheet().autoFilter)
      activeCell = { r: fr ? fr.r1 : 0, c: hit.c }
      sel = { r1: activeCell.r, c1: hit.c, r2: activeCell.r, c2: hit.c }
      extra = []
      refreshPanels()
      repaint()
      ctx.openFilterPanel(grid.canvas, hit.c)
      e.preventDefault()
      return
    }
    if (hit.zone === 'colhead') {
      extra = []
      anchor = { r: 0, c: hit.c }
      // 编辑公式时点列头 = 拾取整列引用（A:A；横向拖可扩成 A:C）
      if (formulaTarget()) {
        sel = norm({ r1: 0, c1: hit.c, r2: s.rows - 1, c2: hit.c })
        dragAnchor = { r: 0, c: hit.c }
        beginPick('col', e)
        refreshPanels()
        repaint()
        return
      }
      sel = e.shiftKey ? { ...sel, c2: hit.c } : { r1: 0, c1: hit.c, r2: s.rows - 1, c2: hit.c }
      sel = norm(sel)
      activeCell = { r: Math.max(sel.r1, anchor.r), c: hit.c }
      // 非 shift 按下拖动 = 沿列标轴扩选整列（Excel 式）；shift 保持点击扩选语义
      if (!e.shiftKey) {
        axisSelect = 'col'
        dragAnchor = { r: 0, c: hit.c }
        dragMode = 'select'
        startAutoScroll(e.clientX, e.clientY)
      }
      refreshPanels()
      repaint()
      grid.canvas.focus()
      return
    }
    if (hit.zone === 'rowhead') {
      extra = []
      anchor = { r: hit.r, c: 0 }
      // 编辑公式时点行头 = 拾取整行引用（1:1；纵向拖可扩成 1:3）
      if (formulaTarget()) {
        sel = norm({ r1: hit.r, c1: 0, r2: hit.r, c2: s.cols - 1 })
        dragAnchor = { r: hit.r, c: 0 }
        beginPick('row', e)
        refreshPanels()
        repaint()
        return
      }
      sel = e.shiftKey ? { ...sel, r2: hit.r } : { r1: hit.r, c1: 0, r2: hit.r, c2: s.cols - 1 }
      sel = norm(sel)
      activeCell = { r: hit.r, c: Math.max(sel.c1, anchor.c) }
      if (!e.shiftKey) {
        axisSelect = 'row'
        dragAnchor = { r: hit.r, c: 0 }
        dragMode = 'select'
        startAutoScroll(e.clientX, e.clientY)
      }
      refreshPanels()
      repaint()
      grid.canvas.focus()
      return
    }

    // 编辑公式时点单元格 = 拾取引用（Excel 的 point 模式），不提交编辑
    if (formulaTarget()) {
      const a = anchorOf(hit.r, hit.c)
      extra = []
      dragAnchor = { r: a.r, c: a.c }
      anchor = { r: a.r, c: a.c }
      sel = { r1: a.r, c1: a.c, r2: a.r, c2: a.c }
      beginPick('cell', e)
      refreshPanels()
      repaint()
      return
    }

    ctx.commitEdit()
    dragAnchor = { r: hit.r, c: hit.c }
    dragMoved = false
    dragMode = 'select'
    startAutoScroll(e.clientX, e.clientY)
    if (e.ctrlKey || e.metaKey) {
      // Ctrl 加选：当前选区并入附加选区，新开一块继续（再点一次可取消该块）
      const prev = norm(sel)
      const dupIdx = extra.findIndex(
        (x) => x.r1 === prev.r1 && x.c1 === prev.c1 && x.r2 === prev.r2 && x.c2 === prev.c2,
      )
      if (dupIdx >= 0) extra = extra.filter((_, i) => i !== dupIdx)
      else extra = [...extra, prev]
      const a = anchorOf(hit.r, hit.c)
      anchor = { r: a.r, c: a.c }
      sel = { r1: a.r, c1: a.c, r2: a.r, c2: a.c }
    } else if (!e.shiftKey) {
      extra = []
      const a = anchorOf(hit.r, hit.c)
      anchor = { r: a.r, c: a.c }
      sel = { r1: a.r, c1: a.c, r2: a.r, c2: a.c }
    }
    // Shift 按下时**不能**重置 anchor：扩选矩形由旧锚点 + 新光标决定，
    // 一旦跟着重置，Shift+click 只会得到单格选区（统计/批量/Ctrl+D 全废）
    activeCell = { r: hit.r, c: hit.c }
    refreshPanels()
    repaint()
    grid.canvas.focus()
  })

  scrollEl.addEventListener('mousemove', (e) => {
    if (dragMode === 'colresize' && resizeCtx) {
      // 死区 2px：双击表头分隔线做自适应时手抖 1px 不该先改一次列宽
      const delta = toLogical(e.clientX) - resizeCtx.start
      // 数值提示死区内也跟随显示（按住未动也有反馈）；批量时提示的是统一后的新宽度
      showSizeTip(e, t('office.sheetColWidthTip', { n: Math.max(24, Math.round(resizeCtx.orig + delta)) }))
      if (Math.abs(delta) < 2) return
      const w = Math.max(24, Math.round(resizeCtx.orig + delta))
      if (w !== colWidthOf(resizeCtx.index)) {
        resizePushUndoOnce()
        const s = sheet()
        const next = { ...(s.colWidths ?? {}) }
        for (const c of resizeCtx.targets) next[String(c)] = w
        s.colWidths = next
        markModified()
        repaint()
      }
      return
    }
    if (dragMode === 'rowresize' && resizeCtx) {
      const delta = toLogical(e.clientY) - resizeCtx.start
      showSizeTip(e, t('office.sheetRowHeightTip', { n: Math.max(18, Math.round(resizeCtx.orig + delta)) }))
      if (Math.abs(delta) < 2) return
      const h = Math.max(18, Math.round(resizeCtx.orig + delta))
      if (h !== rowHeightOf(resizeCtx.index)) {
        resizePushUndoOnce()
        const s = sheet()
        const next = { ...(s.rowHeights ?? {}) }
        for (const r of resizeCtx.targets) next[String(r)] = h
        s.rowHeights = next
        markModified()
        repaint()
      }
      return
    }
    if (dragMode === 'fill') {
      const hit = grid.hitTest(e.clientX, e.clientY)
      if (!hit) return
      const src = fillSource ?? norm(sel)
      // 拖拽期间让选区跟着长大 = 天然的填充预览（松手时按源区铺开）
      const next = norm({
        r1: src.r1,
        c1: src.c1,
        r2: Math.max(src.r2, hit.r),
        c2: Math.max(src.c2, hit.c),
      })
      if (next.r2 !== sel.r2 || next.c2 !== sel.c2) {
        sel = next
        repaint()
      }
      return
    }
    // 拾取引用时内联编辑框仍然开着（editing 非空），选区要能跟着拖
    if (dragMode === 'select' && dragAnchor && (!ctx.editing || pickCtx)) {
      const hit = grid.hitTest(e.clientX, e.clientY)
      if (!hit) return
      // 坐标轴拖选：沿行号/列标轴扩选整行/整列（Excel 式）。拖到对侧轴上时
      // 保持上一次范围不动（hit.c / hit.r 在对侧轴上无意义）。
      if (axisSelect) {
        const s2 = sheet()
        const next =
          axisSelect === 'col'
            ? hit.zone === 'rowhead'
              ? null
              : norm({ r1: 0, c1: dragAnchor.c, r2: s2.rows - 1, c2: hit.c })
            : hit.zone === 'colhead'
              ? null
              : norm({ r1: dragAnchor.r, c1: 0, r2: hit.r, c2: s2.cols - 1 })
        if (!next) return
        if (next.r1 === sel.r1 && next.c1 === sel.c1 && next.r2 === sel.r2 && next.c2 === sel.c2) return
        dragMoved = true
        sel = next
        activeCell = axisSelect === 'col' ? { r: 0, c: hit.c } : { r: hit.r, c: 0 }
        refreshPanels()
        repaint()
        return
      }
      // 拾取时允许拖过列头 / 行头得到 A:C / 3:5；否则只认单元格
      const wantZone = pickCtx?.kind === 'col' ? 'colhead' : pickCtx?.kind === 'row' ? 'rowhead' : 'cell'
      if (hit.zone !== wantZone) return
      const s2 = sheet()
      const next =
        wantZone === 'colhead'
          ? norm({ r1: 0, c1: dragAnchor.c, r2: s2.rows - 1, c2: hit.c })
          : wantZone === 'rowhead'
            ? norm({ r1: dragAnchor.r, c1: 0, r2: hit.r, c2: s2.cols - 1 })
            : norm({ r1: dragAnchor.r, c1: dragAnchor.c, r2: hit.r, c2: hit.c })
      if (next.r1 === sel.r1 && next.c1 === sel.c1 && next.r2 === sel.r2 && next.c2 === sel.c2) return
      dragMoved = true
      sel = next
      // 拾取时活动格保持在正在编辑的那一格（名称框不跟着拾取范围乱跳）
      if (!pickCtx) activeCell = { r: hit.r, c: hit.c }
      refreshPanels()
      repaint()
      return
    }
    // 空闲：按命中区给光标反馈（列宽 / 行高 / 填充柄 / 格式刷）
    const hover = grid.hitTest(e.clientX, e.clientY)
    setCursor(
      !hover
        ? 'default'
        : hover.zone === 'colresize'
          ? 'col-resize'
          : hover.zone === 'rowresize'
            ? 'row-resize'
            : hover.zone === 'fill'
              ? FILL_CURSOR
              : hover.zone === 'filter'
                ? 'pointer'
                : brushing
                  ? 'copy'
                  : 'default',
    )
  })

  const onMouseUpGlobal = (): void => {
    if (pickCtx) {
      // 拾取结束：把 A1 / A1:B3 / A:A / 1:1 插到公式的插入点，焦点还给输入框
      const kind = pickCtx.kind
      pickCtx = null
      const target = formulaTarget()
      if (target) {
        target.focus()
        insertRefAtCaret(target, refTextFor(kind))
      }
      setCursor('default')
      // 抑制紧跟着的 click：否则它会再走一遍 setSelection，把活动格挪到拾取的格子
      // （dragMoved 由下面的统一清理复位）
      dragMoved = true
      refreshPanels()
    } else if (dragMode === 'fill' && fillSource) {
      const dst = norm(sel)
      performFill(fillSource, dst)
      fillSource = null
    }
    dragMode = 'none'
    stopAutoScroll()
    dragAnchor = null
    resizeCtx = null
    resizeDirty = false
    axisSelect = null
    hideSizeTip()
    setTimeout(() => {
      dragMoved = false
    }, 0)
  }
  window.addEventListener('mouseup', onMouseUpGlobal)

  scrollEl.addEventListener('click', (e) => {
    if (dragMoved) return
    const hit = grid.hitTest(e.clientX, e.clientY)
    if (!hit || hit.zone !== 'cell') return
    if (brushing) {
      // 格式刷落刷：点一格刷一格（有附加选区时一次刷完所有选区）
      for (const range of allRanges()) applyBrush(range)
      return
    }
    // Ctrl 加选已在 mousedown 里处理（含附加选区并入），这里不能再走 setSelection
    // ——它会清空 extra
    if (e.ctrlKey || e.metaKey) {
      refreshPanels()
      return
    }
    setSelection(hit.r, hit.c, e.shiftKey)
  })

  scrollEl.addEventListener('dblclick', (e) => {
    const hit = grid.hitTest(e.clientX, e.clientY)
    if (!hit) return
    if (hit.zone === 'fill') {
      fillHandleDoubleClick(norm(sel))
      return
    }
    // 双击表头分隔线 = 自适应列宽 / 行高（Excel 同款）
    if (hit.zone === 'colresize') {
      autofitCols(hit.c, hit.c)
      grid.canvas.focus()
      return
    }
    if (hit.zone === 'rowresize') {
      autofitRows(hit.r, hit.r)
      grid.canvas.focus()
      return
    }
    if (hit.zone !== 'cell') return
    const a = anchorOf(hit.r, hit.c)
    anchor = { r: a.r, c: a.c }
    sel = { r1: a.r, c1: a.c, r2: a.r, c2: a.c }
    repaint()
    ctx.startEdit()
  })
  /**
   * 右键菜单（单元格 / 行头 / 列头）——用项目统一的定位菜单。
   * 菜单项复用工具栏的同一批动作，并作用在"右键选中的单元格"上（右键即选中）。
   * 实际监听在 ctx 构造后挂载（见文件末尾 installSheetContextMenu 之后）。
   */

  // ---- 键盘 ----
  scrollEl.addEventListener('keydown', (e) => {
    if (ctx.editing) return
    const nav: Record<string, [number, number]> = {
      ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1],
    }
    if (e.key in nav) {
      e.preventDefault()
      const [dr, dc] = nav[e.key]!
      moveSel(dr, dc, e.shiftKey)
    } else if (e.key === 'Tab') {
      e.preventDefault()
      moveSel(0, e.shiftKey ? -1 : 1)
    } else if (e.key === 'Enter' || e.key === 'F2') {
      e.preventDefault()
      ctx.startEdit()
    } else if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault()
      clearSelection()
    } else if (e.key === 'Escape') {
      // 格式刷进行中：Esc 取消（与单元格编辑的 Esc 一致）
      if (brushing) {
        e.preventDefault()
        endBrush()
      }
    } else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault()
      ctx.startEdit(e.key)
    }
  })
  const onWinKey = (e: KeyboardEvent): void => {
    // 归属判断用 ownsKeyboardFocus（焦点须真在本窗口内）：只看 .focused 时
    // 点过桌面 / 状态栏搜索框后按键仍会被表格吃掉（Delete 删单元格、Ctrl+C 抢复制）
    if (!ownsKeyboardFocus(container) || destroyed) return
    if (ctx.editing) return
    // 名称框 / 公式栏 / 工作表重命名输入中：让位给原生编辑键
    if (inFormField(e.target)) return
    // 复制 / 剪切 / 粘贴：inFormField 已挡掉名称框 / 公式栏 / 重命名输入（那里交给
    // 浏览器原生编辑键），其余场景一律响应。此前还额外要求 activeElement === 画布，
    // 导致点过工具栏、关掉右键菜单后焦点落在 body 上时 Ctrl+C 静默失效 ——
    // 内存快照一直是空的，"选择性粘贴"的三个选项随之全部无反应。
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'c') {
      e.preventDefault()
      ctx.copySel()
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'x') {
      e.preventDefault()
      ctx.cutSel()
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'v') {
      e.preventDefault()
      ctx.pasteFromClipboard()
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
      if (e.shiftKey) redo()
      else undo()
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') {
      redo()
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'd') {
      // Ctrl+D 向下填充
      e.preventDefault()
      fillDirection('down')
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'r') {
      // Ctrl+R 向右填充（顺手挡掉浏览器刷新）
      e.preventDefault()
      fillDirection('right')
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
      // Ctrl+A 全选（表单输入框内走浏览器原生全选，不拦截）
      e.preventDefault()
      ctx.selectAll()
    }
  }
  window.addEventListener('keydown', onWinKey)

  // Ctrl+F 必须在**捕获阶段**拦截：app-shell 在 document 冒泡阶段也监听 Ctrl+F
  // （打开全局搜索弹层）。放行的话查找条与全局搜索会同时打开（与 swd 同款处理）。
  // 归属判断必须看键盘焦点（ownsKeyboardFocus）：点状态栏搜索框 / 桌面空白处时
  // 窗口并不会失焦，只看窗口 class 会把本该给全局搜索的 Ctrl+F 抢进表格。
  const onFindKey = (e: KeyboardEvent): void => {
    if (destroyed) return
    if (!((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f')) return
    if (!ownsKeyboardFocus(container)) return
    e.preventDefault()
    e.stopPropagation()
    findBar.open()
  }
  window.addEventListener('keydown', onFindKey, true)

  scrollEl.addEventListener('paste', (e) => {
    // 网格内原生粘贴的兜底入口（Ctrl+V 未被键盘拦截时）：与菜单粘贴同一条链路，
    // 不能直接 pasteAt 纯文本 —— 那会绕过内存快照，样式全部丢失。
    // 焦点在内联编辑框 / 公式栏等输入控件里时交还原生粘贴。
    const ce = e as ClipboardEvent
    const tag = (ce.target as HTMLElement | null)?.tagName
    if (tag === 'TEXTAREA' || tag === 'INPUT') return
    const cd = ce.clipboardData
    ce.preventDefault()
    ctx.pasteFromEventData(cd?.getData('text/plain') ?? '', cd?.getData('text/html') ?? null)
  })

  // ---- 工作表 tabs（切换 / 新建 / 重命名 / 删除 / 拖拽调序） ----
  let renamingIdx: number | null = null
  /** 工作表名去重：base / base2 / base3…（删除后再新建、复制同名都会撞名） */

  // ---- 结构操作（行列增删 / 移动 / 合并 / 排序 / 冻结） ----
  /** 结构变更后统一收尾：重算合并映射、夹取选区、重算公式、重绘 */
  const afterStructure = (): void => {
    rebuildMerges()
    clampSel()
    evaluator.invalidate()
    // 行列增删/移动会改条件列号与筛选隐藏行记录（模型侧已平移），这里把隐藏行重算一遍
    ctx.reapplyFilter()
    markModified()
    repaint()
    refreshPanels()
  }

  const insertRow = (below: boolean, count = 1): void => {
    if (!guardWritable()) return
    const n = norm(sel)
    const maxRows = limits.sheetMaxRows
    if (sheet().rows >= maxRows) return
    const maxAdd = maxRows - sheet().rows
    if (maxAdd <= 0) return
    const c = Math.max(1, Math.min(maxAdd, Math.floor(count) || 1))
    pushUndo()
    insertRows(sheet(), below ? n.r2 + 1 : n.r1, c)
    afterStructure()
  }
  const insertCol = (right: boolean, count = 1): void => {
    if (!guardWritable()) return
    const n = norm(sel)
    const maxCols = limits.sheetMaxCols
    if (sheet().cols >= maxCols) return
    const maxAdd = maxCols - sheet().cols
    if (maxAdd <= 0) return
    const c = Math.max(1, Math.min(maxAdd, Math.floor(count) || 1))
    pushUndo()
    insertCols(sheet(), right ? n.c2 + 1 : n.c1, c)
    afterStructure()
  }
  const removeRow = (): void => {
    if (!guardWritable()) return
    const n = norm(sel)
    if (sheet().rows - (n.r2 - n.r1 + 1) < 1) return
    pushUndo()
    deleteRows(sheet(), n.r1, n.r2 - n.r1 + 1)
    afterStructure()
  }
  const removeCol = (): void => {
    if (!guardWritable()) return
    const n = norm(sel)
    if (sheet().cols - (n.c2 - n.c1 + 1) < 1) return
    pushUndo()
    deleteCols(sheet(), n.c1, n.c2 - n.c1 + 1)
    afterStructure()
  }
  /** 移动选区 delta 行（正=下移、负=上移；delta 可为任意整数） */
  const shiftRow = (delta: number): void => {
    if (delta === 0) return
    if (!guardWritable()) return
    const n = norm(sel)
    const count = n.r2 - n.r1 + 1
    const to = n.r1 + delta
    if (to < 0 || to + count - 1 >= sheet().rows) return
    pushUndo()
    // 拆成 |delta| 次单步换位；每步按移动方向从"前端"开始，避免覆盖
    const step = delta < 0 ? -1 : 1
    for (let k = 0; k < Math.abs(delta); k++) {
      const base = n.r1 + step * k
      if (step < 0) {
        for (let i = 0; i < count; i++) moveRow(sheet(), base + i, base + i - 1)
      } else {
        for (let i = count - 1; i >= 0; i--) moveRow(sheet(), base + i, base + i + 1)
      }
    }
    sel = { r1: n.r1 + delta, c1: n.c1, r2: n.r2 + delta, c2: n.c2 }
    anchor = { r: sel.r1, c: sel.c1 }
    activeCell = { r: sel.r1, c: sel.c1 }
    afterStructure()
  }
  /** 移动选区 delta 列（正=右移、负=左移；delta 可为任意整数） */
  const shiftCol = (delta: number): void => {
    if (delta === 0) return
    if (!guardWritable()) return
    const n = norm(sel)
    const count = n.c2 - n.c1 + 1
    const to = n.c1 + delta
    if (to < 0 || to + count - 1 >= sheet().cols) return
    pushUndo()
    const step = delta < 0 ? -1 : 1
    for (let k = 0; k < Math.abs(delta); k++) {
      const base = n.c1 + step * k
      if (step < 0) {
        for (let i = 0; i < count; i++) moveCol(sheet(), base + i, base + i - 1)
      } else {
        for (let i = count - 1; i >= 0; i--) moveCol(sheet(), base + i, base + i + 1)
      }
    }
    sel = { r1: n.r1, c1: n.c1 + delta, r2: n.r2, c2: n.c2 + delta }
    anchor = { r: sel.r1, c: sel.c1 }
    activeCell = { r: sel.r1, c: sel.c1 }
    afterStructure()
  }
  /** 选区是否与任何合并区相交（用于取消合并的禁用态与排序拦截） */
  const rangeTouchesMerge = (n: Selection): boolean => {
    for (let r = n.r1; r <= n.r2; r++) {
      for (let c = n.c1; c <= n.c2; c++) {
        if (mergeOf.has(cellKey(r, c)) || coveredBy.has(cellKey(r, c))) return true
      }
    }
    return false
  }
  const mergeSelection = (): void => {
    if (!guardWritable()) return
    const n = norm(sel)
    if (n.r1 === n.r2 && n.c1 === n.c2) {
      toast({ message: t('office.sheetMergeNeedRange'), type: 'error' })
      return
    }
    // 完全相同的合并已存在 → 空操作不入撤销栈、不标脏
    const exist = mergeOf.get(cellKey(n.r1, n.c1))
    if (exist && exist.rs === n.r2 - n.r1 + 1 && exist.cs === n.c2 - n.c1 + 1) return
    pushUndo()
    mergeRange(sheet(), n.r1, n.c1, n.r2, n.c2)
    evaluator.invalidate()
    afterStructure()
  }
  const unmergeSelection = (): void => {
    if (!guardWritable()) return
    const n = norm(sel)
    if (!rangeTouchesMerge(n)) return
    pushUndo()
    unmergeRange(sheet(), n.r1, n.c1, n.r2, n.c2)
    afterStructure()
  }
  const sortSelection = (dir: 'asc' | 'desc'): void => {
    if (!guardWritable()) return
    const n = norm(sel)
    if (n.r2 === n.r1) return // 单行选区排序无意义
    // 排序不重映射合并区：会让合并区与内容错位，直接拒绝（Excel 同样拒绝）
    if (rangeTouchesMerge(n)) {
      toast({ message: t('office.sheetSortMergeBlocked'), type: 'error' })
      return
    }
    pushUndo()
    sortRows(sheet(), n.r1, n.c1, n.r2, n.c2, dir)
    afterStructure()
  }
  const setFreeze = (f: { rows: number; cols: number } | null): void => {
    pushUndo()
    const s = sheet()
    if (f && (f.rows > 0 || f.cols > 0)) s.freeze = { rows: f.rows, cols: f.cols }
    else delete s.freeze
    afterStructure()
  }

  // ---- 样式工具栏（作用于选区；数据模型直改） ----
  /**
   * 样式作用于**全部选区**（含 Ctrl 加选的附加块）。
   * preview=true 用于悬停预览：不进撤销栈、不算脏（用完即还原）。
   */
  const applyStyle = (patch: Partial<SxlCellStyle> | null, preview = false): void => {
    if (!guardWritable()) return
    const s = sheet()
    if (!preview) pushUndo()
    for (const n of allRanges()) {
      for (let r = n.r1; r <= n.r2; r++) {
        for (let c = n.c1; c <= n.c2; c++) {
          if (coveredBy.has(cellKey(r, c))) continue
          const key = cellKey(r, c)
          if (patch === null) {
            const cell = s.cells[key]
            if (cell) delete cell.s
            continue
          }
          const cell: SxlCell = { ...(s.cells[key] ?? {}) }
          const merged: SxlCellStyle = { ...(cell.s ?? {}) }
          for (const [k, v] of Object.entries(patch)) {
            if (v === undefined) delete merged[k as keyof SxlCellStyle]
            else merged[k as keyof SxlCellStyle] = v as never
          }
          cell.s = Object.keys(merged).length ? merged : undefined
          s.cells[key] = cell
        }
      }
    }
    // 预览态不改脏标记：还原后内容与打开菜单前一致
    if (!preview) markModified()
    evaluator.invalidate()
    repaint()
    refreshPanels()
  }

  /**
   * 边框：给选区套边框（无 / 所有 / 外侧 / 粗匣 / 单边），可带线型/颜色。
   * preview=true 用于菜单悬停预览：不进撤销栈、不算脏（由 revertBorderPreview 还原）。
   */
  const applyBorder = (
    kind:
      | 'outside'
      | 'all'
      | 'bottom'
      | 'none'
      | 'thickBox'
      | 'top'
      | 'left'
      | 'right',
    style?: SxlBorderStyle,
    color?: string,
    preview = false,
  ): void => {
    if (!guardWritable()) return
    const s = sheet()
    if (!preview) pushUndo()
    // 粗匣框线 = 外边框 + 粗线（线型跟随菜单当前选择时以 thick 为准）
    const effKind = kind === 'thickBox' ? 'outside' : kind
    const effStyle = kind === 'thickBox' ? 'thick' : style
    for (const n of allRanges()) {
      for (let r = n.r1; r <= n.r2; r++) {
        for (let c = n.c1; c <= n.c2; c++) {
          if (coveredBy.has(cellKey(r, c))) continue
          const key = cellKey(r, c)
          const cell: SxlCell = { ...(s.cells[key] ?? {}) }
          const cur: SxlCellBorder = { ...(cell.s?.border ?? {}) }
          if (effKind === 'none') {
            delete cur.top
            delete cur.right
            delete cur.bottom
            delete cur.left
            // 四条边都没了 → 一并清掉线型/颜色，避免残留孤儿样式
            if (!cur.top && !cur.right && !cur.bottom && !cur.left) {
              delete cur.style
              delete cur.color
            }
          } else {
            if (effKind === 'all') {
              cur.top = cur.right = cur.bottom = cur.left = true
            } else if (effKind === 'outside') {
              // 外边框：仅选区外圈四条边，内部不画
              if (r === n.r1) cur.top = true
              if (r === n.r2) cur.bottom = true
              if (c === n.c1) cur.left = true
              if (c === n.c2) cur.right = true
            } else if (effKind === 'top') {
              cur.top = true
            } else if (effKind === 'bottom') {
              cur.bottom = true
            } else if (effKind === 'left') {
              cur.left = true
            } else {
              cur.right = true
            }
            // 本次操作的线型/颜色（缺省保留已有值）
            if (effStyle) cur.style = effStyle
            if (color) cur.color = color
          }
          const merged: SxlCellStyle = { ...(cell.s ?? {}) }
          if (Object.keys(cur).length) merged.border = cur
          else delete merged.border
          cell.s = Object.keys(merged).length ? merged : undefined
          s.cells[key] = cell
        }
      }
    }
    // 预览态不改脏标记：还原后内容与打开菜单前一致
    if (!preview) markModified()
    repaint()
    refreshPanels()
  }

  /** 边框悬停预览快照：选区内每个单元格的 border 深拷贝（undefined = 原本没有边框） */
  let borderSnap: Map<string, SxlCellBorder | undefined> | null = null

  /** 开始边框预览：记录选区现有边框 */
  const beginBorderPreview = (): void => {
    const s = sheet()
    const snap = new Map<string, SxlCellBorder | undefined>()
    for (const n of allRanges()) {
      for (let r = n.r1; r <= n.r2; r++) {
        for (let c = n.c1; c <= n.c2; c++) {
          const key = cellKey(r, c)
          if (snap.has(key)) continue
          const b = s.cells[key]?.s?.border
          snap.set(key, b ? { ...b } : undefined)
        }
      }
    }
    borderSnap = snap
  }

  /** 结束边框预览：把选区边框原样写回（预览期间不进撤销栈） */
  const revertBorderPreview = (): void => {
    const snap = borderSnap
    if (!snap) return
    borderSnap = null
    const s = sheet()
    for (const [key, b] of snap) {
      const cell: SxlCell = { ...(s.cells[key] ?? {}) }
      const merged: SxlCellStyle = { ...(cell.s ?? {}) }
      if (b) merged.border = { ...b }
      else delete merged.border
      cell.s = Object.keys(merged).length ? merged : undefined
      // 预览可能凭空创建了空单元格（原本没内容也没样式）→ 还原时删掉
      if (Object.values(cell).some((v) => v !== undefined)) s.cells[key] = cell
      else delete s.cells[key]
    }
    evaluator.invalidate()
    repaint()
    refreshPanels()
  }

  const anchorStyle = (): SxlCellStyle | undefined =>
    sheet().cells[cellKey(norm(sel).r1, norm(sel).c1)]?.s
  const toggleStyle = (k: 'bold' | 'italic' | 'underline'): void =>
    applyStyle({ [k]: !anchorStyle()?.[k] } as Partial<SxlCellStyle>)
  /** 预览还原：把给定样式键还原到打开菜单前的值（原先没有的键传 undefined 删除） */
  const revertStyle = (orig: SxlCellStyle, keys: (keyof SxlCellStyle)[]): void => {
    const patch: Record<string, unknown> = {}
    for (const k of keys) patch[k] = orig[k] ?? undefined
    applyStyle(patch as Partial<SxlCellStyle>, true)
  }

  // ---- 多值功能：下拉菜单（可选值可见 + 悬停预览） ----
  /** 对齐：左 / 中 / 右，按钮图标反映当前值 */

  // ---- 协作保存：模型 → 打包 sxl → 直接回写主后端（office 服务无保存责任） ----
  /** 连续失败次数：失败后指数退避，避免 4s 一次地空转重试打后端 */
  let collabSaveFailures = 0
  const nextCollabRetryDelay = (): number => {
    collabSaveFailures += 1
    return Math.min(4000 * 2 ** Math.min(collabSaveFailures - 1, 3), 30_000)
  }
  const saveCollab = async (): Promise<void> => {
    // 只读闸口放在这里（而不只在 save()）：销毁流程会直接调用本函数
    if (readOnly || !collab) return
    if (destroyed) return
    if (saving) {
      // 在途保存期间到达的远端 update 或手动保存请求：不能丢调度 ——
      // 打包 + PUT 可能超过去抖周期，直接 return 会让这批改动无人接续保存
      saveAgain = true
      return
    }
    saving = true
    const seq = dirtySeq
    try {
      ctx.commitEdit()
      ctx.commitFx()
      doc.active = sheetIdx
      // 提交编辑（commitEdit / commitFx）本身也会置脏，故在提交之后取基准
      const blob = await buildOfficeContainer(manifest, doc as unknown as Record<string, unknown>, new Map())
      const result = await filesApi.putBinary(path, blob, baseUpdatedAt)
      baseUpdatedAt = result.updatedAt || baseUpdatedAt
      // 同步刷新"房间内容 ↔ 容器版本"标记，避免下次加入时被误判为陈旧
      if (baseUpdatedAt) collab.markSeedSaved(baseUpdatedAt)
      collabSaveFailures = 0
      if (dirtySeq === seq) {
        setClean()
      } else {
        // 写回期间又有编辑（本地或远端）：保留脏态并补跑一轮
        saveAgain = true
      }
      // 协作保存成功也要给反馈：原先只有失败才提示，导致协作模式下用户完全
      // 看不到"已保存"（手动 save() 那条路径走不到 —— save() 在协作态直接转
      // 发到本函数）。反馈同样打在窗口标题栏中央，与单机保存口径一致。
      if (!destroyed) showTitlebarHint(container, t('editor.saveSuccess'), 'success')
    } catch (err) {
      if (isStaleBaseError(err)) {
        // 3005 冲突 / 4006 缺基准：都要先刷新基准再重试。4006 落在通用分支时会
        // 退避到 30s 一次且永不重取基准 → 本次会话该文档再也保存不了。
        if (await refreshWriteBase(path, (updatedAt) => { baseUpdatedAt = updatedAt })) {
          scheduleCollabSave(800) // 各端内容同源，尽快补一次即可
        } else {
          showTitlebarHint(container, t('office.collabSaveFailed'), 'error')
          scheduleCollabSave(nextCollabRetryDelay())
        }
      } else {
        showTitlebarHint(container, t('office.collabSaveFailed'), 'error')
        scheduleCollabSave(nextCollabRetryDelay()) // 退避重试，不能静默丢
      }
    } finally {
      saving = false
      // 在途期间到达的 update / 保存请求：补跑一轮。失败过则沿用退避节奏，
      // 避免失败后立刻重打后端
      if (saveAgain && !readOnly && !destroyed && collab) {
        saveAgain = false
        scheduleCollabSave(collabSaveFailures > 0 ? nextCollabRetryDelay() : 0)
      }
    }
  }

  // 去抖 4s + 持续编辑 15s 强制落盘（与 swd / spt 同一调度器）
  const collabSaveScheduler = createCollabSaveScheduler({
    run: () => saveCollab(),
    isEnabled: () => !!collab && !destroyed && !readOnly,
  })
  scheduleCollabSave = (delayMs?: number): void => {
    collabSaveScheduler.schedule(delayMs)
  }

  // ---- 保存（协作：自动保存 + 冲突重试；单机：乐观锁手动保存） ----
  // 缺基准（4006）补跑的保险丝：刷新成功却仍 4006 说明问题不在基准，
  // 再补跑只会变成"保存 → 补跑 → 保存"的无限递归
  let missingBaseRetried = false
  const save = async (): Promise<void> => {
    if (readOnly) return // viewer 无写权限，任何保存入口都不应触发写请求
    if (destroyed) return
    if (collab) return saveCollab()
    if (saving) {
      // 在途保存期间再按 Ctrl+S：不静默丢弃，等这一轮结束后补跑
      saveAgain = true
      return
    }
    saving = true
    try {
    ctx.commitEdit()
    ctx.commitFx()
      doc.active = sheetIdx
      // 提交编辑（commitEdit / commitFx）本身也会置脏，故在提交之后取基准
      const seq = dirtySeq
      const blob = await buildOfficeContainer(manifest, doc as unknown as Record<string, unknown>, new Map())
      const result = await filesApi.putBinary(path, blob, baseUpdatedAt)
      baseUpdatedAt = result.updatedAt || baseUpdatedAt
      missingBaseRetried = false
      if (dirtySeq === seq) {
        setClean()
      } else {
        // 写回期间又有编辑：保留脏态并补存一次，否则用户不再操作就永久丢这批改动
        scheduleCatchUpSave()
      }
      // 保存反馈打在窗口标题栏中央（不走全局 toast）
      showTitlebarHint(container, t('editor.saveSuccess'), 'success')
    } catch (err) {
      if (err instanceof ApiError && err.code === ERR_CODE_FILE_CONFLICT) {
        // 冲突后必须刷新乐观锁基准，否则此后每次保存都再次冲突。
        // 注意这里**不能清脏**：内容并未写回，清脏等于让用户的改动失去保存入口
        try {
          baseUpdatedAt = (await filesApi.properties(path)).updatedAt
          showTitlebarHint(container, t('editor.saveConflictRetry'), 'error')
        } catch {
          showTitlebarHint(container, t('editor.saveConflict'), 'error')
        }
      } else if (err instanceof ApiError && err.code === ERR_CODE_MISSING_WRITE_BASE) {
        // 缺基准（4006）：刷新基准后补跑一次（finally 接住 saveAgain 重跑 save）。
        // 刷新不成功才提示失败并保留脏态，避免用户以为内容已落盘。
        if (!missingBaseRetried && await refreshWriteBase(path, (updatedAt) => { baseUpdatedAt = updatedAt })) {
          missingBaseRetried = true
          saveAgain = true
        } else {
          showTitlebarHint(container, t('editor.saveFailed'), 'error')
        }
      } else {
          showTitlebarHint(container, t('editor.saveFailed'), 'error')
      }
    } finally {
      saving = false
      if (saveAgain && !destroyed) {
        saveAgain = false
        void save()
      }
    }
  }

  // ---- 保存按钮 + 快捷键（多窗口并存：快捷键仅活跃窗口响应） ----
  // 保存按钮由宿主持有（各编辑器复用同一个按钮），必须在这里接线 ——
  // 此前 sxl 只绑了 Ctrl+S，工具栏"保存"点了没反应
  const onSaveClick = (): void => {
    void save()
  }
  saveBtn.addEventListener('click', onSaveClick)

  const onKey = (e: KeyboardEvent): void => {
    if (!ownsKeyboardFocus(container) || destroyed) return
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      e.preventDefault()
      void save()
    }
  }
  window.addEventListener('keydown', onKey)

  // ---- 缩放（渲染层缩放：并入 dpr 做矢量重绘，文字不糊） ----
  const zoomCtrl = createZoomControl({
    kind: 'sxl',
    onChange: (z) => {
      zoom = z
      grid.setZoom(z)
      // 缩放改变了滚动范围与 canvas 的 CSS 偏移 → 重新对齐一次
      syncScroll()
      repaint()
    },
    fitWidth: () => {
      const vw = scrollEl.clientWidth
      const total = grid.totalWidth
      if (vw <= HEAD_COL_W || total <= HEAD_COL_W) return null
      return Math.max(0.25, Math.min(1, (vw - HEAD_COL_W) / (total - HEAD_COL_W)))
    },
  })

  /**
   * 键鼠缩放：Ctrl/Cmd + 滚轮（以指针为锚点）、Ctrl/Cmd + 加号 / 减号 / 0。
   * 滚轮锚点换算：滚动量是 CSS px、指针偏移也是 CSS px，所以放大 k 倍时
   * 新滚动量 = (旧滚动量 + 指针偏移) × k − 指针偏移 —— 指针下的格子保持不动。
   * （swd / spt 走同一套 bindZoomShortcuts，行为一致）
   */
  const unbindZoom = bindZoomShortcuts(scrollEl, zoomCtrl, {
    onWheelZoom: (next, prev, e) => {
      const rect = scrollEl.getBoundingClientRect()
      const dx = e.clientX - rect.left
      const dy = e.clientY - rect.top
      const k = next / prev
      scrollEl.scrollLeft = (scrollEl.scrollLeft + dx) * k - dx
      scrollEl.scrollTop = (scrollEl.scrollTop + dy) * k - dy
    },
  })

  // ---- 底部状态栏（工作表 tabs + 选区统计 + 缩放） ----
  wrap.appendChild(createOfficeStatusbar({ main: tabs, stats: statsEl, zoomEl: zoomCtrl.el }))

  // ---- 共享上下文：抽出子系统的桥（筛选已抽，其余块后续抽出） ----
  // 被 let 重赋值的状态一律用 getter 透传，避免上下文捕获到旧引用。
  const ctx: SheetEditorCtx = {
    container, scrollEl, wrap, grid, saveBtn,
    doc,
    sheet,
    get sheetIdx() { return sheetIdx },
    set sheetIdx(v) { sheetIdx = v },
    get evaluator() { return evaluator },
    set evaluator(v) { evaluator = v },
    get sel() { return sel },
    set sel(v) { sel = v },
    get extra() { return extra },
    set extra(v) { extra = v },
    get anchor() { return anchor },
    set anchor(v) { anchor = v },
    get activeCell() { return activeCell },
    set activeCell(v) { activeCell = v },
    get editing() { return editing },
    set editing(v) { editing = v },
    get modified() { return modified },
    get saving() { return saving },
    get destroyed() { return destroyed },
    get zoom() { return zoom },
    fxEditing: false,
    coveredBy, mergeOf,
    get filterUiState() { return filterUiState },
    set filterUiState(v) { filterUiState = v },
    get brushStyle() { return brushStyle },
    get brushing() { return brushing },
    get renamingIdx() { return renamingIdx },
    set renamingIdx(v) { renamingIdx = v },
    markModified, clampSel, repaint, refreshPanels, pushUndo, rowHeightOf, colWidthOf, toCss,
    guardWritable,
    rebuildMerges,
    // 内联编辑器（installInlineEditor 挂回）
    startEdit: () => {},
    commitEdit: () => {},
    cancelEdit: () => {},
    discardEditor: () => {},
    syncEditOverlay: () => {},
    // 右键菜单依赖的核心能力（仍在本函数内，先接线；抽离对应块时由 install 覆盖）
    setSelection, clearSelection, selectAll,
    // 剪贴板（installSheetClipboard 挂回）
    copySel: () => {},
    cutSel: () => {},
    pasteAt: () => {},
    pasteFromClipboard: () => {},
    pasteFromEventData: () => {},
    pasteSpecial: () => {},
    applyStyle, anchorStyle, applyBorder, beginBorderPreview, revertBorderPreview,
    mergeSelection, unmergeSelection, sortSelection,
    insertRow, insertCol, shiftRow, shiftCol, removeRow, removeCol,
    autofitRows, autofitCols, setRowHidden, setColHidden, setRowHeight, setColWidth,
    rangeHasHiddenRow, rangeHasHiddenCol, setFreeze, rangeTouchesMerge, norm,
    undo, redo, toggleStyle, startBrush, revertStyle,
    anchorOf, moveSel, applyRawToCell,
    syncFmtHandler: null,
    // 筛选子系统对外能力（installFilterSheet 挂回）
    refreshFilterUiState: () => {},
    applyFilterHiddenRows: () => {},
    recomputeFilter: () => {},
    detectFilterRange: () => null,
    applyFilterCriteria: () => {},
    clearAllCriteria: () => {},
    removeFilter: () => {},
    reapplyFilter: () => {},
    setGridSheet: () => {},
    hasFilterCriteria: () => false,
    openFilterPanel: () => {},
    // 状态栏统计（installSheetStats 挂回）
    refreshStats: () => {},
    // 公式栏（installFormulaBar 挂回）
    refreshFormulaBar: () => {},
    commitFx: () => {},
    syncFxButtons: () => {},
    // 工作表管理（installSheetTabs 挂回）
    uniqueSheetName: () => '',
    switchSheet: () => {},
    duplicateSheet: () => {},
    deleteSheet: () => {},
    renderTabs: () => {},
    setSheetColor: () => {},
    setSheetHidden: () => {},
    setSheetProtected: () => {},
    // 右键菜单（installSheetContextMenu 挂回）
    openSheetContextMenu: () => {},
  }
  installFilterSheet(ctx)
  installSheetContextMenu(ctx)
  installSheetTabs(ctx, tabs)
  const toolbarHandle = installToolbar(ctx, toolbar, path)
  installFormulaBar(ctx, formula)
  installSheetStats(ctx, statsEl)
  installSheetClipboard(ctx)
  installInlineEditor(ctx)
  // ---- 查找替换（Ctrl+F；与 swd 的查找条同一套样式） ----
  const findBar = installSheetFind(ctx, wrap, scrollEl)
  ctx.syncFxButtons()
  refreshPanels()
  ctx.renderTabs()
  scrollEl.addEventListener('contextmenu', ctx.openSheetContextMenu)

  // 打开就带筛选的文件（导入 xlsx 或已保存过条件）：列头漏斗要立刻显示
  ctx.refreshFilterUiState()
  // 应用上次记住的缩放偏好（createZoomControl 不会主动回调）
  zoom = zoomCtrl.get()
  grid.setZoom(zoom)
  syncScroll()
  repaint()

  // ---- 协作：远端模型 → 覆盖本地模型并整表重绘 ----
  // 必须在全部 install 之后注册：回调里要用到 ctx 上挂回的能力。
  let collabStatus: OfficeCollabStatus | null = null
  if (collab) {
    collabStatus = installOfficeCollabStatus({
      provider: collab.provider,
      onStatusChange: (cb) => collab.onStatusChange(cb),
      saveBtn,
      toolbar,
      readOnly,
      isModified: () => modified,
      isConnected: () => collabConnected,
      setConnected: (connected) => {
        collabConnected = connected
      },
      onPeersChange: (peers) => onCollaboratorsChange?.(peers),
    })
    collab.onRemoteChange((remote) => {
      if (destroyed) return
      // 选区随内容语义变化（合并区、行列数都可能不同）→ 夹紧而不是保留
      doc.sheets = remote.sheets
      sheetIdx = Math.max(0, Math.min(sheetIdx, doc.sheets.length - 1))
      evaluator = createSheetEvaluator(doc, doc.sheets[sheetIdx]!)
      // 撤销栈快照持有旧表对象（按引用定位），远端替换后已失效 → 清空，
      // 否则撤销会把"已经不存在的表"写回去
      undoStack.length = 0
      redoStack.length = 0
      rebuildMerges()
      clampSel()
      grid.setSheet(sheet())
      repaint()
      refreshPanels()
      ctx.refreshFilterUiState()
      ctx.renderTabs()
      // 远端内容不是本地改动：重建发布基线，避免下次发布把同一内容再写一遍
      collab.prime(remote)
    })
    // ---- 单元格级存在：监听远端 awareness，重建 remotePresence 并重绘 ----
    const aw = collab.provider.awareness
    const rebuildPresence = (): void => {
      if (destroyed) return
      remotePresence.length = 0
      const selfId = aw.clientID
      aw.getStates().forEach((state, id) => {
        if (id === selfId) return // 永不包含自己
        const cellState = (state as { cell?: { r: number; c: number; sel?: GridRect; editing?: boolean } }).cell
        const userState = (state as { user?: { name?: string; color?: string } }).user
        if (!cellState || !userState) return
        remotePresence.push({
          r: cellState.r,
          c: cellState.c,
          sel: cellState.sel ?? { r1: cellState.r, c1: cellState.c, r2: cellState.r, c2: cellState.c },
          editing: !!cellState.editing,
          name: userState.name ?? '匿名',
          color: userState.color ?? '#888',
        })
      })
      repaint()
    }
    aw.on('change', rebuildPresence)
    // 立即上报一次本地状态，让对端尽快看到我们
    publishPresence()
    // 卸载时解绑，避免泄漏
    onDestroyHooks.push(() => aw.off('change', rebuildPresence))
  } else {
    // 单机模式：清空标题栏协作者头像
    onCollaboratorsChange?.([])
  }

  return {
    destroy(): void {
      // 协作模式尽力做最终保存（异步，不阻塞卸载）
      if (collab && modified && !readOnly) {
        collabSaveScheduler.dispose()
        void saveCollab()
      } else {
        collabSaveScheduler.dispose()
      }
      destroyed = true
      for (const hook of onDestroyHooks) hook()
      if (presenceTimer) {
        clearTimeout(presenceTimer)
        presenceTimer = null
      }
      if (publishTimer) {
        clearTimeout(publishTimer)
        publishTimer = null
      }
      if (catchUpTimer) {
        clearTimeout(catchUpTimer)
        catchUpTimer = null
      }
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('keydown', onWinKey)
      window.removeEventListener('keydown', onFindKey, true)
      findBar.dispose()
      // 保存按钮由宿主持有（各编辑器复用同一按钮）→ 必须解绑，否则卸载后仍能触发保存
      saveBtn.removeEventListener('click', onSaveClick)
      window.removeEventListener('mouseup', onMouseUpGlobal)
      window.removeEventListener('mousemove', onDragMove)
      stopAutoScroll()
      unbindZoom()
      ro.disconnect()
      toolbarHandle.destroy()
      ctx.discardEditor()
      collabStatus?.dispose()
      // 显式清空本地 awareness，让对端立即看到自己离开（不等 WS 关闭往返）
      collab?.provider.awareness.setLocalState(null)
      // 协作模式隐藏了保存按钮（自动保存）→ 卸载时还原，避免宿主复用该按钮时缺失
      if (collab) saveBtn.style.display = ''
      collab?.destroy()
    },
    isDirty(): boolean {
      return !destroyed && modified
    },
    save,
  }
}
