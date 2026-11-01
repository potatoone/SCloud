/**
 * History Stack — 文件页历史栈（仅用于 UI 按钮状态）。
 */

export interface HistoryStack {
  paths: string[]
  index: number
}

export function createHistoryStack(initial: string): HistoryStack {
  return { paths: [initial], index: 0 }
}

export function historyPush(h: HistoryStack, path: string): void {
  h.paths = h.paths.slice(0, h.index + 1)
  h.paths.push(path)
  h.index = h.paths.length - 1
}

export function historyCanBack(h: HistoryStack): boolean { return h.index > 0 }
export function historyCanForward(h: HistoryStack): boolean { return h.index < h.paths.length - 1 }

export function historyBack(h: HistoryStack): string | null {
  if (!historyCanBack(h)) return null
  h.index--
  return h.paths[h.index]
}

export function historyForward(h: HistoryStack): string | null {
  if (!historyCanForward(h)) return null
  h.index++
  return h.paths[h.index]
}

/** 在历史栈中查找路径并移动索引，找不到则追加 */
export function historySeek(h: HistoryStack, path: string): void {
  const idx = h.paths.indexOf(path)
  if (idx >= 0) {
    h.index = idx
  } else {
    historyPush(h, path)
  }
}
