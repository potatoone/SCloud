/**
 * File Store — 文件列表状态管理。
 *
 * 管理：
 * - 当前浏览路径
 * - 选中状态（单选 / Ctrl 多选 / Shift 范围选）
 * - 排序设置（持久化到 localStorage）
 *
 * 视图模式（list/grid）由 ui-store 管理，此处不重复。
 */
import { createPersistedStore, type Store } from '@/core/store'
import type { SortKey, SortDir } from '@/lib/constants'

interface FileState {
  /** 当前浏览路径 */
  currentPath: string
  /** 选中的节点 id 集合 */
  selectedIds: Set<string>
  /** 最后选中的节点 id（用于 Shift 范围选起点） */
  lastSelectedId: string | null
  /** 排序字段（持久化） */
  sortBy: SortKey
  /** 排序方向（持久化） */
  sortDir: SortDir
}

export const fileStore: Store<FileState> = createPersistedStore<FileState>(
  'scloud-file-store',
  {
    currentPath: '/',
    selectedIds: new Set<string>(),
    lastSelectedId: null,
    sortBy: 'name',
    sortDir: 'asc',
  },
  {
    // 只持久化排序设置
    partialize: (state) => ({
      sortBy: state.sortBy,
      sortDir: state.sortDir,
    }),
  },
)

/** 便捷方法 */
export const fileState = {
  get currentPath() { return fileStore.get().currentPath },
  get selectedIds() { return fileStore.get().selectedIds },
  get lastSelectedId() { return fileStore.get().lastSelectedId },
  get sortBy() { return fileStore.get().sortBy },
  get sortDir() { return fileStore.get().sortDir },

  /** 设置当前路径（自动清除选中） */
  setPath(path: string) {
    const state = fileStore.get()
    // 同路径早退的前提是选中态已为空:重复导航到当前目录(如侧栏/面包屑再点)
    // 也必须清掉残留选中,避免 UI 显示"已选 N 项"但上下文已不一致。
    if (state.currentPath === path && state.selectedIds.size === 0 && state.lastSelectedId === null) return
    fileStore.set({ currentPath: path, selectedIds: new Set(), lastSelectedId: null })
  },

  /** 单选 */
  select(id: string) {
    fileStore.set({ selectedIds: new Set([id]), lastSelectedId: id })
  },

  /** 多选 */
  selectMultiple(ids: string[]) {
    const next = new Set(fileStore.get().selectedIds)
    ids.forEach((id) => next.add(id))
    fileStore.set({ selectedIds: next, lastSelectedId: ids[ids.length - 1] ?? null })
  },

  /** 切换选中（Ctrl+Click） */
  toggleSelect(id: string) {
    const next = new Set(fileStore.get().selectedIds)
    if (next.has(id)) {
      next.delete(id)
    } else {
      next.add(id)
    }
    fileStore.set({ selectedIds: next, lastSelectedId: id })
  },

  /** 范围选择（Shift+Click） */
  selectRange(startId: string, endId: string, allIds: string[]) {
    const startIdx = allIds.indexOf(startId)
    const endIdx = allIds.indexOf(endId)
    if (startIdx === -1 || endIdx === -1) return
    const from = Math.min(startIdx, endIdx)
    const to = Math.max(startIdx, endIdx)
    const range = allIds.slice(from, to + 1)
    const next = new Set(fileStore.get().selectedIds)
    range.forEach((id) => next.add(id))
    fileStore.set({ selectedIds: next, lastSelectedId: endId })
  },

  /** 全选 */
  selectAll(ids: string[]) {
    fileStore.set({ selectedIds: new Set(ids), lastSelectedId: ids[ids.length - 1] ?? null })
  },

  /** 替换选中集合（拖拽框选用） */
  setSelection(ids: string[]) {
    fileStore.set({ selectedIds: new Set(ids), lastSelectedId: ids[ids.length - 1] ?? null })
  },

  /** 清除选中 */
  clearSelection() {
    fileStore.set({ selectedIds: new Set(), lastSelectedId: null })
  },

  /** 是否选中 */
  isSelected(id: string) {
    return fileStore.get().selectedIds.has(id)
  },

  /** 设置排序 */
  setSortBy(by: SortKey) { fileStore.set({ sortBy: by }) },
  setSortDir(dir: SortDir) { fileStore.set({ sortDir: dir }) },
  toggleSortDir() {
    const dir = fileStore.get().sortDir
    fileStore.set({ sortDir: dir === 'asc' ? 'desc' : 'asc' })
  },
  setSort(by: SortKey, dir: SortDir) { fileStore.set({ sortBy: by, sortDir: dir }) },
}
