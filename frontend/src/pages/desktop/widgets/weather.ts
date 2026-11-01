/**
 * 天气小组件 — 桌面斜向胶囊：仅保留温度与位置，水平斜向错位。
 *
 * 无真实数据源时（默认）显示占位，仅当显式开启演示数据（lib/mock-mode.ts）
 * 时才使用 @/mock/weather 的内置数据。
 */
import { createIcon } from '@/components/md'
import { getMockWeather } from '@/mock/weather'
import { isMockDataEnabled } from '@/lib/mock-mode'
import type { WidgetContext, WidgetInstance } from '@/types/widget'

export function createWeatherWidget(_ctx: WidgetContext): WidgetInstance {
  const demo = isMockDataEnabled() ? getMockWeather() : null
  // 内容层：自带反向旋转抵消外壳斜角，保持水平
  const root = document.createElement('div')
  root.className = 'widget-weather'
  if (!demo) root.classList.add('is-placeholder')

  // ---- 天气图标块（斜轴一端）----
  const iconBlock = document.createElement('div')
  iconBlock.className = 'w-weather-icon-block'
  const icon = createIcon(demo ? demo.icon : 'cloud_off')
  icon.classList.add('w-weather-icon')
  iconBlock.appendChild(icon)
  root.appendChild(iconBlock)

  // ---- 温度块（斜轴另一端）----
  const tempBlock = document.createElement('div')
  tempBlock.className = 'w-weather-temp-block'
  const temp = document.createElement('div')
  temp.className = 'w-weather-temp'
  temp.textContent = demo && Number.isFinite(demo.temp) ? `${demo.temp}°` : '--'
  tempBlock.appendChild(temp)
  root.appendChild(tempBlock)

  return { root }
}
