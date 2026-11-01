/**
 * Widget Store — 桌面小组件配置的持久化状态管理。
 *
 * 仅存储「有哪些小组件、各自位置/尺寸/自定义数据」，
 * 渲染与交互由 pages/desktop/widget-layer.ts 负责。
 * 位置/尺寸的写操作不会触发小组件重建（layer 按 id 增量同步）。
 */
import { createPersistedStore, type Store } from '@/core/store'
import { STORAGE_KEYS } from '@/lib/constants'
import { genId } from '@/lib/utils'
import type { WidgetConfig, WidgetKind, WidgetSize } from '@/types/widget'

interface WidgetState {
  widgets: WidgetConfig[]
}

export const widgetStore: Store<WidgetState> = createPersistedStore<WidgetState>(
  STORAGE_KEYS.widgets,
  { widgets: [] },
)

/** 按 id 局部更新（不改数组顺序，避免触发重建判断误判） */
function patchWidget(id: string, patch: Partial<WidgetConfig>): void {
  widgetStore.set((s) => ({
    widgets: s.widgets.map((w) => (w.id === id ? { ...w, ...patch } : w)),
  }))
}

export const widgetActions = {
  /** 当前全部小组件配置（按添加顺序） */
  list(): WidgetConfig[] {
    return widgetStore.get().widgets
  },

  /** 同类型已存在的实例数量（用于「添加小组件」菜单灰显已添加项） */
  countOf(kind: WidgetKind): number {
    return widgetStore.get().widgets.filter((w) => w.kind === kind).length
  },

  /**
   * 添加一个小组件。
   *
   * 每种类型只允许一个实例：已存在同类型时不再添加。
   * @param kind 小组件类型
   * @param rect 初始位置与尺寸
   * @returns 新实例的配置；已存在同类型时返回 null（由调用方提示）
   */
  add(kind: WidgetKind, rect: { x: number; y: number } & WidgetSize): WidgetConfig | null {
    if (widgetStore.get().widgets.some((w) => w.kind === kind)) return null
    const config: WidgetConfig = { id: genId(), kind, ...rect }
    widgetStore.set((s) => ({ widgets: [...s.widgets, config] }))
    return config
  },

  /** 移动（拖拽结束时调用） */
  move(id: string, x: number, y: number): void {
    patchWidget(id, { x, y })
  },

  /** 缩放（拖拽结束时调用） */
  resize(id: string, w: number, h: number): void {
    patchWidget(id, { w, h })
  },

  /** 写入组件自定义数据（合并，不清空已有字段） */
  setData(id: string, patch: Record<string, string>): void {
    widgetStore.set((s) => ({
      widgets: s.widgets.map((w) =>
        w.id === id ? { ...w, data: { ...(w.data || {}), ...patch } } : w,
      ),
    }))
  },

  /** 移除单个小组件 */
  remove(id: string): void {
    widgetStore.set((s) => ({ widgets: s.widgets.filter((w) => w.id !== id) }))
  },

  /** 清空全部小组件 */
  clear(): void {
    widgetStore.set({ widgets: [] })
  },
}
