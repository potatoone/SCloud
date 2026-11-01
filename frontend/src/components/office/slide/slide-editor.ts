/**
 * spt 演示编辑器 — 宿主编排：容器加载、选区与撤销状态、渲染入口、缩放与保存。
 *
 * 打开：下载 .spt 容器 → 解析 SptDoc + assets → 画布渲染（960×540 逻辑
 * 尺寸按容器宽度等比缩放）。
 * 编辑（M4 简版）：文本块双击重写（纯文本按行拆分，样式继承原行首 span）、
 * 页增删、页背景色；图片/形状随导入保留展示。
 * 播放：全屏覆盖层，←/→/空格翻页，Esc 退出。
 * 保存：SptDoc → 重建容器 → PUT /files/binary（乐观锁）；工具栏提供
 * 「导出 pptx」。
 *
 * 子模块拆分（与 sheet / doc 编辑器同款架构，跨模块状态走 SlideEditorCtx）：
 * - slide-canvas：块渲染 / 页渲染 / 选中框与手柄
 * - slide-pointer：框选 / 拖拽移动 / 单块与整组缩放
 * - slide-ops：块与页面结构操作（增删 / 层级 / 对齐分布 / 再制 / 微调）
 * - slide-style：样式动作与悬停预览快照
 * - slide-text：文本块编辑
 * - slide-thumbs：缩略图栏
 * - slide-play：播放
 * - slide-toolbar：工具栏与右键菜单
 * - office-save：doc / slide 共用的资产缓存与保存编排
 */
import {
  SPT_CANVAS_H,
  SPT_CANVAS_W,
  type SptBlock,
  type SptDoc,
} from '@/lib/office/slide-model'
import { buildOfficeContainer, readOfficeContainer } from '@/lib/office/container'
import { OFFICE_CONVERTER_VERSION, type OfficeContainerData, type OfficeManifest } from '@/lib/office/types'
import { filesApi } from '@/lib/api/files'
import { basename } from '@/lib/path'
import { t } from '@/stores/i18n-store'
import { showTitlebarHint } from '@/components/titlebar-hint'
import { createCompactIconBtn } from '@/components/md'
import { toast } from '@/components/ui'
import { ownsKeyboardFocus } from '@/components/window-manager'
import {
  applyElementZoom,
  bindZoomShortcuts,
  createOfficeStatusbar,
  createZoomControl,
  STATUS_BTN_ICON,
  STATUS_BTN_SIZE,
} from '../zoom-control'
import { createAssetURLResolver, saveOfficeContent, isStaleBaseError, refreshWriteBase } from '../office-save'
import { createSptModelPublisher } from '../collab-codec'
import { startModelCollab } from '../collab-model'
import { createCollabSaveScheduler } from '../collab-autosave'
import { installOfficeCollabStatus, type OfficeCollabStatus } from '../collab-status'
import { readonlySlideCtx } from './slide-readonly'
import { installSlideCanvas } from './slide-canvas'
import { installSlidePointer } from './slide-pointer'
import { installSlideText } from './slide-text'
import { installSlideOps } from './slide-ops'
import { installSlideStyle } from './slide-style'
import { installSlideThumbs, SPT_THUMBS_PANE_MAX_W } from './slide-thumbs'
import { installSlidePlay } from './slide-play'
import { installSlideToolbar } from './slide-toolbar'
import type { SlideEditorCtx } from './slide-editor-ctx'

export interface OfficeSlideEditorHandle {
  destroy(): void
  isDirty(): boolean
  save(): Promise<void>
}

export interface OfficeSlideEditorOptions {
  container: HTMLElement
  toolbar: HTMLElement
  saveBtn: HTMLElement
  path: string
  onSaveStateChange: (dirty: boolean) => void
  /** 协作在线者变化（已排除自己）：宿主用于在窗口标题栏显示实时编辑者头像 */
  onCollaboratorsChange?: (peers: { name: string; color?: string }[]) => void
}

export async function mountOfficeSlideEditor(
  opts: OfficeSlideEditorOptions,
): Promise<OfficeSlideEditorHandle> {
  const { container, toolbar, saveBtn, path, onSaveStateChange, onCollaboratorsChange } = opts

  // ---- 协作优先：票据 + 直连 office 服务（失败自动回退单机） ----
  const collabResult = await startModelCollab<SptDoc>(path, createSptModelPublisher())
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
  let doc: SptDoc
  /** 本地资产表（协作下仅存"本机新插入"的图片，权威副本在 Y.Map assets） */
  const assets = new Map<string, Blob>()
  let baseUpdatedAt: string | undefined
  if (collab) {
    manifest = collab.manifest
    baseUpdatedAt = collab.baseUpdatedAt
    doc = collab.readModel()
  } else {
    const { blob } = await filesApi.download(path)
    const parsed: OfficeContainerData = await readOfficeContainer(await blob.arrayBuffer())
    doc = parsed.content as unknown as SptDoc
    if (doc.format !== 'spt' || !Array.isArray(doc.slides) || doc.slides.length === 0) {
      throw new Error('invalid spt container')
    }
    for (const [name, asset] of parsed.assets) assets.set(name, asset)
    manifest = {
      ...parsed.manifest,
      title: parsed.manifest.title || basename(path),
      converterVersion: OFFICE_CONVERTER_VERSION,
    }
    try {
      baseUpdatedAt = (await filesApi.properties(path)).updatedAt
    } catch {
      /* 无乐观锁基准 */
    }
  }

  /**
   * 取资产二进制：协作下权威副本在 Y.Map（同伴插入的图片本机没有），
   * 本机刚插入的还没发布时先落到本地 Map。
   */
  const pickAsset = (name: string): Blob | null => {
    if (collab) {
      const bytes = collab.assets.get(name)
      if (bytes) return new Blob([bytes.slice().buffer as ArrayBuffer])
    }
    return assets.get(name) ?? null
  }
  // 资产 objectURL 缓存（与 doc / sheet 编辑器共用实现，见 office-save）
  const assetResolver = createAssetURLResolver(pickAsset)
  const assetURL = (src: string): string | null => assetResolver.resolve(src)

  let destroyed = false
  let modified = false
  let saving = false
  /** 协作连接是否在线（单机恒 false；掉线时状态 chip 放出保存按钮供手动兜底） */
  let collabConnected = !!collab
  /**
   * 脏版本号：每次 markModified 自增。保存开始时记录，写回成功后只有"版本未变"
   * 才允许清脏 —— 否则 PUT 在途期间的编辑会被静默标记为已保存（关窗守卫随之失效）。
   */
  let dirtySeq = 0
  /** 在途保存期间再次请求保存（Ctrl+S / 补存）→ 完成后补跑一次 */
  let saveAgain = false
  /** 保存期间又有新编辑 → 延时补存（合并连续输入） */
  let catchUpTimer: ReturnType<typeof setTimeout> | null = null
  const scheduleCatchUpSave = (): void => {
    if (destroyed || catchUpTimer) return
    catchUpTimer = setTimeout(() => {
      catchUpTimer = null
      void save()
    }, 1200)
  }
  let slideIdx = 0

  // ---- 协作：本地变更 → 延迟发布到 Y.Doc（远端据此实时刷新） ----
  /**
   * 发布去抖：把连续拖拽 / 连续微调合并成一次广播。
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
    collab.publish(doc, pickAsset)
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
  /**
   * 多选：用**块对象**做集合（不用数组下标）。
   * 块在模型里是原地修改的，对象引用稳定；下标会随增删 / 调层 / 换页漂移，
   * 那样每次结构变化都要重映射选区，漏一处就会删错块。
   */
  const selection = new Set<SptBlock>()
  /** 主选中块：样式菜单、文本对齐、单块句柄都以它为准 */
  let primary: SptBlock | null = null

  const slideBlocks = (): SptBlock[] => doc.slides[slideIdx]?.blocks ?? []
  /** 选中块（按画布叠放顺序；层级 / 再制 / 分布依赖顺序） */
  const selectedBlocks = (): SptBlock[] => slideBlocks().filter((b) => selection.has(b))
  const selectOnly = (b: SptBlock | null): void => {
    selection.clear()
    primary = b
    if (b) selection.add(b)
  }
  /** Ctrl 点选：已选则取消；取消的正好是主选中 → 让位给剩下的最后一块 */
  const toggleSelect = (b: SptBlock): void => {
    if (selection.has(b)) {
      selection.delete(b)
      if (primary === b) {
        const rest = selectedBlocks()
        primary = rest.length ? rest[rest.length - 1]! : null
      }
      return
    }
    selection.add(b)
    primary = b
  }
  const clearSelection = (): void => {
    selection.clear()
    primary = null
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

  // ---- 布局 ----
  container.innerHTML = ''
  const wrap = document.createElement('div')
  wrap.className = 'scloud-spt-wrap'
  // 画布 / 缩略图等不可聚焦区域被点击后 activeElement 仍是 body，会导致全局快捷键
  // 门槛 ownsKeyboardFocus 误判（Ctrl+C/V、Ctrl+A、Delete 等失效）。点击窗口内任意
  // 位置时把焦点收回到窗口内（wrap，tabindex=-1），使快捷键判定生效；
  // 已在窗口内可聚焦元素（如文本编辑框）上则不抢焦点。
  wrap.tabIndex = -1
  wrap.addEventListener('pointerdown', () => {
    const ae = document.activeElement as HTMLElement | null
    if (ae && ae !== wrap && wrap.contains(ae)) return
    if (ae !== wrap) wrap.focus()
  })
  // 左侧缩略图栏（点击切换页 / 拖拽调序）
  const thumbs = document.createElement('div')
  thumbs.className = 'scloud-spt-thumbs'
  const stageOuter = document.createElement('div')
  stageOuter.className = 'scloud-spt-stage'
  const stage = document.createElement('div')
  stage.className = 'scloud-spt-canvas'
  stage.style.width = `${SPT_CANVAS_W}px`
  stage.style.height = `${SPT_CANVAS_H}px`
  stageOuter.appendChild(stage)
  const nav = document.createElement('div')
  nav.className = 'scloud-spt-nav'
  // 主体行（左缩略图栏 + 右舞台）；底部状态栏（页导航 + 缩放）随后追加，高度固定不随内容滚动
  const main = document.createElement('div')
  main.className = 'scloud-spt-main'
  // 预览栏与舞台之间的可拖拽分隔条（改预览栏宽度）
  const resizer = document.createElement('div')
  resizer.className = 'scloud-spt-thumbs-resizer'
  resizer.title = t('office.sptResizerTitle')
  main.append(thumbs, resizer, stageOuter)
  wrap.appendChild(main)
  container.appendChild(wrap)

  // ---- 缩放（底部状态栏内；不随窗口自动变化） ----
  let scale = 1
  const applyZoom = (z: number): void => {
    scale = z
    // 统一走兼容缩放（CSS zoom 参与布局，滚动区尺寸随之变化）
    applyElementZoom(stage, z)
  }
  const zoomCtrl = createZoomControl({
    kind: 'spt',
    onChange: applyZoom,
    fitWidth: () => {
      const w = stageOuter.clientWidth - 48
      const h = stageOuter.clientHeight - 48
      if (w <= 0 || h <= 0) return null
      return Math.max(0.25, Math.min(1, Math.min(w / SPT_CANVAS_W, h / SPT_CANVAS_H)))
    },
  })
  // 底部状态栏：页导航 + 缩放（固定高度）
  wrap.appendChild(createOfficeStatusbar({ main: nav, zoomEl: zoomCtrl.el }))

  // 键鼠缩放：Ctrl/Cmd + 滚轮以指针为锚点，Ctrl/Cmd + 加号 / 减号 / 0 步进与重置
  const unbindZoom = bindZoomShortcuts(stageOuter, zoomCtrl, {
    onWheelZoom: (next, prev, e) => {
      const rect = stageOuter.getBoundingClientRect()
      const dx = e.clientX - rect.left
      const dy = e.clientY - rect.top
      const k = next / prev
      stageOuter.scrollLeft = (stageOuter.scrollLeft + dx) * k - dx
      stageOuter.scrollTop = (stageOuter.scrollTop + dy) * k - dy
    },
  })

  // ---- 撤销 / 重做（slides 快照栈） ----
  const undoStack: string[] = []
  const redoStack: string[] = []
  const UNDO_LIMIT = 50

  const pushUndo = (): void => {
    undoStack.push(JSON.stringify(doc.slides))
    if (undoStack.length > UNDO_LIMIT) undoStack.shift()
    redoStack.length = 0
  }

  const restoreSlides = (json: string): void => {
    doc.slides = JSON.parse(json) as SptDoc['slides']
    slideIdx = Math.min(slideIdx, doc.slides.length - 1)
    clearSelection()
    markModified()
    // 撤销可能回退页数 / 整页内容 → 缩略图整栏重建
    renderCurrent({ allThumbs: true })
  }

  const undo = (): void => {
    const prev = undoStack.pop()
    if (!prev) return
    redoStack.push(JSON.stringify(doc.slides))
    restoreSlides(prev)
  }

  const redo = (): void => {
    const next = redoStack.pop()
    if (!next) return
    undoStack.push(JSON.stringify(doc.slides))
    restoreSlides(next)
  }

  // ---- 共享上下文（子模块能力先以 no-op 占位，install 时覆盖） ----
  const ctx: SlideEditorCtx = {
    container, thumbs, stageOuter, stage, nav, saveBtn,
    doc, assets,
    get slideIdx() { return slideIdx },
    set slideIdx(v) { slideIdx = v },
    selection,
    get primary() { return primary },
    set primary(b) { primary = b },
    get scale() { return scale },
    set scale(v) { scale = v },
    assetURL,
    markModified,
    pushUndo,
    undo,
    redo,
    // 工具栏（installSlideToolbar 挂回）
    syncFmt: () => {},
    slideBlocks,
    selectedBlocks,
    selectOnly,
    toggleSelect,
    clearSelection,
    // 渲染入口（下方定义后挂回）
    renderCurrent: () => {},
    renderNav: () => {},
    // 缩略图栏（installSlideThumbs 挂回）
    renderThumbs: () => {},
    gotoSlide: () => {},
    // 画布渲染（installSlideCanvas 挂回）
    renderBlock: () => document.createElement('div'),
    renderSlide: () => {},
    renderSelection: () => {},
    blockEl: () => null,
    makeResizeHandle: () => document.createElement('div'),
    // 指针交互（installSlidePointer 挂回）
    groupBounds: () => null,
    syncGroupOverlay: () => {},
    beginDrag: () => {},
    beginResize: () => {},
    beginGroupResize: () => {},
    beginMarquee: () => {},
    // 文本块编辑（installSlideText 挂回）
    editTextBlock: () => {},
    closeTextEditor: () => {},
    // 样式与页面背景（installSlideStyle 挂回）
    selectedTextBlock: () => null,
    toggleBlockStyle: () => {},
    mutateBlock: () => {},
    blockStyle: () => ({ align: 'left', size: 18, color: null }),
    setBlockAlign: () => {},
    setBlockSize: () => {},
    setBlockColor: () => {},
    setBlockLine: () => {},
    setBlockLineWidth: () => {},
    setBlockRadius: () => {},
    setBlockOpacity: () => {},
    snapshotSelection: () => {},
    revertBlock: () => {},
    setSlideBg: () => {},
    snapshotSlideBg: () => {},
    revertSlideBg: () => {},
    // 块 / 页面结构操作（installSlideOps 挂回）
    addTextBlock: () => {},
    addShapeBlock: () => {},
    addImageBlock: () => {},
    deleteSelected: () => {},
    copySelected: () => {},
    cutSelected: () => {},
    pasteClipboard: () => {},
    rotateSelected: () => {},
    flipSelected: () => {},
    groupSelected: () => {},
    ungroupSelected: () => {},
    moveLayer: () => {},
    moveLayerStep: () => {},
    duplicateBlock: () => {},
    alignSelected: () => {},
    distributeSelected: () => {},
    nudgeSelected: () => {},
    renderThumbAt: () => {},
    addSlide: () => {},
    deleteSlide: () => {},
    duplicateSlide: () => {},
    // 播放（installSlidePlay 挂回）
    openPlay: () => {},
    closePlay: () => {},
    isPlaying: () => false,
  }

  // 只读协作：把"会改模型"的 ctx 方法整体换成 no-op 再交给子模块，
  // 使 viewer 在指针 / 文本 / 样式 / 结构 / 工具栏各入口都改不动（见 slide-readonly）
  const uiCtx: SlideEditorCtx = readOnly ? readonlySlideCtx(ctx) : ctx

  installSlideCanvas(uiCtx)
  installSlidePointer(uiCtx)
  installSlideText(uiCtx)
  const opsHandle = installSlideOps(uiCtx)
  installSlideStyle(uiCtx)
  installSlideThumbs(ctx)
  const playHandle = installSlidePlay(ctx)

  // ---- 拖拽分隔条：改左侧预览栏宽度（缩略图随之自适应重排） ----
  {
    let dragging = false
    let startX = 0
    let startW = 0
    let raf = 0
    const syncThumbs = (): void => {
      if (raf) return
      raf = requestAnimationFrame(() => {
        raf = 0
        ctx.renderThumbs() // 重算缩略图尺寸，铺满新栏宽
      })
    }
    const onMove = (e: PointerEvent): void => {
      if (!dragging) return
      // 上限取两者较小值：舞台至少保留 240px；缩略图放最大刚好铺满时即到头
      const maxW = Math.min(container.clientWidth - 240 - 5, SPT_THUMBS_PANE_MAX_W)
      const w = Math.max(140, Math.min(maxW, startW + (e.clientX - startX)))
      thumbs.style.width = `${w}px`
      syncThumbs()
    }
    const onUp = (): void => {
      dragging = false
      resizer.classList.remove('dragging')
      document.body.style.userSelect = ''
      document.removeEventListener('pointermove', onMove)
      document.removeEventListener('pointerup', onUp)
    }
    resizer.addEventListener('pointerdown', (e) => {
      e.preventDefault()
      dragging = true
      startX = e.clientX
      startW = thumbs.getBoundingClientRect().width
      resizer.classList.add('dragging')
      document.body.style.userSelect = 'none'
      document.addEventListener('pointermove', onMove)
      document.addEventListener('pointerup', onUp)
    })
  }

  // ---- 渲染入口（挂回 ctx：子模块与自身都通过 ctx 调用） ----
  const renderCurrent = (opts?: { allThumbs?: boolean }): void => {
    ctx.closeTextEditor() // 提交进行中的编辑（commit 内部会清空登记，不会递归）
    ctx.renderSlide(ctx.stage, ctx.slideIdx, true)
    renderNav()
    // 编辑只影响当前页 → 只刷这一页的缩略图（结构变化由调用方传 allThumbs）
    if (opts?.allThumbs) ctx.renderThumbs()
    else ctx.renderThumbAt(ctx.slideIdx)
    ctx.syncFmt()
  }
  const renderNav = (): void => {
    nav.innerHTML = ''
    // 用紧凑图标按钮（26px）而非 md-icon-button（默认 40px）：
    // 状态栏里 40px 按钮与缩放控件的 26px 按钮高度/间距都对不齐
    const prev = createCompactIconBtn(
      'ri-arrow-left-s-line',
      t('office.prevSlide'),
      STATUS_BTN_SIZE,
      STATUS_BTN_ICON,
    )
    prev.addEventListener('click', () => gotoSlide(slideIdx - 1))
    const next = createCompactIconBtn(
      'ri-arrow-right-s-line',
      t('office.nextSlide'),
      STATUS_BTN_SIZE,
      STATUS_BTN_ICON,
    )
    next.addEventListener('click', () => gotoSlide(slideIdx + 1))
    const label = document.createElement('span')
    label.className = 'scloud-spt-nav-label'
    label.textContent = `${slideIdx + 1} / ${doc.slides.length}`
    nav.append(prev, label, next)
  }
  /** 切页（统一入口：提交编辑、重置选中、刷新） */
  const gotoSlide = (i: number): void => {
    const next = Math.max(0, Math.min(doc.slides.length - 1, i))
    if (next === slideIdx) return
    slideIdx = next
    // 选区是按块对象记的：不重置的话上一页的块会连同这一页一起被定型/删除
    clearSelection()
    renderCurrent()
  }
  ctx.renderCurrent = renderCurrent
  ctx.renderNav = renderNav
  ctx.gotoSlide = gotoSlide

  // ---- 工具栏 / 右键菜单 ----
  const { fmtGroup, keyGroup } = installSlideToolbar(uiCtx, toolbar, path)

  // ---- 挂载 ----
  applyZoom(zoomCtrl.get())
  renderCurrent()

  // ---- 协作：远端模型 → 覆盖本地模型并重绘 ----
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
      doc.slides = remote.slides
      doc.width = remote.width
      doc.height = remote.height
      slideIdx = Math.max(0, Math.min(slideIdx, doc.slides.length - 1))
      // 选区按块对象记：远端替换后全是新对象，选区必须清空
      // （否则上一页的块会被当成"本页选中块"参与定型 / 删除）
      clearSelection()
      // 撤销栈是 slides 的 JSON 快照：远端换页后旧快照会整页回退对方的改动 → 清空
      undoStack.length = 0
      redoStack.length = 0
      // 页数可能变了 → 缩略图整栏重建
      renderCurrent({ allThumbs: true })
      // 远端内容不是本地改动：重建发布基线，避免下次发布把同一内容再写一遍
      collab.prime(remote)
    })
  } else {
    // 单机模式：清空标题栏协作者头像
    onCollaboratorsChange?.([])
  }

  /**
   * 收集仍被引用的资产（图片块）：只写回这些，删掉的图片块其资产随保存清理，
   * 否则反复插图 / 删图会让容器体积无界增长。两种模式共用（协作下从 Y.Map 取）。
   */
  const collectUsedAssets = (): Map<string, Blob> => {
    const used = new Map<string, Blob>()
    for (const slide of doc.slides) {
      for (const block of slide.blocks) {
        if (block.type !== 'image') continue
        // src 缺失（脏数据）不能让整个保存失败
        const src = block.src ?? ''
        if (!src.startsWith('assets/')) continue
        const name = src.slice('assets/'.length)
        const asset = pickAsset(name)
        if (asset) used.set(name, asset)
      }
    }
    return used
  }

  // ---- 协作保存：模型 → 打包 spt → 直接回写主后端（office 服务无保存责任） ----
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
      ctx.closeTextEditor() // 提交进行中的文本编辑（否则这部分改动不会进容器）
      const blob = await buildOfficeContainer(manifest, doc as unknown as Record<string, unknown>, collectUsedAssets())
      const result = await filesApi.putBinary(path, blob, baseUpdatedAt)
      baseUpdatedAt = result.updatedAt || baseUpdatedAt
      // 同步刷新"房间内容 ↔ 容器版本"标记，避免下次加入时被误判为陈旧
      if (baseUpdatedAt) collab.markSeedSaved(baseUpdatedAt)
      collabSaveFailures = 0
      if (dirtySeq === seq) {
        modified = false
        saveBtn.setAttribute('disabled', '')
        onSaveStateChange(false)
      } else {
        // 写回期间又有编辑（本地或远端）：保留脏态并补跑一轮
        saveAgain = true
      }
      // 协作保存成功也要给反馈：与 swd / sxl 保持同一口径（否则协作态下只有
      // 失败才提示，用户看不到"已保存"）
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
      if (saveAgain && !readOnly && !destroyed && collab) {
        saveAgain = false
        scheduleCollabSave(collabSaveFailures > 0 ? nextCollabRetryDelay() : 0)
      }
    }
  }

  // 去抖 4s + 持续编辑 15s 强制落盘（与 swd / sxl 同一调度器）
  const collabSaveScheduler = createCollabSaveScheduler({
    run: () => saveCollab(),
    isEnabled: () => !!collab && !destroyed && !readOnly,
  })
  scheduleCollabSave = (delayMs?: number): void => {
    collabSaveScheduler.schedule(delayMs)
  }

  // ---- 保存（协作：自动保存 + 冲突重试；单机：乐观锁手动保存） ----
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
    const seq = dirtySeq
    try {
      const ok = await saveOfficeContent({
        path,
        manifest,
        content: doc as unknown as Record<string, unknown>,
        collectUsedAssets: (used) => {
          for (const [name, asset] of collectUsedAssets()) used.set(name, asset)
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

  /** 只读协作下仍允许的快捷键：不改模型的选区操作 */
  const isSelectionOnlyKey = (e: KeyboardEvent): boolean => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') return true
    return e.key === 'Escape' && selection.size > 0
  }

  const onKey = (e: KeyboardEvent): void => {
    // Ctrl/Cmd+S：仅要求本窗口处于聚焦态即拦截并保存。点画布等不可聚焦区域后
    // activeElement 仍可能是 body（ownsKeyboardFocus 据此会让出），但保存是整文档级
    // 动作，窗口已聚焦就该拦下，否则会触发浏览器的"保存网页"。
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      const w = container.closest('.scloud-window')
      if (!w || w.classList.contains('focused')) {
        e.preventDefault()
        void save()
        return
      }
    }
    // 多窗口并存：只有焦点真在本窗口时才响应（否则其他窗口 / 桌面上的 Delete 会删掉本窗口的选中块）
    if (!ownsKeyboardFocus(container)) return
    // 播放中：只响应翻页/退出（onPlayKey），否则 Delete/Ctrl+Z/Ctrl+D 会在
    // 全屏覆盖层背后静默改稿
    if (ctx.isPlaying()) return
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      e.preventDefault()
      void save()
    } else if (readOnly && !isSelectionOnlyKey(e)) {
      // 只读协作：只保留选区类快捷键（Ctrl+A 全选 / Esc 取消选中），
      // 其余（删除 / 复制粘贴 / 撤销 / 方向键微调 / 再制）一律不响应
      return
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
      // Ctrl+A：选中本页全部块（PPT 同款；文本编辑中不会走到这里——textarea 阻止冒泡）
      e.preventDefault()
      clearSelection()
      for (const b of slideBlocks()) {
        selection.add(b)
        primary = b
      }
      ctx.syncFmt()
      renderCurrent()
    } else if (e.key === 'Escape' && selection.size) {
      clearSelection()
      ctx.syncFmt()
      renderCurrent()
    } else if ((e.key === 'Delete' || e.key === 'Backspace') && selection.size) {
      // 文本编辑中时 textarea 会阻止冒泡，不会走到这里
      e.preventDefault()
      ctx.deleteSelected()
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'c') {
      // 文本编辑中时 textarea 阻止冒泡，由浏览器自己复制选中的文字
      e.preventDefault()
      ctx.copySelected()
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'x') {
      e.preventDefault()
      ctx.cutSelected()
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'v') {
      e.preventDefault()
      ctx.pasteClipboard()
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
      if (e.shiftKey) redo()
      else undo()
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') {
      redo()
    } else if (e.key.startsWith('Arrow') && selection.size) {
      // 方向键微调选中块（Shift = 10px 粗调）
      const step = e.shiftKey ? 10 : 1
      const dx = e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0
      const dy = e.key === 'ArrowUp' ? -step : e.key === 'ArrowDown' ? step : 0
      e.preventDefault()
      ctx.nudgeSelected(dx, dy)
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'd') {
      // PPT 语义：选中块时再制对象，否则复制当前页
      e.preventDefault()
      if (selection.size) ctx.duplicateBlock()
      else ctx.duplicateSlide()
    }
  }
  window.addEventListener('keydown', onKey)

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
      if (publishTimer) {
        clearTimeout(publishTimer)
        publishTimer = null
      }
      if (catchUpTimer) {
        clearTimeout(catchUpTimer)
        catchUpTimer = null
      }
      opsHandle.dispose() // 方向键微调的合成撤销计时器
      playHandle.dispose() // 窗口 resize 监听
      window.removeEventListener('keydown', onKey)
      unbindZoom()
      ctx.closePlay()
      // 保存按钮由宿主持有（编辑器复用同一按钮）→ 必须解绑，否则卸载后仍能触发保存
      saveBtn.removeEventListener('click', onSaveClick)
      keyGroup.remove()
      fmtGroup.remove()
      collabStatus?.dispose()
      // 显式清空本地 awareness，让对端立即看到自己离开（不等 WS 关闭往返）
      collab?.provider.awareness.setLocalState(null)
      // 协作模式隐藏了保存按钮（自动保存）→ 卸载时还原，避免宿主复用该按钮时缺失
      if (collab) saveBtn.style.display = ''
      // 释放全部资产 objectURL
      assetResolver.dispose()
      collab?.destroy()
    },
    isDirty(): boolean {
      return !destroyed && modified
    },
    save,
  }
}
