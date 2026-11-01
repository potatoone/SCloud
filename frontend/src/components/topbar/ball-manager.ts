/**
 * Ball Manager — 顶部栏球体互斥展开管理。
 *
 * 各 widget 在 expand() 后调用 registerActiveBall，确保同时只有一个球展开。
 * ESC 键或外部点击时调用 collapseAllBalls 收起所有球。
 */

/** 当前展开的球引用（互斥展开） */
let activeBallElement: HTMLElement | null = null

/**
 * 注册球的展开事件到全局互斥管理器。
 * 各 widget 在 expand() 后调用此函数，确保同时只有一个球展开。
 */
export function registerActiveBall(ballEl: HTMLElement): void {
  // 如果已有其他球展开，派发事件让它自己执行 collapse 逻辑
  if (activeBallElement && activeBallElement !== ballEl) {
    activeBallElement.dispatchEvent(new CustomEvent('ball-collapse', { bubbles: true }))
  }
  activeBallElement = ballEl
}

/** 取消注册当前活跃球 */
export function unregisterActiveBall(ballEl: HTMLElement): void {
  if (activeBallElement === ballEl) {
    activeBallElement = null
  }
}

/** 收起所有已展开的球（供外部点击 / ESC 键调用） */
export function collapseAllBalls(): void {
  if (activeBallElement) {
    activeBallElement.classList.remove('expanded')
    activeBallElement.dispatchEvent(new CustomEvent('ball-collapse', { bubbles: true }))
    activeBallElement = null
  }
}
