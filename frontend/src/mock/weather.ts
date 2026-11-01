/**
 * 天气模拟数据 — 顶部状态栏天气球与桌面天气小组件共用。
 *
 * 注意：本模块返回的是编造的演示数据，调用方必须先经
 * `isMockDataEnabled()`（lib/mock-mode.ts）判断，仅在显式开启演示数据时使用，
 * 否则应显示占位（"--" / "数据源未配置"）。后续接入真实天气接口时，
 * 只需替换本模块的 getMockWeather 实现，调用方无需改动。
 */
import { t } from '@/stores/i18n-store'

/** 每日预报项 */
export interface DailyForecast {
  day: string
  date: string
  icon: string
  tempHigh: number
  tempLow: number
  precipDay: number     // 白天降水量 mm
  precipNight: number   // 夜间降水量 mm
  aqi: number
  windDay: number       // 白天风速 m/s
  windNight: number     // 夜间风速 m/s
  windDeg: number       // 风向角度（0 = 北风）
}

/** 每小时预报项 */
export interface HourlyForecast {
  hour: string
  icon: string
  temp: number
  pop: number
  aqi: number
  windSpeed: number
  windDeg: number
}

export interface WeatherData {
  city: string
  updatedAt: string
  temp: number
  feelsLike: number
  tempHigh: number
  tempLow: number
  condition: string
  icon: string
  humidity: number
  wind: string
  uvIndex: number
  aqi: number
  forecast: DailyForecast[]
  hourly: HourlyForecast[]
}

/** 获取模拟天气数据（文案随当前语言） */
export function getMockWeather(): WeatherData {
  const now = new Date()
  const updatedAt = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`
  return {
    city: t('lockscreen.city'),
    updatedAt,
    temp: 26,
    feelsLike: 27,
    tempHigh: 28,
    tempLow: 18,
    condition: t('lockscreen.condition'),
    icon: 'wb_sunny',
    humidity: 45,
    wind: t('lockscreen.windDesc'),
    uvIndex: 6,
    aqi: 52,
    forecast: [
      { day: t('weather.today'), date: '7/19', icon: 'wb_sunny', tempHigh: 28, tempLow: 18, precipDay: 2.6, precipNight: 2.9, aqi: 52, windDay: 2.6, windNight: 2.9, windDeg: 135 },
      { day: t('weather.tomorrow'), date: '7/20', icon: 'partly_cloudy_day', tempHigh: 26, tempLow: 16, precipDay: 3.1, precipNight: 4.2, aqi: 68, windDay: 3.1, windNight: 4.2, windDeg: 160 },
      { day: t('weather.dayAfter'), date: '7/21', icon: 'cloud', tempHigh: 24, tempLow: 14, precipDay: 0, precipNight: 1.6, aqi: 45, windDay: 0, windNight: 1.6, windDeg: 90 },
      { day: t('lockscreen.weekThu'), date: '7/22', icon: 'rainy', tempHigh: 21, tempLow: 13, precipDay: 4.7, precipNight: 2.2, aqi: 36, windDay: 4.7, windNight: 2.2, windDeg: 200 },
      { day: t('lockscreen.weekFri'), date: '7/23', icon: 'thunderstorm', tempHigh: 19, tempLow: 12, precipDay: 1.8, precipNight: 2.1, aqi: 28, windDay: 1.8, windNight: 2.1, windDeg: 240 },
    ],
    hourly: [
      { hour: t('weather.now'), icon: 'wb_sunny', temp: 26, pop: 0, aqi: 52, windSpeed: 12, windDeg: 135 },
      { hour: '14:00', icon: 'wb_sunny', temp: 27, pop: 0, aqi: 55, windSpeed: 11, windDeg: 140 },
      { hour: '15:00', icon: 'partly_cloudy_day', temp: 26, pop: 0, aqi: 58, windSpeed: 10, windDeg: 150 },
      { hour: '16:00', icon: 'partly_cloudy_day', temp: 25, pop: 10, aqi: 60, windSpeed: 12, windDeg: 160 },
      { hour: '17:00', icon: 'cloud', temp: 23, pop: 20, aqi: 62, windSpeed: 14, windDeg: 170 },
      { hour: '18:00', icon: 'cloud', temp: 21, pop: 30, aqi: 65, windSpeed: 15, windDeg: 180 },
      { hour: '19:00', icon: 'rainy', temp: 19, pop: 60, aqi: 48, windSpeed: 18, windDeg: 200 },
      { hour: '20:00', icon: 'rainy', temp: 18, pop: 70, aqi: 42, windSpeed: 20, windDeg: 215 },
      { hour: '21:00', icon: 'rainy', temp: 17, pop: 50, aqi: 38, windSpeed: 17, windDeg: 220 },
      { hour: '22:00', icon: 'partly_cloudy_night', temp: 16, pop: 20, aqi: 35, windSpeed: 14, windDeg: 225 },
    ],
  }
}
