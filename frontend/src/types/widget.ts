/**
 * 桌面小组件类型定义。
 *
 * 分层职责：
 * - WidgetConfig   — 可序列化的实例配置（持久化到 localStorage）
 * - WidgetContext  — 小组件运行时上下文（由 widget-layer 注入）
 * - WidgetInstance — 工厂函数的产物（DOM + 生命周期回调）
 * - WidgetDefinition — 注册表条目（元信息 + 工厂）
 */

/** 尺寸（px） */
export interface WidgetSize {
  w: number
  h: number
}

/** 小组件类型标识（新增类型需同步 widget-registry.ts 与 i18n 文案） */
export type WidgetKind = 'clock' | 'weather' | 'calendar' | 'storage' | 'notes'

/** 小组件实例的持久化配置 */
export interface WidgetConfig {
  /** 实例唯一 ID */
  id: string
  /** 小组件类型 */
  kind: WidgetKind
  /** 相对小组件层左上角的坐标（px） */
  x: number
  y: number
  /** 尺寸（px） */
  w: number
  h: number
  /** 组件自定义数据（如便签文本），由各组件自行解释 */
  data?: Record<string, string>
}

/** 小组件运行时上下文（由 widget-layer 创建并注入） */
export interface WidgetContext {
  /** 实例配置快照（创建时刻） */
  config: WidgetConfig
  /** 写入自定义数据（合并进 config.data 并持久化） */
  setData(patch: Record<string, string>): void
}

/** 小组件实例（工厂函数返回值） */
export interface WidgetInstance {
  /** 内容根节点（由 widget-layer 挂到卡片 body 内） */
  root: HTMLElement
  /** 尺寸变化通知（卡片 body 之外的尺寸为组件外框尺寸） */
  onResize?(w: number, h: number): void
  /** 销毁回调：清理定时器 / 事件监听 */
  destroy?(): void
}

/** 小组件定义（注册表条目） */
export interface WidgetDefinition {
  /** 类型标识 */
  kind: WidgetKind
  /** 名称 i18n key */
  nameKey: string
  /** 图标名（经 createIcon 映射为 Remix Icon） */
  icon: string
  /** 默认尺寸 */
  defaultSize: WidgetSize
  /** 最小 / 最大尺寸（拖拽缩放的边界） */
  minSize: WidgetSize
  maxSize: WidgetSize
  /** 工厂函数 */
  create(ctx: WidgetContext): WidgetInstance
}
