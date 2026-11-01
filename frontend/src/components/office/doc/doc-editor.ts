/**
 * swd 文档编辑器 — 宿主编排：协作启动、容器初始化、ProseMirror 实例、保存与销毁。
 *
 * 两种运行模式（挂载时自动判定）：
 * - 协作模式：POST /files/collab-session 取票据 → 下载容器填充本地 Y.Doc →
 *   直连 office 服务 WS（纯中继，不解析文档格式）。保存也在客户端：
 *   Y.Doc 变更去抖打包 swd 回写主后端（与单机同一保存管线），服务端崩溃
 *   只丢一个去抖窗口的增量。保存按钮隐藏（自动保存），Ctrl+S 立即保存，
 *   工具栏显示在线人数；undo/redo 走 yUndoPlugin。
 * - 单机模式：下载 .swd 容器 → 本地编辑 → 保存重建容器 PUT /files/binary
 *   （乐观锁 baseUpdatedAt）。
 *
 * 资产显示（两种模式统一）：文档内 image 节点的 src 恒为 'assets/<名>' 或外部
 * URL；渲染由 image nodeView 解析——查资产表生成 objectURL（缓存）。插入图片
 * 即写入资产表（单机内存 Map / 协作 Y.Map），保存只写回文档引用的资产
 * （删除图片即清理）；协作模式资产随 Yjs 同步、随自动保存打包。
 *
 * 子模块拆分（与 sheet 编辑器同款架构）：
 * - doc-find：查找替换插件与查找条
 * - doc-table：表格命令（手写精简版，不引入 prosemirror-tables）
 * - doc-assets：图片资产（JSON 遍历 / nodeView / 插图）
 * - doc-format：块属性 / mark 读写助手
 * - doc-toolbar：工具栏 + 多值菜单 + 右键菜单
 * - doc-collab-status：协作在线状态与掉线兜底
 * - office-save：doc / slide 共用的资产缓存与单机保存编排
 */
import { EditorState, Plugin, TextSelection, type Transaction } from 'prosemirror-state'
import { EditorView } from 'prosemirror-view'
import { history, undo as pmUndo, redo as pmRedo } from 'prosemirror-history'
import { toggleMark, baseKeymap } from 'prosemirror-commands'
import { keymap } from 'prosemirror-keymap'
import * as Y from 'yjs'
import {
  ySyncPlugin,
  ySyncPluginKey,
  yCursorPlugin,
  yUndoPlugin,
  yUndoPluginKey,
  yDocToProsemirrorJSON,
  yXmlFragmentToProseMirrorRootNode,
} from 'y-prosemirror'

import 'prosemirror-view/style/prosemirror.css'
import { ownsKeyboardFocus } from '@/components/window-manager'
import { createCompactIconBtn } from '@/components/md'
import { filesApi } from '@/lib/api/files'
import { basename } from '@/lib/path'
import { t } from '@/stores/i18n-store'
import { toast } from '@/components/ui'
import { showTitlebarHint } from '@/components/titlebar-hint'
import { ApiError } from '@/types/api'

import { buildOfficeContainer, readOfficeContainer } from '@/lib/office/container'
import { swdSchema, type PMJSON } from '@/lib/office/schema'
import { tableColResizePlugin } from './doc-table-resize'
import { OFFICE_CONVERTER_VERSION, type OfficeContainerData, type OfficeManifest } from '@/lib/office/types'
import {
  normalizePage,
  pagePixelMargins,
  pagePixelSize,
  type SwdPageSettings,
} from '@/lib/office/page-model'
import { centerAnchor, columnGap, columnWidth, scrollForAnchor, stripWidth } from '@/lib/office/strip-layout'
import { applyElementZoom, bindZoomShortcuts, createOfficeStatusbar, createZoomControl } from '../zoom-control'
import { startCollab } from '../collab'
import { createCollabSaveScheduler } from '../collab-autosave'
import { installOfficeCollabStatus, type OfficeCollabStatus } from '../collab-status'
import {
  ERR_CODE_FILE_TOO_LARGE,
  createAssetURLResolver,
  isStaleBaseError,
  refreshWriteBase,
  saveOfficeContent,
} from '../office-save'
import { findPlugin, installDocFind } from './doc-find'
import { createImageNodeView, forEachImageSrc } from './doc-assets'
import { isTextBlock } from './doc-format'
import { installDocToolbar } from './doc-toolbar'

/** swd 编辑器句柄：宿主页面通过它接线脏检查 / 保存 / 清理 */
export interface OfficeDocEditorHandle {
  destroy(): void
  isDirty(): boolean
  save(): Promise<void>
}

export interface OfficeDocEditorOptions {
  /** 编辑区容器（编辑器自身接管其内容） */
  container: HTMLElement
  /** 页面工具栏（格式按钮插入到保存按钮之前） */
  toolbar: HTMLElement
  saveBtn: HTMLElement
  /** 文件路径 */
  path: string
  /** 脏状态变化（宿主负责启用/禁用保存按钮） */
  onSaveStateChange: (dirty: boolean) => void
  /** 协作在线者变化（已排除自己）：宿主用于在窗口标题栏显示实时编辑者头像 */
  onCollaboratorsChange?: (peers: { name: string; color?: string }[]) => void
}

/**
 * 挂载 swd 文档编辑器。加载失败时抛错（由调用方渲染兜底占位）。
 */
export async function mountOfficeDocEditor(
  opts: OfficeDocEditorOptions,
): Promise<OfficeDocEditorHandle> {
  const { container, toolbar, path, saveBtn, onSaveStateChange } = opts

  // ---- 协作优先：票据 + 直连 office 服务（失败自动回退单机） ----
  const collabResult = await startCollab(path)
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

  // ---- 容器初始化：单机在此下载解析；协作已在 startCollab 完成（随 handle 带回） ----
  let manifest: OfficeManifest | null = null
  const assets = new Map<string, Blob>()
  let baseUpdatedAt: string | undefined
  let initialDocJSON: PMJSON = { type: 'doc', content: [] }
  if (!collab) {
    // 自研 MIME 走 /preview 会被判为"office 不支持预览"返回 JSON——
    // 原始字节一律走 /files/download（原样流，支持分片）
    const { blob } = await filesApi.download(path)
    const data = await blob.arrayBuffer()
    const parsed: OfficeContainerData = await readOfficeContainer(data)
    manifest = {
      ...parsed.manifest,
      title: parsed.manifest.title || basename(path),
      converterVersion: OFFICE_CONVERTER_VERSION,
    }
    for (const [name, blob] of parsed.assets) assets.set(name, blob)
    initialDocJSON = parsed.content as unknown as PMJSON
    try {
      baseUpdatedAt = (await filesApi.properties(path)).updatedAt
    } catch {
      // 查询失败 → 无乐观锁基准，后端跳过冲突检测
    }
  } else {
    manifest = collab.manifest
    baseUpdatedAt = collab.baseUpdatedAt
  }

  // ---- 编辑区 ----
  container.innerHTML = ''
  // 外壳：横向主体（导航窗格 + 内容区）+ 固定底部状态栏（缩放常驻）
  const shell = document.createElement('div')
  shell.className = 'scloud-office-shell'
  const bodyRow = document.createElement('div')
  bodyRow.className = 'scloud-swd-body'
  // 导航窗格（标题大纲）：默认隐藏，由工具栏按钮开合
  const navPane = document.createElement('div')
  navPane.className = 'scloud-swd-navpane'
  navPane.style.display = 'none'
  const contentWrap = document.createElement('div')
  contentWrap.className = 'scloud-swd-wrap'
  const editHost = document.createElement('div')
  editHost.className = 'scloud-swd-editor'
  contentWrap.appendChild(editHost)
  bodyRow.append(navPane, contentWrap)
  shell.appendChild(bodyRow)
  container.appendChild(shell)

  let modified = false
  let saving = false
  let destroyed = false
  /**
   * 脏版本号：每次 markModified 自增。保存开始时记录，写回成功后只有"版本未变"
   * 才允许清脏 —— 否则 `await putBinary` 在途期间的编辑会被静默标记为已保存
   * （保存按钮被禁用 + isDirty 变 false，关窗守卫失效）→ 慢网络下丢字。
   */
  let dirtySeq = 0
  /** 在途保存期间又收到保存请求 → 本轮结束后补跑（协作 / 单机共用） */
  let saveAgain = false
  /** 补存定时器（保存期间到达的编辑 / 远端 update 需要有人接续打包） */
  let catchUpTimer: ReturnType<typeof setTimeout> | null = null
  /** 协作连接是否在线（单机恒 false；掉线时保留保存按钮供手动兜底） */
  let collabConnected = !!collab

  const markModified = (): void => {
    dirtySeq++
    if (!modified) {
      modified = true
      // 协作模式自动保存（保存按钮隐藏）；单机 / 协作掉线时由用户手动保存
      if (!collab || !collabConnected) saveBtn.removeAttribute('disabled')
    }
    onSaveStateChange(true)
  }

  let view: EditorView | null = null
  /** 查找计数刷新（findBar 初始化后赋值；dispatch 在文档变化时调用） */
  let refreshFindCount: (() => void) | null = null

  /** 选区 / 文档变化后同步工具栏按钮状态（工具栏构建后赋值） */
  let syncFmtHandler: (() => void) | null = null
  /** 状态栏字数 / 段落统计刷新（状态栏构建后赋值） */
  let docStatsRef: (() => void) | null = null
  /** 导航窗格 / 多页视图刷新钩子（功能构建后赋值，dispatch 中按需调用） */
  let navRefresh: (() => void) | null = null
  let navOpen = false
  const dispatch = (tr: Transaction): void => {
    if (!view) return
    // 只读（viewer）：只拦截"会改动文档"的事务，且必须是 y-prosemirror 的远端
    // 同步事务（isChangeOrigin:true）才放行；用户输入 / 工具栏 / 右键 / 替换的写事务
    // 一律丢弃，避免产生"本地幻影编辑"。
    // 注意必须用 tr.docChanged 作前提：查找高亮/跳转（findPluginKey meta）、选区、
    // 光标等事务不改变文档，若一并拦截会让只读下的查找功能失效。
    if (readOnly && tr.docChanged) {
      const syncMeta = tr.getMeta(ySyncPluginKey) as { isChangeOrigin?: boolean } | undefined
      if (!syncMeta?.isChangeOrigin) return
    }
    view.updateState(view.state.apply(tr))
    syncFmtHandler?.()
    // 预览事务（addToHistory:false）是悬停临时态，不算用户改动、不计脏
    if (tr.docChanged && tr.getMeta('addToHistory') !== false) {
      // 只读会话里唯一能改动文档的就是远端同步事务（别人的编辑）：
      // 记脏会让 viewer 的保存按钮被使能、关闭时误弹"未保存"
      if (!readOnly) markModified()
      // 插件已按新文档重算 matches，这里刷新 UI 计数
      refreshFindCount?.()
      // 文档变化 → 导航窗格同步刷新（并排分页由 CSS 多栏自动重排，无需 JS 参与）
      navRefresh?.()
    }
  }

  // ---- 资产显示：nodeView 把 'assets/<名>' 解析为 objectURL（缓存；与 slide 共用实现） ----
  /** 资产名 → Blob（两种模式共用；来源在闭包内按模式取） */
  const getAssetBlob = (name: string): Blob | null => {
    if (collab) {
      const u8 = collab.assets.get(name)
      return u8 ? new Blob([u8.slice().buffer as ArrayBuffer]) : null
    }
    return assets.get(name) ?? null
  }
  const assetResolver = createAssetURLResolver(getAssetBlob)
  const assetURL = (src: string): string | null => assetResolver.resolve(src)

  /**
   * 资产尚未就绪的图片 nodeView 同步回调。
   * 协作下 image 节点常先于资产（Y.Map）到达，需要资产到位后补渲染。
   */
  const pendingImageSyncs = new Set<() => void>()

  // 协作模式：资产 Y.Map 变化 → 失效缓存并补齐待渲染的图片
  const onCollabAssetsChange = (event: Y.YMapEvent<Uint8Array>): void => {
    for (const key of event.keysChanged) assetResolver.release(key)
    // 注意：不能用 view.updateState(view.state) 触发重渲染——ProseMirror 只在
    // doc 变化时重建 nodeView，传入同一个 state 对象是空操作，图片会一直空白。
    // 这里直接重跑登记过的 nodeView 同步（各自按新缓存取 objectURL）。
    setTimeout(() => {
      if (destroyed) return
      for (const fn of [...pendingImageSyncs]) fn()
    }, 30)
  }
  collab?.assets.observe(onCollabAssetsChange)

  // ---- EditorState / plugins（按模式组装） ----
  const plugins: Plugin[] = []
  let undo = (): void => {}
  let redo = (): void => {}

  if (collab) {
    const yUndo = yUndoPlugin()
    plugins.push(
      ySyncPlugin(collab.fragment),
      yCursorPlugin(collab.provider.awareness),
      yUndo,
    )
    undo = () => {
      const st = yUndoPluginKey.getState(view!.state)
      st?.undoManager.undo()
    }
    redo = () => {
      const st = yUndoPluginKey.getState(view!.state)
      st?.undoManager.redo()
    }
  } else {
    plugins.push(history())
    undo = () => pmUndo(view!.state, view!.dispatch)
    redo = () => pmRedo(view!.state, view!.dispatch)
  }
  // 查找替换与表格列宽拖拽（两种模式共用）。
  // 列宽拖拽需要当前缩放：渲染宽度被 CSS zoom 放大，写回 colWidths 前要除回。
  // 用可变引用，缩放控件在其后创建再回填，避免提前引用 zoomCtrl。
  let docZoom = 1
  plugins.push(findPlugin, tableColResizePlugin({ getZoom: () => docZoom }))

  // 键绑定：baseKeymap 必不可少——缺失时 Ctrl+Z 会走浏览器原生 undo，
  // 直接改 DOM 而绕过 ProseMirror transaction（官方警告的 state/DOM 失同步）
  plugins.push(
    keymap({
      // keymap 处理器需返回 boolean（true = 已处理）：撤销/重做动作本身返回 void
      'Mod-z': () => { undo(); return true },
      'Mod-y': () => { redo(); return true },
      'Mod-Shift-z': () => { redo(); return true },
      'Mod-b': () => toggleMark(swdSchema.marks.bold)(view!.state, view!.dispatch),
      'Mod-i': () => toggleMark(swdSchema.marks.italic)(view!.state, view!.dispatch),
      'Mod-u': () => toggleMark(swdSchema.marks.underline)(view!.state, view!.dispatch),
    }),
    keymap(baseKeymap),
  )

  // 状态栏统计：走 view.update 而不是 dispatch —— 协作模式下远端改动不经过本地
  // dispatchTransaction，只有 update 才两者都覆盖
  plugins.push(
    new Plugin({
      view: () => ({
        update: (v, prev) => {
          // 只有文档内容真变了才重算（光标移动同样会触发 update，没必要每次遍历文档）
          if (v.state.doc !== prev.doc) {
            docStatsRef?.()
            // 多栏模式加内容不会改变 PM 的 border box（只是溢到下一栏），RO 不触发，
            // 栏数必须在这里重测，否则第 3 页起就没有白纸
            scheduleStripFit()
          }
        },
      }),
    }),
  )

  view = new EditorView(editHost, {
    state: EditorState.create({
      // 协作模式 doc 必须**直接由 Y fragment 构造**，不能用 createAndFill() 交给
      // ySyncPlugin 事后灌入：ySyncPlugin 的初始同步（_forceRerender）是在
      // `new EditorView()` 构造期间同步派发事务完成的，而本文件的 dispatch 首句是
      // `if (!view) return` —— view 此刻尚未赋值（要等构造函数返回），那条事务会被
      // 直接丢弃，doc 永远停在空段落 → 表现为"打开就是空白"。
      // 只有文档随后又收到新的 Y 变更才会被补上；静态文档重开时没有任何后续变更。
      // 预先按 Y 构造则初始状态就已正确，不依赖那条会被丢弃的事务。
      // 空房间（无任何节点）例外：schema 的 doc 是 `block+`，0 个子节点是不合法文档，
      // 此时仍用 createAndFill() 的单个空段落（后续收到的 Y 变更会正常灌入）。
      doc: collab
        ? collab.fragment.length > 0
          ? yXmlFragmentToProseMirrorRootNode(collab.fragment, swdSchema)
          : swdSchema.nodes.doc.createAndFill()!
        : swdSchema.nodeFromJSON(initialDocJSON),
      plugins,
    }),
    // 只读会话禁止直接输入（工具栏/右键/替换的写事务另由 dispatch 闸口拦截）
    editable: () => !readOnly,
    dispatchTransaction: dispatch,
    nodeViews: {
      image: createImageNodeView({ assetURL, pending: pendingImageSyncs }),
    },
  })

  // ---- 编辑态分页显示：主画布直接并排纸页（CSS 多栏，无开关） ----
  // 编辑器本体仍是单个连续 contenteditable（序列化 / 协作 / 导出 / 查找均不受影响），
  // 由 editHost 作为**多栏容器**按纸张宽度分栏：栏高 = 一页正文高（pageH 减去上下
  // 页边距），内容逐栏横向流到下一页。因此"多页并排"是布局的自然结果 ——
  // 不需要开关按钮，也不需要克隆 DOM 做只读概览。
  // 手动分页符用 `break-after: column` 表达（见 CSS），由浏览器在栏边界断开。
  // 相邻两页之间的灰色间隙(px)。双列模式页与页只靠这条缝 + 描边区分，28px 在
  // 50% 缩放下屏上仅 14px、1px 描边还会被抗锯齿抹掉，两页会读成一整条，故放宽到 40px。
  const PAGE_GAP = 40

  const readVarPx = (name: string, fb: number): number => {
    const raw = getComputedStyle(editHost).getPropertyValue(name).trim()
    const n = parseFloat(raw)
    return Number.isFinite(n) && n > 0 ? n : fb
  }

  // ---- 页面设置（纸张尺寸 / 方向 / 页边距 → 画布渲染尺寸） ----
  const applyPageCSS = (page: SwdPageSettings): void => {
    const { width, height } = pagePixelSize(page)
    const m = pagePixelMargins(page)
    // 挂在 contentWrap（画布滚动容器）而不是 editHost：页面尺寸要同时被多栏纸带
    // 自己与外层计算使用，挂在 contentWrap 上两者都拿得到；editHost 通过继承取到
    // 同样的值。
    contentWrap.style.setProperty('--swd-page-w', `${width}px`)
    contentWrap.style.setProperty('--swd-page-h', `${height}px`)
    contentWrap.style.setProperty('--swd-pad-top', `${m.top}px`)
    contentWrap.style.setProperty('--swd-pad-right', `${m.right}px`)
    contentWrap.style.setProperty('--swd-pad-bottom', `${m.bottom}px`)
    contentWrap.style.setProperty('--swd-pad-left', `${m.left}px`)
    applyColumnVars() // 纸张尺寸 / 方向 / 页边距变化 → 纸带与栏宽同步
  }

  /** 双列视图：并排 2 页（关闭时纸带只有 1 页宽，文档仍真实分页、横向滚动） */
  let twoColumn = false
  /** 可视页数（1 = 单页，2 = 双列） */
  const visiblePages = (): number => (twoColumn ? 2 : 1)
  /** 纸带布局尺寸（未缩放）：缩放补偿与"适应宽度"都要用，随页面设置/双列变化 */
  let stripLayoutW = 794
  let stripLayoutH = 1123

  /**
   * 把纸带几何写进 editHost 的 CSS 变量，并切布局模式。
   *
   * 两种模式（data-view）：
   * - `page`（默认，单页）：容器**不分栏**，内容连续向下流；页边界由 rebuildPages
   *   实测内容高度后绘制页带。CSS 多栏只能横向分页，纵向"一页接一页"只能画出来。
   * - `columns`（双列）：真实 CSS 分栏，页并排，宽度外的页横向溢出。
   *
   * 多栏几何（editHost 的 border-box 就是整条纸带，x=0 为纸带左边缘）：
   * - 第 k 页白纸占 [k*(pageW+G), k*(pageW+G)+pageW]（G = 页面可见间隙）
   * - 每页正文宽 colW = pageW - padL - padR，正文比白纸左右各内缩一个页边距
   * - 栏间距取 `G + padL + padR`（把页边距折进去），第 k 栏正文起点才正好落在
   *   第 k 页白纸内缩 padL 处
   * - 纸带宽 = cols*pageW + (cols-1)*G，正好铺满
   */
  const applyColumnVars = (): void => {
    const pageW = readVarPx('--swd-page-w', 794)
    const pageH = readVarPx('--swd-page-h', 1123)
    const padL = readVarPx('--swd-pad-left', 120)
    const padR = readVarPx('--swd-pad-right', 120)
    const cols = visiblePages()
    stripCols = cols
    stripLayoutW = stripWidth(cols, pageW, PAGE_GAP)
    stripLayoutH = pageH
    editHost.dataset.view = twoColumn ? 'columns' : 'page'
    editHost.style.setProperty('--swd-col-w', `${columnWidth(pageW, padL, padR)}px`)
    editHost.style.setProperty('--swd-col-gap', `${columnGap(PAGE_GAP, padL, padR)}px`)
    editHost.style.setProperty('--swd-strip-w', `${stripLayoutW}px`)
    editHost.style.setProperty('--swd-page-gap', `${PAGE_GAP}px`)
    if (twoColumn) {
      // 必须清掉单页模式留下的内联 min-height：内联样式不受 [data-view] 选择器约束，
      // 不清的话双列页面会被撑到"内容高度"（可能近两页高），栏高随之变大 →
      // 内容全落在第一页、第二页空白。
      editHost.style.minHeight = ''
    }
    // 单页模式的页带靠实测内容高度绘制（多栏模式栏间距本身就是页分隔，不需要）
    lastEndsKey = ''
    if (twoColumn) {
      // 纸带先按"可视页数"铺，再由 fitStripToColumns 按实测栏数加宽（见其注释）
      requestAnimationFrame(fitStripToColumns)
    } else {
      requestAnimationFrame(rebuildPages)
    }
  }

  /** 纸带当前实际铺的页数（可能被 fitStripToColumns 加宽到超过可视页数） */
  let stripCols = 1

  /**
   * 装下当前内容**至少需要几页**（由内容右边缘直接定界）。
   *
   * 第 k 页白纸占 [k*(pageW+G), k*(pageW+G)+pageW]，栏间距把左右页边距折了进去
   * （见 columnGap），所以内容右边缘 r 落在第 k 页内 ⟺ r ≤ (k+1)*(pageW+G) - G。
   * 反解即 stripCols ≥ (r+G)/(pageW+G)。
   *
   * 为什么不用"逐块取整反推栏号"（旧实现）：那个要靠 Math.round 把 x 映射回栏号，
   * 栏距与页宽同量级时误差足以吃掉一整栏 —— 实测就少算了一栏（第 4 页无白纸）。
   * 直接量右边缘是单调的、不会低估的：内容越宽结果越大，误差只会偏保守。
   *
   * 也不能用 pm.scrollWidth：实测它等于 clientWidth，**溢出栏不计入**。
   */
  const stripColsFor = (pageW: number): number => {
    const floorCols = visiblePages()
    const pm = editHost.querySelector('.ProseMirror')
    if (!pm || pm.childElementCount === 0) return floorCols
    const scale = docZoom > 0 ? docZoom : 1
    const hostLeft = editHost.getBoundingClientRect().left
    let right = 0
    for (const el of Array.from(pm.children)) {
      const r = el.getBoundingClientRect()
      if (r.width === 0 && r.height === 0) continue
      right = Math.max(right, (r.right - hostLeft) / scale)
    }
    if (!(right > 0)) return floorCols
    return Math.max(floorCols, Math.ceil((right + PAGE_GAP) / (pageW + PAGE_GAP)))
  }

  /**
   * 把纸带加宽到**恰好铺满已用栏数**，让所有页都落回 editHost 自身的 box 内。
   *
   * 为什么必须加宽：多栏容器宽度固定时，超出宽度的内容不会撑开容器，而是由浏览器
   * 创建**溢出栏**（第 3 页及以后）。溢出栏在 editHost 的 box 之外，而纸纹是
   * `background-image` + `background-clip: padding-box` 画的 —— 背景只画在元素自身的
   * 盒子里，溢出区一律没有背景（这是 CSS 的硬规则，不是渐变周期算错）。表现就是
   * 第 3 页的表格悬在灰底上、没有白纸。
   *
   * 为什么加宽能解决：栏宽由 `--swd-col-w` 固定、栏高由 `height` 固定，`column-fill:
   * auto` 永远先把第 1 栏灌满再流向下一栏 —— **栏数需求与容器宽度无关**。所以把
   * 宽度改成 stripWidth(n) 之后，浏览器会排出 n 个**在 box 内**的栏，内容流向完全
   * 不变，只是不再溢出，背景平铺（周期 = pageW + G）自然覆盖每一页。
   * 不需要额外的图纸层，也就不涉及 contentWrap / editHost 两套坐标系换算。
   *
   * 收敛性：n 只由内容高度决定，加宽不改变每栏容量，所以第二轮实测的 n 不变，
   * 不会来回抖。`stripCols` 记录已写入的页数用于短路。
   */
  const fitStripToColumns = (): void => {
    if (!twoColumn || !view) return
    const pageW = readVarPx('--swd-page-w', 794)
    const cols = stripColsFor(pageW)
    if (cols === stripCols) return
    stripCols = cols
    stripLayoutW = stripWidth(cols, pageW, PAGE_GAP)
    editHost.style.setProperty('--swd-strip-w', `${stripLayoutW}px`)
  }

  /**
   * 文档改动后重测栏数。
   *
   * 不能只靠 ResizeObserver：多栏模式下 ProseMirror 的盒高被栏高固定，**加内容
   * 不会改变它的 border box**（内容只是溢到下一栏），RO 不会触发。所以文档变更
   * 走 PM 的 update 钩子；另外补一次延时测量，覆盖图片解码完成 / 字体回流这类
   * 不改文档、只改排版的重排。
   */
  let settleTimer: ReturnType<typeof setTimeout> | null = null
  const scheduleStripFit = (): void => {
    if (!twoColumn) return
    requestAnimationFrame(fitStripToColumns)
    if (settleTimer) clearTimeout(settleTimer)
    settleTimer = setTimeout(() => {
      settleTimer = null
      fitStripToColumns()
    }, 250)
  }

  // ---- 单页模式：按内容实测页边界并绘制页带 ----
  // CSS 多栏只能横向分页，所以纵向"上一页接下一页"是**画出来的**：容器保持单栏连续
  // 向下流，按内容高度 + 手动分页符算出每页结束位置，再在页与页之间叠灰条 + 页码。
  const maskLayer = document.createElement('div')
  maskLayer.className = 'scloud-swd-pagemask'
  editHost.appendChild(maskLayer) // 置于 ProseMirror 之后 → 覆盖在上层
  let lastEndsKey = ''
  const rebuildPages = (): void => {
    if (twoColumn || !view) return
    const pageH = readVarPx('--swd-page-h', 1123)
    const padT = readVarPx('--swd-pad-top', 96)
    const padB = readVarPx('--swd-pad-bottom', 96)
    const pm = editHost.querySelector('.ProseMirror') as HTMLElement | null
    if (!pm) return
    // 缩放系数直接取 docZoom：内容上只挂了它一个 zoom（applyElementZoom）。
    // **不能**用 rect.height / offsetHeight —— Chrome 下两者都已经是缩放后的值，
    // 比值恒为 1，正文高度会被算小一个缩放倍数，页数严重低估 → 一条页带都画不出来
    // （表现为整篇一条连续白纸、"上下粘连"）。
    const scale = docZoom > 0 ? docZoom : 1
    const pr = pm.getBoundingClientRect()
    const last = pm.lastElementChild as HTMLElement | null
    const measured = last ? last.getBoundingClientRect().bottom - pr.top : pr.height
    const textH = measured / scale
    // 每页能容纳的**正文**高度（页高扣掉上下页边距）；灰条高度含下一页的上边距，
    // 这样灰条盖住 [本页正文结束, 下页正文起始]，页边界才落在真实位置
    const perPage = Math.max(1, pageH - padT - padB)
    const gapH = padT + PAGE_GAP
    const contentH = textH + padT + padB

    // 手动分页符位置（相对编辑区顶部，已按缩放归一化）
    const breaks: number[] = []
    pm.querySelectorAll('.swd-page-break').forEach((el) => {
      const top = ((el as HTMLElement).getBoundingClientRect().top - pr.top) / scale
      if (top > 0) breaks.push(top)
    })
    breaks.sort((a, b) => a - b)

    // 逐页推进：页 k 的正文区间 [start, end]，下一页从 end + gapH 开始
    const ends: number[] = []
    let start = 0
    while (start < contentH) {
      const naturalEnd = start + perPage
      let end = naturalEnd
      // 落在本页内的手动分页符强制提前结束
      for (const b of breaks) {
        if (b > start && b <= naturalEnd) {
          end = b
          break
        }
      }
      ends.push(end)
      start = end + gapH
    }
    if (ends.length === 0) ends.push(perPage)

    // 末页补上收尾页边距：白纸总高 = 末页正文结束 + 下页边距
    const totalH = ends[ends.length - 1] + padB
    // 单页模式的纸带高度是**内容高度**（不是一页高），缩放补偿要按真实高度算，
    // 故在提前返回之前就更新
    stripLayoutH = totalH

    const key = ends.join(',')
    if (key === lastEndsKey) return
    lastEndsKey = key

    editHost.style.minHeight = `${totalH}px`
    maskLayer.innerHTML = ''
    for (let k = 0; k < ends.length - 1; k++) {
      const bar = document.createElement('div')
      bar.className = 'scloud-swd-pagegap'
      bar.style.top = `${padT + ends[k]}px`
      bar.style.height = `${gapH}px`
      const label = document.createElement('span')
      label.className = 'scloud-swd-pagenum'
      label.textContent = String(k + 2)
      bar.appendChild(label)
      maskLayer.appendChild(bar)
    }
  }
  // 打字 / 图片加载 / 字体回流都会改内容高度 → 重算页边界
  const pageRO = new ResizeObserver(() => {
    if (twoColumn) requestAnimationFrame(fitStripToColumns)
    else requestAnimationFrame(rebuildPages)
  })
  const pmForPages = editHost.querySelector('.ProseMirror')
  if (pmForPages) pageRO.observe(pmForPages)

  /**
   * 协作模式下页面设置不存在 doc attrs 里：y-prosemirror 建根节点用
   * `create(null, …)`、`yDocToProsemirrorJSON` 也只返回 {type,content}，
   * attrs 没有同步通道 —— 若仍写 doc attrs，一次协作保存就会把纸张/方向/
   * 页边距清成默认值（单机保存同样会写出 null）。故协作下改存 Y.Map meta。
   */
  const readCollabPage = (): unknown => {
    const raw = collab?.meta.get('page')
    if (!raw) return null
    try {
      return JSON.parse(raw)
    } catch {
      return null
    }
  }
  const currentPage = (): SwdPageSettings =>
    collab ? normalizePage(readCollabPage()) : normalizePage(view?.state.doc.attrs?.page)
  /** 写入页面设置（单机：文档根节点 attrs.page；协作：Y.Map meta） */
  const applyPage = (page: SwdPageSettings): void => {
    if (collab) {
      collab.meta.set('page', JSON.stringify(page))
      applyPageCSS(page)
      markModified()
      return
    }
    const tr = view!.state.tr.setDocAttribute('page', page)
    view!.dispatch(tr)
    applyPageCSS(page)
    markModified()
  }
  applyPageCSS(currentPage())
  /** 协作者改了页面设置 → 本端跟随重渲染（远端改动，不计本地脏） */
  const onCollabPageChange = (event: Y.YMapEvent<string>): void => {
    if (event.keysChanged.has('page')) applyPageCSS(currentPage())
  }
  if (collab) collab.meta.observe(onCollabPageChange)

  // ---- 查找替换条（Ctrl+F 呼出，插入到画布上方） ----
  // host=shell、anchor=bodyRow：**参照节点必须与插入点同父**，否则 insertBefore 抛
  // NotFoundError。锚点是 bodyRow 而不是 contentWrap —— contentWrap 的父节点是
  // bodyRow（导航窗格 + 内容区同一行），拿它当 shell 的参照节点会直接抛错，
  // 且异常发生在挂载中途，会把整个编辑器打不开（工具栏 / 缩放 / 状态栏都没机会构建）。
  // 查找条是 shell 的 flex 子项，落在 bodyRow 之前 = 画布上方。
  const findBar = installDocFind({ getView: () => view, readOnly, host: shell, anchor: bodyRow })
  refreshFindCount = (): void => findBar.refreshCount()
  const openFind = (): void => findBar.open()

  // ---- 工具栏 / 右键菜单 ----
  const { fmtGroup, keyGroup, syncFmt } = installDocToolbar({
    container,
    toolbar,
    editHost,
    path,
    getView: () => view,
    readOnly,
    collab,
    undo,
    redo,
    getAssets: () => assets,
    getAssetBlob,
    // 插图写资产：协作写 Y.Map（资产先于 image 节点到达）；单机写本地 Map
    writeAsset: async (name, file) => {
      if (collab) collab.assets.set(name, new Uint8Array(await file.arrayBuffer()))
      else assets.set(name, file)
    },
    currentPage,
    applyPage,
  })
  syncFmtHandler = syncFmt

  // ============ 导航窗格（标题大纲，点击跳转） + 多页并排视图（2-5 列） ============
  // 导航窗格：遍历文档提取 heading 节点，点击滚动并定位光标。
  const navList = document.createElement('div')
  navList.className = 'scloud-swd-navlist'
  const navEmpty = document.createElement('div')
  navEmpty.className = 'scloud-swd-nav-empty'
  navEmpty.textContent = t('office.navEmpty')
  navList.appendChild(navEmpty)

  const refreshNav = (): void => {
    if (!navOpen || !view) return
    navList.querySelectorAll('.scloud-swd-navitem').forEach((el) => el.remove())
    const items: { level: number; text: string; pos: number }[] = []
    view.state.doc.descendants((node, pos) => {
      if (node.type.name === 'heading') {
        items.push({
          level: (node.attrs.level as number) ?? 1,
          text: node.textContent || t('office.navUntitled'),
          pos,
        })
      }
    })
    navEmpty.style.display = items.length ? 'none' : ''
    for (const it of items) {
      const row = document.createElement('button')
      row.type = 'button'
      row.className = 'scloud-swd-navitem'
      row.style.paddingLeft = `${8 + (it.level - 1) * 14}px`
      row.textContent = it.text
      row.title = it.text
      row.addEventListener('click', () => {
        if (!view) return
        const dom = view.nodeDOM(it.pos) as HTMLElement | null
        if (dom?.scrollIntoView) dom.scrollIntoView({ block: 'center' })
        const target = Math.min(it.pos + 1, view.state.doc.content.size)
        view.dispatch(
          view.state.tr.setSelection(TextSelection.near(view.state.doc.resolve(target))),
        )
        view.focus()
      })
      navList.appendChild(row)
    }
  }
  navRefresh = refreshNav

  const navHeader = document.createElement('div')
  navHeader.className = 'scloud-swd-navheader'
  const navTitle = document.createElement('span')
  navTitle.textContent = t('office.navPane')
  const navClose = createCompactIconBtn('ri-close-line', t('office.navClose'), 24, 16)
  navClose.addEventListener('click', () => setNav(false))
  navHeader.append(navTitle, navClose)
  navPane.append(navHeader, navList)

  // 多页并排视图：克隆连续内容，每页用 overflow:hidden 框裁出对应片段，排成 2-5 列网格。
  // 该视图为只读概览；点击某页跳回单页编辑并滚动到该页。
  // 工具栏开关按钮：导航窗格 + 双列视图
  const navBtn = createCompactIconBtn('ri-list-check-2', t('office.navPane'), 28, 18)
  navBtn.classList.add('scloud-swd-view-toggle')
  navBtn.addEventListener('click', () => setNav(!navOpen))
  toolbar.appendChild(navBtn)

  const colBtn = createCompactIconBtn('ri-layout-column-line', t('office.twoColumn'), 28, 18)
  colBtn.classList.add('scloud-swd-view-toggle')
  colBtn.addEventListener('click', () => {
    // 先捕获视口中心对应的纸带内位置：纸带宽度变了（1 页 ↔ 2 页）后按它恢复，
    // 保证"正在看的那一页"仍在视口中央，而不是跳到另一页
    const ax = centerAnchor(contentWrap.clientWidth, stripLayoutW, docZoom, contentWrap.scrollLeft)
    const ay = centerAnchor(contentWrap.clientHeight, stripLayoutH, docZoom, contentWrap.scrollTop)
    twoColumn = !twoColumn
    colBtn.classList.toggle('active', twoColumn)
    applyColumnVars()
    contentWrap.scrollLeft = scrollForAnchor(
      contentWrap.clientWidth,
      stripLayoutW,
      docZoom,
      ax,
    )
    contentWrap.scrollTop = scrollForAnchor(
      contentWrap.clientHeight,
      stripLayoutH,
      docZoom,
      ay,
    )
  })
  toolbar.appendChild(colBtn)

  const setNav = (on: boolean): void => {
    navOpen = on
    navPane.style.display = on ? '' : 'none'
    navBtn.classList.toggle('active', on)
    if (on) refreshNav()
  }

  // ---- 协作状态（自动保存，无需保存按钮） ----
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
      onPeersChange: (peers) => opts.onCollaboratorsChange?.(peers),
    })
  } else {
    // 单机模式：清空标题栏协作者头像
    opts.onCollaboratorsChange?.([])
  }

  // ---- 缩放（底部状态栏内；不随窗口自动变化） ----
  /**
   * 缩放后重锚：保持"视口中心所对应的纸带内位置"不变。
   *
   * 锚点的取法（centerAnchor）与"居中 / 靠左"的对齐方式**无关** —— 因为纸带装得下
   * 时没有滚动、视口中心对应的是纸带中点，而不是 scrollLeft + 半宽；显式把居中
   * 偏移算进去，缩放跨过"纸带是否装得下"这个临界点时才不会跳变、内容不会被推偏。
   */
  const keepViewportCenter = (prev: number, next: number): void => {
    const k = next / prev
    if (!Number.isFinite(k) || k <= 0 || k === 1) return
    const cw = contentWrap.clientWidth
    const ch = contentWrap.clientHeight
    const ax = centerAnchor(cw, stripLayoutW, prev, contentWrap.scrollLeft)
    const ay = centerAnchor(ch, stripLayoutH, prev, contentWrap.scrollTop)
    contentWrap.scrollLeft = scrollForAnchor(cw, stripLayoutW, next, ax * k)
    contentWrap.scrollTop = scrollForAnchor(ch, stripLayoutH, next, ay * k)
  }

  const zoomCtrl = createZoomControl({
    kind: 'swd',
    onChange: (z) => {
      const prev = docZoom
      docZoom = z
      // 统一走兼容缩放（CSS zoom 参与布局，滚动区不会留白/裁切）
      applyElementZoom(editHost, z)
      keepViewportCenter(prev, z)
      // 缩放改变了视觉坐标（栏号换算要乘 docZoom），页边界 / 栏数都要重量
      if (twoColumn) requestAnimationFrame(fitStripToColumns)
      else requestAnimationFrame(rebuildPages)
    },
    fitWidth: () => {
      // "适应宽度"= 缩到**可视页数**（单页 / 双列）正好铺满可用宽度。
      // 刻意用 visiblePages() 而不是 stripLayoutW：文档超过 2 页时纸带会被加宽到
      // 真实页数（否则第 3 页没白纸），若跟着它缩，"双列"就变成了"三列"，
      // 开关的语义被内容长度绑架。
      const cs = getComputedStyle(contentWrap)
      const avail =
        contentWrap.clientWidth -
        (parseFloat(cs.paddingLeft) || 0) -
        (parseFloat(cs.paddingRight) || 0)
      if (!(avail > 0)) return null
      const pageW = readVarPx('--swd-page-w', 794)
      return Math.min(4, avail / stripWidth(visiblePages(), pageW, PAGE_GAP))
    },
  })
  docZoom = zoomCtrl.get()
  applyElementZoom(editHost, docZoom)
  applyColumnVars()
  // 底部状态栏（固定高度）：左侧字数 / 段落统计，右侧缩放
  const docStats = document.createElement('div')
  docStatsRef = (): void => {
    if (!view) return
    const chars = view.state.doc.textContent.length
    let paras = 0
    view.state.doc.forEach((n) => {
      if (isTextBlock(n)) paras++
    })
    docStats.textContent = `${t('office.docChars', { count: chars })} · ${t('office.docParagraphs', { count: paras })}`
  }
  docStatsRef()
  shell.appendChild(createOfficeStatusbar({ stats: docStats, zoomEl: zoomCtrl.el }))

  // 键鼠缩放：Ctrl/Cmd + 滚轮 / 加号 / 减号 / 0 步进与重置。
  // 不传 onWheelZoom —— 指针锚定会与 onChange 里的"保持视口中心"叠加两次补偿而漂移；
  // 这里统一由 keepViewportCenter 以视口中心为锚点，所有缩放路径（滚轮 / 键盘 /
  // 工具栏 / 适应宽度）行为一致。
  const unbindZoom = bindZoomShortcuts(contentWrap, zoomCtrl)

  // ---- 协作保存：Y.Doc → 打包 swd → 直接回写主后端（office 服务无保存责任） ----
  /** 连续失败次数：失败后指数退避，避免 4s 一次地空转重试打后端 */
  let collabSaveFailures = 0
  const nextRetryDelay = (): number => {
    collabSaveFailures += 1
    return Math.min(4000 * 2 ** Math.min(collabSaveFailures - 1, 3), 30_000)
  }

  // 去抖 4s + 持续编辑 15s 强制落盘：三件套共用的调度器（collab-autosave）
  const collabSaveScheduler = createCollabSaveScheduler({
    run: () => saveCollab(),
    isEnabled: () => !!collab && !destroyed,
  })
  const scheduleCollabSave = (delayMs?: number): void => {
    collabSaveScheduler.schedule(delayMs)
  }

  const saveCollab = async (): Promise<void> => {
    // 只读闸口放在这里（而不只在 save()）：销毁流程会直接调用本函数，
    // 单一收口点可确保任何入口都不会让 viewer 发起写请求
    if (readOnly || !collab || !view) return
    if (destroyed) return
    if (saving) {
      // 在途保存期间到达的 update（本地/远端）或手动保存请求：不能丢调度 ——
      // 打包 + PUT 可能超过去抖周期，旧实现直接 return 会让这批改动无人接续保存
      saveAgain = true
      return
    }
    saving = true
    const seq = dirtySeq
    try {
      // 从 Y.Doc 转出正文（不用 view.state.doc：协作下它是 ySyncPlugin 的投影，
      // Y.Doc 才是权威态）；收集文档引用的资产（删除图片即清理）
      const json = yDocToProsemirrorJSON(collab.ydoc, 'content') as PMJSON
      // 页面设置不在 fragment 里（见 currentPage 注释）→ 打包前补回根节点 attrs，
      // 否则每次自动保存都会把容器里的版式清成默认
      json.attrs = { page: currentPage() }
      const used = new Map<string, Blob>()
      forEachImageSrc(json, (src) => {
        if (!src.startsWith('assets/')) return
        const name = src.slice('assets/'.length)
        if (used.has(name)) return
        const u8 = collab.assets.get(name)
        if (u8) used.set(name, new Blob([u8.slice().buffer as ArrayBuffer]))
      })
      // 清理不再被引用的资产（Y.Map 只增不减，反复插图/删图会让内存与广播量无界增长）
      for (const name of [...collab.assets.keys()]) {
        if (!used.has(name)) collab.assets.delete(name)
      }
      const blob = await buildOfficeContainer(collab.manifest, json as unknown as Record<string, unknown>, used)
      const result = await filesApi.putBinary(path, blob, baseUpdatedAt)
      baseUpdatedAt = result.updatedAt || baseUpdatedAt
      // 同步刷新"房间内容 ↔ 容器版本"标记，避免下次加入时被误判为陈旧
      if (baseUpdatedAt) collab.markSeedSaved(baseUpdatedAt)
      collabSaveFailures = 0
      if (dirtySeq === seq) {
        modified = false
        onSaveStateChange(false)
      } else {
        // 打包 / 写回期间又有编辑（本地或远端）：保留脏态并补跑一轮
        saveAgain = true
      }
      // 协作保存成功同样要给反馈（失败才有提示的话，协作态下用户完全看不到
      // "已保存"：手动 save() 在协作态会直接转发到 saveCollab）
      if (!destroyed) showTitlebarHint(container, t('editor.saveSuccess'), 'success')
    } catch (err) {
      if (isStaleBaseError(err)) {
        // 3005 冲突 / 4006 缺基准：共同点是"本地基准失效或缺失"，都必须先刷新
        // 基准再重试。4006 此前落进下面的通用分支 → 4s→8s→…→30s 退避且**永不
        // 重新取基准**，本次会话该文档永远保存不了（改动只存在于内存）。
        if (await refreshWriteBase(path, (updatedAt) => { baseUpdatedAt = updatedAt })) {
          scheduleCollabSave(800) // 各端内容同源，尽快补一次即可
        } else {
          // 拿不到可用基准 → 走退避（不能 800ms 空转打后端），把失败显式告知用户
          showTitlebarHint(container, t('office.collabSaveFailed'), 'error')
          scheduleCollabSave(nextRetryDelay())
        }
      } else {
        // 超限等"重试也没用"的错误要单独说清楚，不然只看到"自动保存失败"
        if (err instanceof ApiError && err.code === ERR_CODE_FILE_TOO_LARGE) {
          showTitlebarHint(container, t('editor.fileTooLarge'), 'error')
        } else {
          showTitlebarHint(container, t('office.collabSaveFailed'), 'error')
        }
        scheduleCollabSave(nextRetryDelay()) // 退避重试，不能静默丢
      }
    } finally {
      saving = false
      // 在途期间到达的 update / 保存请求：补跑一轮。失败过则沿用退避节奏，
      // 避免失败后立刻重打后端
      if (saveAgain && !readOnly && !destroyed && collab) {
        saveAgain = false
        scheduleCollabSave(collabSaveFailures > 0 ? nextRetryDelay() : 0)
      }
    }
  }

  // Y.Doc 任何变更（正文 / 资产，含远端同步来的）→ 去抖自动保存。
  // 仅 editor 参与保存：viewer 无写权限，PUT 会 403 并陷入退避重试链。
  if (collab && !readOnly) {
    const metaMap = collab.ydoc.getMap<string>('meta')
    collab.ydoc.on('update', (_update: Uint8Array, _origin: unknown, _doc: Y.Doc, tr: Y.Transaction) => {
      // 仅 meta.seededFrom 变化（保存成功后刷新陈旧检测标记）不算内容变更，
      // 否则会形成"保存 → 写标记 → 触发保存"的无限循环
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const metaChanged = tr.changed.get(metaMap as unknown as Y.AbstractType<any>)
      if (metaChanged && tr.changed.size === 1 && metaChanged.size === 1 && metaChanged.has('seededFrom')) {
        return
      }
      scheduleCollabSave()
    })
  }

  /**
   * 写回期间又有编辑 → 延时补存一次。
   * 合并连续输入（1200ms），避免慢速网络下变成"边打字边全量打包"。
   */
  const scheduleCatchUpSave = (): void => {
    if (destroyed || catchUpTimer) return
    catchUpTimer = setTimeout(() => {
      catchUpTimer = null
      if (collab) void saveCollab()
      else void save()
    }, 1200)
  }

  // ---- 保存（单机：重建容器 + 乐观锁，公共实现见 office-save；协作：见上，同一回写管线） ----
  const save = async (): Promise<void> => {
    if (readOnly) return // viewer 无写权限，任何保存入口都不应触发写请求
    if (collab) return saveCollab()
    if (!view) return
    if (destroyed) return
    if (saving) {
      // 在途保存期间再按 Ctrl+S：不静默丢弃，本轮结束后补跑
      saveAgain = true
      return
    }
    saving = true
    const seq = dirtySeq
    try {
      const json = view.state.doc.toJSON() as PMJSON
      const ok = await saveOfficeContent({
        path,
        manifest: manifest!,
        content: json as unknown as Record<string, unknown>,
        // 收集文档实际引用的资产：容器只写回被引用的资源（删除图片即清理）
        collectUsedAssets: (used) => {
          forEachImageSrc(json, (src) => {
            if (!src.startsWith('assets/')) return
            const name = src.slice('assets/'.length)
            if (!used.has(name)) {
              const blob = assets.get(name)
              if (blob) used.set(name, blob)
            }
          })
        },
        baseUpdatedAt,
        // 保存反馈打在窗口标题栏中央（不走全局 toast）
        hintAnchor: container,
        // 这里只管刷新乐观锁基准：冲突时 office-save 也会回调它，
        // 若顺手清脏/提示成功，用户的改动会失去保存入口并被误报为已保存
        onSuccess: (updatedAt) => {
          baseUpdatedAt = updatedAt
        },
      })
      if (ok) {
        if (dirtySeq === seq) {
          modified = false
          saveBtn.setAttribute('disabled', '')
          onSaveStateChange(false)
        } else {
          // 写回期间又有编辑：保留脏态并补存，避免用户不再操作就丢这批改动
          scheduleCatchUpSave()
        }
        showTitlebarHint(container, t('editor.saveSuccess'), 'success')
      }
    } finally {
      saving = false
      if (saveAgain && !destroyed) {
        saveAgain = false
        void save()
      }
    }
  }

  const onSaveClick = (): void => {
    void save()
  }
  saveBtn.addEventListener('click', onSaveClick)

  // Ctrl / Cmd + S 保存（协作模式由 office 自动保存，拦截默认行为即可）
  const onKey = (e: KeyboardEvent): void => {
    // 多窗口并存：只有焦点真在本窗口时才响应 —— 避免一次快捷键触发所有文档窗口保存，
    // 也避免点过桌面 / 状态栏搜索框后 Ctrl+S 仍被这里吃掉
    if (!ownsKeyboardFocus(container)) return
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      e.preventDefault()
      void save()
    }
  }
  window.addEventListener('keydown', onKey)

  /**
   * 分页诊断层开关：Ctrl+Shift+D。
   *
   * 不用 URL query 开关 —— 窗口路由走 history.pushState，重新打开文件时 query 会被
   * 抹掉；localStorage 又要先进 DevTools。快捷键在编辑器聚焦时随手可切。
   */

  // Ctrl+F 必须在**捕获阶段**拦截：app-shell 在 document 冒泡阶段也监听 Ctrl+F
  // （打开全局搜索弹层）。放行的话查找条与全局搜索弹层会同时打开，
  // 弹层遮罩会把整页点击全部挡住（表现为"按过 Ctrl+F 后编辑器点不动"）。
  // 归属判断用 ownsKeyboardFocus：点状态栏搜索框 / 桌面空白处时窗口不会失焦，
  // 只看 .focused 会把这记 Ctrl+F 从全局搜索手里抢走。
  const onFindKey = (e: KeyboardEvent): void => {
    if (destroyed || !view) return
    if (!((e.ctrlKey || e.metaKey) && (e.key === 'f' || e.key === 'F'))) return
    if (!ownsKeyboardFocus(container)) return
    e.preventDefault()
    e.stopPropagation()
    openFind()
  }
  window.addEventListener('keydown', onFindKey, true)

  return {
    destroy(): void {
      // 协作模式尽力做最终保存（异步，不阻塞卸载；页面整窗关闭时能否完成
      // 由浏览器决定——丢失窗口与旧方案一致）
      if (catchUpTimer) {
        clearTimeout(catchUpTimer)
        catchUpTimer = null
      }
      if (settleTimer) {
        clearTimeout(settleTimer)
        settleTimer = null
      }
      if (collab && modified) {
        // 取消待落盘的排程后立刻保存一次：卸载后不再有第二次机会
        collabSaveScheduler.dispose()
        void saveCollab()
      } else {
        collabSaveScheduler.dispose()
      }
      destroyed = true
      // 解引用：避免插件回调 / 关闭流程在 DOM 已拆掉后再写工具栏与状态栏
      syncFmtHandler = null
      docStatsRef = null
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('keydown', onFindKey, true)
      saveBtn.removeEventListener('click', onSaveClick)
      unbindZoom()
      findBar.el.remove()
      keyGroup.remove()
      fmtGroup.remove()
      collabStatus?.dispose()
      // 显式清空本地 awareness，让对端立即看到自己离开（不等 WS 关闭往返）
      collab?.provider.awareness.setLocalState(null)
      // 协作模式隐藏了保存按钮（自动保存）→ 卸载时还原，避免宿主复用该按钮时缺失
      saveBtn.style.display = ''
      collab?.assets.unobserve(onCollabAssetsChange)
      collab?.meta.unobserve(onCollabPageChange)
      // 释放全部资产 objectURL
      assetResolver.dispose()
      collab?.destroy()
      pageRO.disconnect()
      navBtn.remove()
      colBtn.remove()
      view?.destroy()
      view = null
    },
    isDirty(): boolean {
      return modified
    },
    save,
  }
}
