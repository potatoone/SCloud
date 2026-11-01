/**
 * 编辑器顶栏容器约定 + 格式区「按可用宽度自动收纳」（布局见 _editor.css 的
 * .scloud-editor-toolbar）。
 *
 * 顶栏分三栏：
 * - keys    左栏关键功能区：保存（圆形）/ 撤销 / 重做 / 打印 / 导出，
 *           固定不换行，**永不收纳**
 * - fmt     中栏格式区：格式按钮按功能分组（.scloud-editor-sep 分隔），
 *           宽度不足时按优先级自动收纳（见 ToolbarPriority / installToolbarAutoFit）
 * - actions 右栏操作区：下载 / 模式切换 / 收起工具栏，固定不换行、始终靠右，**永不收纳**
 *
 * 编辑器实现（md 格式栏、doc / sheet / slide 编辑器的格式组与撤销导出等）
 * 统一用本函数取容器，避免依赖某个按钮作锚点（按钮可能被隐藏或改序）。
 */

export type EditorToolbarHost = 'keys' | 'fmt' | 'actions'

/** 取顶栏内的容器；未找到（旧结构 / 已在容器内）时回退到工具栏本身 */
export function toolbarHost(toolbar: HTMLElement, which: EditorToolbarHost): HTMLElement {
  return toolbar.querySelector<HTMLElement>('.scloud-editor-' + which) ?? toolbar
}

// ============================================================
// 格式区：按可用宽度自动收纳
// ============================================================

/**
 * 工具栏项优先级（只对格式区 fmt 内的项有效，keys / actions 常驻）：
 * - 0：主要格式，**永不收起**（加粗 / 斜体 / 段落样式…）
 * - 1：常用，窗口偏窄时才收
 * - 2：次要，中等宽度就收
 * - 3：最次要，稍窄即收（字号 / 边框 / 换行…）
 *
 * 标的是"先后顺序"，不是宽度断点 —— 具体收到哪一档由实测宽度决定
 * （见 installToolbarAutoFit），所以拖窗口不会出现"溢出被裁掉"的中间态。
 */
export type ToolbarPriority = 0 | 1 | 2 | 3

/** 收纳档位上限（data-fit 取值 0..3；0 = 全部显示，3 = 只留优先级 0） */
const MAX_FIT = 3

/** 给格式区的项（按钮或组容器）标记优先级；标在组容器上则整组一起收 */
export function markToolbarPriority(el: HTMLElement, priority: ToolbarPriority): void {
  el.dataset.toolbarPriority = String(priority)
}

/**
 * 安装「按可用宽度自动收纳」：格式区放不下时逐级收起低优先级的项，直到不再溢出。
 *
 * 溢出判定用 scrollHeight / clientHeight —— 格式区最多两行（max-height + overflow:hidden），
 * 放不下就会**被裁掉**，用户既看不到也不知道被收了什么；这里改成主动收纳。
 *
 * 观察的是**格式区自身宽度**而不是视口 / 工具栏：编辑器跑在窗口里，视口宽 ≠ 窗口宽
 * （用 media query 会在窄窗口 + 大屏时判断错），而工具栏宽度恒为 100%、不会变化，
 * 只有格式区宽度会随 keys / actions 的占位变化 —— 它才是真正的"可用宽度"。
 *
 * @returns 解绑函数（编辑器卸载时调用）
 */
export function installToolbarAutoFit(toolbar: HTMLElement): () => void {
  const fmt = toolbar.querySelector<HTMLElement>('.scloud-editor-fmt')
  if (!fmt) return () => {}

  /** 格式区是否溢出（内容超过两行 → 被 overflow:hidden 裁掉） */
  const overflows = (): boolean => fmt.scrollHeight > fmt.clientHeight + 1

  let raf = 0
  let lastWidth = -1

  const recompute = (): void => {
    raf = 0
    // 从"全显示"起逐级收紧，取第一个放得下的档位
    for (let fit = 0; fit <= MAX_FIT; fit++) {
      toolbar.dataset.fit = String(fit)
      if (!overflows()) return
    }
    // 收到底仍溢出（窗口极窄）：保持最高档
  }

  const schedule = (): void => {
    if (raf) return
    raf = requestAnimationFrame(recompute)
  }

  const observer = new ResizeObserver((entries) => {
    const width = entries[0]?.contentRect.width ?? 0
    // 只响应宽度变化：档位切换会改变格式区高度，一并响应会自激
    if (Math.abs(width - lastWidth) < 1) return
    lastWidth = width
    schedule()
  })
  observer.observe(fmt)
  schedule() // 首次：装配完成后量一次

  return () => {
    observer.disconnect()
    if (raf) cancelAnimationFrame(raf)
  }
}
