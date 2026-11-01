/**
 * Desktop Widget Registry — 桌面小组件注册表。
 *
 * 新增一个小组件只需两步：
 * 1. 在 ./widgets/ 下实现 createXxxWidget(ctx): WidgetInstance
 * 2. 在下方 WIDGET_REGISTRY 中登记元信息（含 i18n key、默认/边界尺寸）
 *
 * 右键菜单「添加小组件」与组件层渲染均从此表驱动。
 */
import type { WidgetDefinition, WidgetKind } from '@/types/widget'

import { createClockWidget } from './widgets/clock'
import { createWeatherWidget } from './widgets/weather'
import { createCalendarWidget } from './widgets/calendar'
import { createStorageWidget } from './widgets/storage'
import { createNotesWidget } from './widgets/notes'

export const WIDGET_REGISTRY: WidgetDefinition[] = [
  {
    kind: 'clock',
    nameKey: 'widget.clock.name',
    icon: 'schedule',
    defaultSize: { w: 200, h: 200 },
    minSize: { w: 160, h: 160 },
    maxSize: { w: 320, h: 320 },
    create: createClockWidget,
  },
  {
    kind: 'weather',
    nameKey: 'widget.weather.name',
    icon: 'wb_sunny',
    defaultSize: { w: 156, h: 105 },
    minSize: { w: 120, h: 81 },
    maxSize: { w: 344, h: 232 },
    create: createWeatherWidget,
  },
  {
    kind: 'calendar',
    nameKey: 'widget.calendar.name',
    icon: 'calendar_month',
    defaultSize: { w: 210, h: 218 },
    minSize: { w: 180, h: 187 },
    maxSize: { w: 420, h: 420 },
    create: createCalendarWidget,
  },
  {
    kind: 'storage',
    nameKey: 'widget.storage.name',
    icon: 'cloud',
    defaultSize: { w: 150, h: 150 },
    minSize: { w: 124, h: 124 },
    maxSize: { w: 320, h: 320 },
    create: createStorageWidget,
  },
  {
    kind: 'notes',
    nameKey: 'widget.notes.name',
    icon: 'edit_note',
    defaultSize: { w: 230, h: 180 },
    minSize: { w: 170, h: 130 },
    maxSize: { w: 420, h: 400 },
    create: createNotesWidget,
  },
]

/** 按类型查定义（未知类型返回 undefined，渲染时跳过） */
export function getWidgetDef(kind: WidgetKind): WidgetDefinition | undefined {
  return WIDGET_REGISTRY.find((d) => d.kind === kind)
}
