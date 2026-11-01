/**
 * Clipboard Store — 复制/剪切剪贴板状态。
 */
import { createStore, type Store } from '@/core/store'
import type { FileNode } from '@/types/file'

interface ClipboardState {
  nodes: FileNode[]
  mode: 'copy' | 'cut' | null
  sourcePath: string
}

export const clipboardStore: Store<ClipboardState> = createStore<ClipboardState>({
  nodes: [],
  mode: null,
  sourcePath: '/',
})

export const clipboard = {
  get nodes() { return clipboardStore.get().nodes },
  get mode() { return clipboardStore.get().mode },
  get sourcePath() { return clipboardStore.get().sourcePath },

  set(nodes: FileNode[], mode: 'copy' | 'cut', sourcePath: string) {
    clipboardStore.set({ nodes, mode, sourcePath })
  },

  clear() {
    clipboardStore.set({ nodes: [], mode: null, sourcePath: '/' })
  },

  hasItems() {
    return clipboardStore.get().nodes.length > 0 && clipboardStore.get().mode !== null
  },
}
