/**
 * slide-editor 共享上下文。
 *
 * `mountOfficeSlideEditor` 原是一个 ~1700 行的「上帝函数」：画布渲染、选中/拖拽、
 * 样式菜单、文本编辑、缩略图、播放、工具栏相互调用且共享 `selection` / `primary` /
 * `scale` / `slideIdx` 等可变状态。为可维护拆分，抽出本上下文对象：
 * - **状态字段**：主函数持有，子模块通过 getter/setter 读写（保持与原闭包同一引用）；
 * - **主函数提供的服务**：选区操作、undo/redo、渲染入口、资产解析等；
 * - **子模块挂回的能力**：创建 ctx 时先以 no-op 占位（与 sheet-editor 同款），
 *   `installXxx(ctx)` 时覆盖；所有跨模块调用都发生在事件回调里（install 全部
 *   跑完之后），无 TDZ 风险。
 */
import type {
  SptBlock,
  SptDoc,
  SptTextAlign,
  SptTextBlock,
} from '@/lib/office/slide-model'

/** 进行中的文本块编辑（slide-text 模块内部状态） */
export interface SlideActiveTextEdit {
  area: HTMLTextAreaElement
  commit: () => void
}

export interface SlideEditorCtx {
  // ---- DOM 宿主（必填） ----
  container: HTMLElement
  thumbs: HTMLElement
  stageOuter: HTMLElement
  stage: HTMLElement
  nav: HTMLElement
  saveBtn: HTMLElement

  // ---- 文档与状态（必填，getter/setter 透传主函数 let 变量） ----
  doc: SptDoc
  assets: Map<string, Blob>
  slideIdx: number
  selection: Set<SptBlock>
  /** 主选中块：样式菜单、文本对齐、单块句柄都以它为准 */
  primary: SptBlock | null
  /** 画布缩放系数（逻辑坐标 = 屏幕坐标 / scale） */
  scale: number

  // ---- 核心服务（主函数提供） ----
  /** 'assets/<名>' → objectURL（外部 URL 原样返回） */
  assetURL(src: string): string | null
  markModified(): void
  pushUndo(): void
  undo(): void
  redo(): void
  /** 工具栏按钮可用性 / 激活态同步（installSlideToolbar 挂回） */
  syncFmt(): void

  // ---- 选区辅助（主函数提供） ----
  slideBlocks(): SptBlock[]
  /** 选中块（按画布叠放顺序；层级 / 再制 / 分布依赖顺序） */
  selectedBlocks(): SptBlock[]
  selectOnly(b: SptBlock | null): void
  /** Ctrl 点选：已选则取消；取消的正好是主选中 → 让位给剩下的最后一块 */
  toggleSelect(b: SptBlock): void
  clearSelection(): void

  // ---- 渲染入口（主函数提供 / 子模块挂回） ----
  /** allThumbs=true 时全量重建缩略图（增删页 / 调序 / 撤销等结构变化） */
  renderCurrent(opts?: { allThumbs?: boolean }): void
  renderNav(): void
  /** 缩略图栏（installSlideThumbs 挂回） */
  renderThumbs(): void
  /** 只刷新第 i 页缩略图（编辑当前页的热路径） */
  renderThumbAt(i: number): void
  /** 切页统一入口：提交编辑、重置选中、刷新 */
  gotoSlide(i: number): void

  // ---- 画布渲染（installSlideCanvas 挂回） ----
  renderBlock(block: SptBlock): HTMLElement
  /** 渲染一页到宿主元素（画布编辑态 / 播放器只读） */
  renderSlide(host: HTMLElement, idx: number, editable?: boolean): void
  /** 只刷新选中框 / 手柄（不重建块 DOM） */
  renderSelection(): void
  /** 按块取它的 DOM 元素 */
  blockEl(b: SptBlock): HTMLElement | null
  /** 右下角缩放手柄元素（单选 / 多选共用） */
  makeResizeHandle(
    x: number,
    y: number,
    onDown: (e: MouseEvent) => void,
    extraClass?: string,
  ): HTMLElement

  // ---- 指针交互（installSlidePointer 挂回） ----
  /** 选中块的整体包围盒（对象对齐 / 分布 / 整组缩放共用的基准） */
  groupBounds(): { x: number; y: number; w: number; h: number } | null
  /** 拖动 / 缩放期间同步整体包围框与它的手柄 */
  syncGroupOverlay(): void
  beginDrag(e: MouseEvent, block: SptBlock): void
  beginResize(e: MouseEvent, block: SptBlock): void
  beginGroupResize(e: MouseEvent, box: { x: number; y: number; w: number; h: number }): void
  /** 空白处框选（是否叠加由调用方先决定：它会预先清空选区） */
  beginMarquee(e: MouseEvent): void

  // ---- 文本块编辑（installSlideText 挂回） ----
  /** 双击文本块 → textarea 纯文本重写 */
  editTextBlock(block: SptTextBlock): void
  /** 提交进行中的文本编辑（重渲染前必须调用） */
  closeTextEditor(): void

  // ---- 样式与页面背景（installSlideStyle 挂回） ----
  /** 主选中块为文本则优先它，否则取第一个选中的文本块 */
  selectedTextBlock(): SptTextBlock | null
  toggleBlockStyle(key: 'bold' | 'italic'): void
  /** 选中块变更的统一入口（多选 = 逐个应用；preview 不进撤销栈、不算脏） */
  mutateBlock(fn: (b: SptBlock) => void, preview?: boolean): void
  /** 选中块的样式快照（菜单当前值；取主选中文本块） */
  blockStyle(): { align: SptTextAlign; size: number; color: string | null }
  setBlockAlign(align: SptTextAlign, preview?: boolean): void
  setBlockSize(size: number, preview?: boolean): void
  /** 颜色：文本块 → 文字颜色；形状块 → 填充色；null = 恢复默认 */
  setBlockColor(color: string | null, preview?: boolean): void
  /** 形状描边颜色（null = 无线条；文本块无效） */
  setBlockLine(color: string | null, preview?: boolean): void
  /** 形状描边宽度（px；无描边时补默认黑描边） */
  setBlockLineWidth(width: number, preview?: boolean): void
  /** 形状圆角半径（px；仅 rect 生效，0 = 直角） */
  setBlockRadius(radius: number, preview?: boolean): void
  /** 形状不透明度（0-1；1 = 不透明） */
  setBlockOpacity(opacity: number, preview?: boolean): void
  /** 选中块快照（悬停预览的还原基准） */
  snapshotSelection(): void
  revertBlock(): void
  /** 页面背景色（null = 默认白） */
  setSlideBg(color: string | null, preview?: boolean): void
  /** 页面快照（背景色悬停预览的还原基准；进入色板时调用） */
  snapshotSlideBg(): void
  revertSlideBg(): void

  // ---- 块 / 页面结构操作（installSlideOps 挂回） ----
  addTextBlock(): void
  addShapeBlock(shape: 'rect' | 'ellipse'): void
  addImageBlock(): void
  deleteSelected(): void
  /** 复制选中块到剪贴板（含图片资产，支持跨文档粘贴） */
  copySelected(): void
  /** 剪切：复制 + 删除 */
  cutSelected(): void
  /** 粘贴剪贴板中的块（偏移 12px 叠放，粘贴后选中副本） */
  pasteClipboard(): void
  /** 旋转选中块（delta 度，顺时针） */
  rotateSelected(delta: number): void
  /** 翻转选中块（h = 水平 / v = 垂直） */
  flipSelected(axis: 'h' | 'v'): void
  /** 组合选中块（至少 2 块） */
  groupSelected(): void
  /** 取消组合 */
  ungroupSelected(): void
  /** 层级：置顶（移到末尾）/ 置底（移到开头）；多选整组一起搬且保持相对顺序 */
  moveLayer(toTop: boolean): void
  /** 层级单步移动（delta = +1 上移一层 / -1 下移一层；块数组尾 = 顶层） */
  moveLayerStep(delta: number): void
  /** 再制选中块：原样偏移 12px 叠放；多选整组再制并选中副本 */
  duplicateBlock(): void
  /** 对象对齐（多块按整体包围盒；单块对齐到画布） */
  alignSelected(mode: 'left' | 'center' | 'right' | 'top' | 'middle' | 'bottom'): void
  /** 分布（水平 / 垂直）：让相邻块间距相等；需要 3 块以上 */
  distributeSelected(axis: 'h' | 'v'): void
  /** 方向键微调选中块（连续按键合成一次撤销） */
  nudgeSelected(dx: number, dy: number): void
  /** 在当前页之后插入空白页并切过去 */
  addSlide(): void
  /** 删除当前页（仅剩一页时不动；调用方负责禁用菜单项） */
  deleteSlide(): void
  /** 复制当前页（插入到其后） */
  duplicateSlide(): void

  // ---- 播放（installSlidePlay 挂回） ----
  openPlay(): void
  closePlay(): void
  /** 播放覆盖层是否打开（打开时主快捷键只响应翻页） */
  isPlaying(): boolean
}
