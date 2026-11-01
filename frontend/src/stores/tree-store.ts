/**
 * Tree Store — 目录树展开状态。
 * 持久化展开的节点 id 列表到 localStorage。
 */
import { createPersistedStore, type Store } from '@/core/store'

interface TreeState {
  expanded: Set<string>
}

export const treeStore: Store<TreeState> = createPersistedStore<TreeState>(
  'scloud-tree-store',
  { expanded: new Set<string>() },
  {
    // Set → 数组序列化
    serialize: (state) => ({
      expanded: state.expanded instanceof Set ? Array.from(state.expanded) : [],
    }),
    // 数组 → Set 反序列化
    deserialize: (raw) => ({
      expanded: new Set(Array.isArray(raw.expanded) ? raw.expanded : []),
    }),
  },
)

export const tree = {
  get expanded() { return treeStore.get().expanded },

  toggle(id: string) {
    const next = new Set(treeStore.get().expanded)
    if (next.has(id)) {
      next.delete(id)
    } else {
      next.add(id)
    }
    treeStore.set({ expanded: next })
  },

  expand(id: string) {
    const state = treeStore.get()
    if (state.expanded.has(id)) return
    const next = new Set(state.expanded)
    next.add(id)
    treeStore.set({ expanded: next })
  },

  collapse(id: string) {
    const state = treeStore.get()
    if (!state.expanded.has(id)) return
    const next = new Set(state.expanded)
    next.delete(id)
    treeStore.set({ expanded: next })
  },

  setExpanded(ids: string[]) {
    treeStore.set({ expanded: new Set(ids) })
  },

  isExpanded(id: string) {
    return treeStore.get().expanded.has(id)
  },

  collapseAll() {
    treeStore.set({ expanded: new Set() })
  },
}
