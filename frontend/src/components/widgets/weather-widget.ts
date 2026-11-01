/**
 * 天气新闻组件 — 顶部状态栏胶囊球 + 左滑展开卡片 (v4.0)。
 *
 * - 收缩态：胶囊形（图标 + 温度），surface-container-highest 背景。
 * - 点击：卡片 fixed 对齐屏幕左侧，从左侧滑出展开。
 *   卡片挂到浮层面板层 `lib/panel-layer.ts`，因此与其它浮层一样、边框模式下
 *   由该层按内容区形状裁剪（贴边两角取直角），模糊模式由 _blur.css 加毛玻璃。
 * - 卡片内含三个切换按钮：天气 & 资讯 / 系统信息 / 日历。
 * - 再次点击 / 点击外部 / ESC：左滑收起。
 * - 互斥展开：通过 app-shell 的 registerActiveBall 实现。
 * - MD3 Expressive 实体卡片。
 */
import '@/components/md'
import { createIcon, iconHTML, iconClass } from '@/components/md'
import { registerActiveBall, unregisterActiveBall } from '@/components/topbar/ball-manager'
import { snapPanelEdges } from '@/lib/pixel-snap'
import { getPanelLayer } from '@/lib/panel-layer'
import { auth } from '@/stores/auth-store'
import { router } from '@/core/router'
import { formatSize } from '@/lib/utils'
import { getMockWeather, type WeatherData } from '@/mock/weather'
import { isMockDataEnabled } from '@/lib/mock-mode'
import { t } from '@/stores/i18n-store'
import { createCalendarPanel } from '@/components/widgets/calendar-widget'

/** AQI 等级 */
function aqiLevel(aqi: number): { label: string; color: string } {
  if (aqi <= 50) return { label: t('weather.aqiGood'), color: '#4caf50' }
  if (aqi <= 100) return { label: t('weather.aqiModerate'), color: '#ffeb3b' }
  if (aqi <= 150) return { label: t('weather.aqiLight'), color: '#ff9800' }
  if (aqi <= 200) return { label: t('weather.aqiMedium'), color: '#f44336' }
  return { label: t('weather.aqiHeavy'), color: '#9c27b0' }
}

// ============================================================
// 天气场景主题色
// ============================================================

interface WeatherTheme {
  accent: string
  bg: string        // 夜间模式场景底色
  bgLight: string   // 日间模式场景底色
}

function getWeatherTheme(icon: string): WeatherTheme {
  // 场景底色：夜间深色 / 日间浅色，由 CSS 依 :root.dark 自动选择
  const themes: Record<string, WeatherTheme> = {
    'wb_sunny':            { accent: '#FFB74D', bg: '#46381e', bgLight: '#FFF8E1' },
    'partly_cloudy_day':   { accent: '#64B5F6', bg: '#2a3947', bgLight: '#E3F2FD' },
    'cloud':               { accent: '#B0BEC5', bg: '#30333a', bgLight: '#F5F5F5' },
    'rainy':               { accent: '#64B5F6', bg: '#232e3a', bgLight: '#E3F2FD' },
    'thunderstorm':        { accent: '#FFD54F', bg: '#2b2b31', bgLight: '#ECEFF1' },
    'ac_unit':             { accent: '#81D4FA', bg: '#263844', bgLight: '#E1F5FE' },
    'foggy':               { accent: '#B0BEC5', bg: '#33363b', bgLight: '#F5F5F5' },
    'partly_cloudy_night': { accent: '#9FA8DA', bg: '#252a40', bgLight: '#E8EAF6' },
  }
  return themes[icon] || themes['wb_sunny']
}

// ============================================================
// 天气场景动画 — SMIL 驱动的真实 SVG DOM
// ============================================================

/** 云朵路径 (≈60×28) */
const CLOUD_PATH = 'M0,25 C-8,25 -8,12 2,10 C0,0 15,-3 22,5 C28,-5 48,-3 50,8 C60,6 65,20 55,25 Z'

/** 漂浮云朵：从左到右循环移动，begin 为负值使初始位置随机分布 */
function driftCloud(y: number, scale: number, fill: string, opacity: number, dur: number, delay: number): string {
  return `<g><g transform="scale(${scale})"><path d="${CLOUD_PATH}" fill="${fill}" fill-opacity="${opacity}"/></g><animateTransform attributeName="transform" type="translate" values="-220,${y};620,${y}" dur="${dur}s" begin="-${delay}s" repeatCount="indefinite"/></g>`
}

/** 静态云朵层（不移动，用于雨/雪顶部云层） */
function staticCloud(y: number, scale: number, fill: string, opacity: number): string {
  return `<g transform="translate(0 ${y}) scale(${scale})"><path d="${CLOUD_PATH}" fill="${fill}" fill-opacity="${opacity}"/></g>`
}

/** 生成雨滴粒子 */
function genRain(count: number, color: string, opacity: number): string {
  const drops: string[] = []
  for (let i = 0; i < count; i++) {
    const x = 10 + (i * 13.7) % 380
    const delay = ((i * 0.17) % 1.5).toFixed(2)
    const dur = (0.6 + (i % 4) * 0.12).toFixed(2)
    const len = 10 + (i % 3) * 4
    drops.push(
      `<g><line x1="0" y1="0" x2="-1.5" y2="${len}" stroke="${color}" stroke-opacity="${opacity}" stroke-width="1.2" stroke-linecap="round"/>` +
      `<animateTransform attributeName="transform" type="translate" values="${x},-30;${x - 18},640" dur="${dur}s" begin="-${delay}s" repeatCount="indefinite"/></g>`
    )
  }
  return drops.join('')
}

/** 生成雪花粒子（带左右摇摆） */
function genSnow(count: number, color: string, opacity: number): string {
  const flakes: string[] = []
  for (let i = 0; i < count; i++) {
    const x = 15 + (i * 17.3) % 370
    const delay = ((i * 0.31) % 3).toFixed(2)
    const dur = (3 + (i % 4) * 0.8).toFixed(1)
    const r = 2 + (i % 3)
    const sway = 8 + (i % 5) * 3
    flakes.push(
      `<g><circle r="${r}" fill="${color}" fill-opacity="${opacity}"/>` +
      `<animateTransform attributeName="transform" type="translate" values="${x},-20;${x - sway},320;${x + sway},640" ` +
      `dur="${dur}s" begin="-${delay}s" repeatCount="indefinite" calcMode="spline" keySplines="0.4 0 0.6 1;0.4 0 0.6 1" keyTimes="0;0.5;1"/></g>`
    )
  }
  return flakes.join('')
}

/** 创建天气场景 SVG (带 SMIL 动画) */
function createWeatherScene(icon: string): SVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 400 600')
  svg.setAttribute('preserveAspectRatio', 'xMidYMid slice')
  svg.classList.add('scloud-weather-scene')

  const scenes: Record<string, string> = {
    // 晴天 — 太阳脉动 + 光线旋转 + 山脉剪影
    'wb_sunny': `
      <defs>
        <radialGradient id="sun-bg" cx="50%" cy="22%" r="55%">
          <stop offset="0%" stop-color="#FFD54F" stop-opacity="0.28"/>
          <stop offset="50%" stop-color="#FFB300" stop-opacity="0.08"/>
          <stop offset="100%" stop-color="#FF8F00" stop-opacity="0"/>
        </radialGradient>
        <linearGradient id="mt-far" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#FFB300" stop-opacity="0.05"/>
          <stop offset="100%" stop-color="#BF360C" stop-opacity="0.13"/>
        </linearGradient>
        <linearGradient id="mt-near" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#BF360C" stop-opacity="0.09"/>
          <stop offset="100%" stop-color="#8E0000" stop-opacity="0.19"/>
        </linearGradient>
      </defs>
      <rect width="400" height="600" fill="url(#sun-bg)"/>
      <circle cx="200" cy="125" r="65" fill="#FFC107" fill-opacity="0.05">
        <animate attributeName="r" values="58;78;58" dur="5s" repeatCount="indefinite" calcMode="spline" keySplines="0.4 0 0.6 1;0.4 0 0.6 1" keyTimes="0;0.5;1"/>
        <animate attributeName="fill-opacity" values="0.05;0.02;0.05" dur="5s" repeatCount="indefinite"/>
      </circle>
      <circle cx="200" cy="125" r="36" fill="#FFD54F" fill-opacity="0.1"/>
      <g transform="translate(200 125)">
        <g stroke="#FFB300" stroke-opacity="0.09" stroke-width="2.5" stroke-linecap="round">
          <line y1="-50" y2="-70"/><line y1="50" y2="70"/>
          <line x1="-50" x2="-70"/><line x1="50" x2="70"/>
          <line x1="-35" y1="-35" x2="-49" y2="-49"/>
          <line x1="35" y1="35" x2="49" y2="49"/>
          <line x1="35" y1="-35" x2="49" y2="-49"/>
          <line x1="-35" y1="35" x2="-49" y2="49"/>
          <animateTransform attributeName="transform" type="rotate" from="0" to="360" dur="45s" repeatCount="indefinite"/>
        </g>
      </g>
      <path d="M0,440 L48,375 L88,405 L138,335 L185,375 L235,345 L285,385 L335,355 L378,395 L400,380 L400,600 L0,600Z" fill="url(#mt-far)"/>
      <path d="M0,520 L52,465 L96,490 L148,440 L192,475 L248,450 L296,485 L348,460 L392,480 L400,475 L400,600 L0,600Z" fill="url(#mt-near)"/>`,

    // 多云 — 层叠云海漂浮
    'partly_cloudy_day': `
      <defs>
        <linearGradient id="pcd-bg" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#64B5F6" stop-opacity="0.14"/>
          <stop offset="100%" stop-color="#42A5F5" stop-opacity="0.02"/>
        </linearGradient>
        <radialGradient id="pcd-sun" cx="50%" cy="20%" r="30%">
          <stop offset="0%" stop-color="#FFD54F" stop-opacity="0.1"/>
          <stop offset="100%" stop-color="#FFD54F" stop-opacity="0"/>
        </radialGradient>
      </defs>
      <rect width="400" height="600" fill="url(#pcd-bg)"/>
      <circle cx="200" cy="120" r="90" fill="url(#pcd-sun)"/>
      ${driftCloud(70, 1.4, '#90CAF9', 0.1, 35, 0)}
      ${driftCloud(150, 1.1, '#BBDEFB', 0.08, 45, 12)}
      ${driftCloud(250, 1.6, '#64B5F6', 0.07, 55, 5)}
      ${driftCloud(370, 1.2, '#90CAF9', 0.06, 50, 20)}
      ${driftCloud(470, 1.5, '#42A5F5', 0.05, 60, 8)}`,

    // 阴天 — 厚重灰云慢漂
    'cloud': `
      <defs>
        <linearGradient id="cloud-bg" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#9E9E9E" stop-opacity="0.13"/>
          <stop offset="100%" stop-color="#616161" stop-opacity="0.02"/>
        </linearGradient>
      </defs>
      <rect width="400" height="600" fill="url(#cloud-bg)"/>
      ${driftCloud(60, 1.5, '#BDBDBD', 0.1, 50, 0)}
      ${driftCloud(130, 1.3, '#9E9E9E', 0.09, 60, 15)}
      ${driftCloud(220, 1.7, '#757575', 0.07, 45, 8)}
      ${driftCloud(330, 1.4, '#BDBDBD', 0.08, 55, 25)}
      ${driftCloud(440, 1.6, '#9E9E9E', 0.06, 65, 3)}
      ${driftCloud(530, 1.3, '#616161', 0.05, 50, 18)}`,

    // 雨天 — 云层 + 雨滴下落
    'rainy': `
      <defs>
        <linearGradient id="rain-bg" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#64B5F6" stop-opacity="0.13"/>
          <stop offset="100%" stop-color="#1976D2" stop-opacity="0.02"/>
        </linearGradient>
      </defs>
      <rect width="400" height="600" fill="url(#rain-bg)"/>
      ${staticCloud(40, 2.8, '#90CAF9', 0.1)}
      ${staticCloud(75, 2.5, '#64B5F6', 0.08)}
      ${driftCloud(55, 2.2, '#90CAF9', 0.06, 80, 0)}
      ${genRain(35, '#64B5F6', 0.18)}`,

    // 雷暴 — 暗云 + 闪电闪烁 + 雨
    'thunderstorm': `
      <defs>
        <linearGradient id="storm-bg" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#616161" stop-opacity="0.15"/>
          <stop offset="100%" stop-color="#424242" stop-opacity="0.02"/>
        </linearGradient>
        <linearGradient id="bolt-grad" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#FFD54F" stop-opacity="0.3"/>
          <stop offset="100%" stop-color="#FFA000" stop-opacity="0.05"/>
        </linearGradient>
      </defs>
      <rect width="400" height="600" fill="url(#storm-bg)"/>
      ${staticCloud(35, 3.0, '#757575', 0.12)}
      ${staticCloud(70, 2.7, '#616161', 0.1)}
      ${driftCloud(50, 2.3, '#757575', 0.06, 90, 0)}
      <polygon points="210,140 185,230 208,230 175,340 240,210 215,210 235,140" fill="url(#bolt-grad)">
        <animate attributeName="opacity" values="0;0;0;1;0;0;0;0;0.6;0;0;0" dur="7s" repeatCount="indefinite" keyTimes="0;0.25;0.28;0.3;0.33;0.4;0.55;0.57;0.59;0.62;0.65;1"/>
      </polygon>
      ${genRain(25, '#9E9E9E', 0.14)}`,

    // 雪天 — 云层 + 雪花飘落
    'ac_unit': `
      <defs>
        <linearGradient id="snow-bg" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#B0E0E6" stop-opacity="0.15"/>
          <stop offset="100%" stop-color="#87CEEB" stop-opacity="0.02"/>
        </linearGradient>
      </defs>
      <rect width="400" height="600" fill="url(#snow-bg)"/>
      ${staticCloud(40, 2.5, '#B0BEC5', 0.09)}
      ${staticCloud(72, 2.2, '#90A4AE', 0.07)}
      ${driftCloud(55, 2.0, '#B0BEC5', 0.05, 70, 0)}
      ${genSnow(30, '#E0F7FA', 0.22)}`,

    // 雾霾 — 水平雾气漂移
    'foggy': `
      <defs>
        <linearGradient id="fog-bg" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#9E9E9E" stop-opacity="0.1"/>
          <stop offset="100%" stop-color="#757575" stop-opacity="0.01"/>
        </linearGradient>
      </defs>
      <rect width="400" height="600" fill="url(#fog-bg)"/>
      ${[60, 120, 185, 250, 320, 390, 460, 530].map((y, i) =>
        `<g><rect x="0" y="${y}" width="500" height="${14 + i % 3 * 6}" rx="${7 + i % 3 * 3}" fill="#BDBDBD" fill-opacity="${(0.08 - i * 0.005).toFixed(3)}"/>` +
        `<animateTransform attributeName="transform" type="translate" values="-150,0;150,0;-150,0" dur="${20 + i * 5}s" repeatCount="indefinite" calcMode="spline" keySplines="0.4 0 0.6 1;0.4 0 0.6 1" keyTimes="0;0.5;1"/></g>`
      ).join('')}`,

    // 多云(夜) — 月光 + 云层漂浮
    'partly_cloudy_night': `
      <defs>
        <linearGradient id="night-bg" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#5C6BC0" stop-opacity="0.13"/>
          <stop offset="100%" stop-color="#3949AB" stop-opacity="0.02"/>
        </linearGradient>
        <radialGradient id="moon-glow" cx="50%" cy="22%" r="25%">
          <stop offset="0%" stop-color="#E0E0E0" stop-opacity="0.14"/>
          <stop offset="100%" stop-color="#E0E0E0" stop-opacity="0"/>
        </radialGradient>
      </defs>
      <rect width="400" height="600" fill="url(#night-bg)"/>
      <circle cx="200" cy="125" r="80" fill="url(#moon-glow)"/>
      <circle cx="200" cy="125" r="28" fill="#E0E0E0" fill-opacity="0.1"/>
      ${driftCloud(170, 1.4, '#9FA8DA', 0.09, 45, 0)}
      ${driftCloud(270, 1.2, '#7986CB', 0.07, 55, 15)}
      ${driftCloud(410, 1.5, '#9FA8DA', 0.06, 60, 8)}`,
  }

  svg.innerHTML = scenes[icon] || scenes['wb_sunny']
  return svg
}

// ============================================================
// 天气 Tab — 分段卡片 / 数值柱 / 温度曲线
// ============================================================

type SegKind = 'condition' | 'aqi' | 'wind'

interface SegView { id: SegKind; label: string; build: () => HTMLElement }

/** 创建带「天气情况 / 空气质量 / 风况」分段切换的深色预报卡片 */
function createSegCard(headIcon: string, title: string, views: SegView[]): HTMLElement {
  const card = document.createElement('div')
  card.className = 'scloud-wf-card'

  // 头部：图标 + 标题 + 更多按钮
  const head = document.createElement('div')
  head.className = 'scloud-wf-head'
  head.innerHTML = iconHTML(headIcon) + '<span class="scloud-wf-title">' + title + '</span>'
  const more = document.createElement('button')
  more.className = 'scloud-wf-more'
  more.type = 'button'
  more.setAttribute('aria-label', title)
  more.innerHTML = '<i class="scloud-icon ' + iconClass('more_horiz') + '"></i>'
  head.appendChild(more)
  card.appendChild(head)

  // 分段 chips + 视图
  const segs = document.createElement('div')
  segs.className = 'scloud-wf-segs'
  const viewsBox = document.createElement('div')
  viewsBox.className = 'scloud-wf-views'

  const segMap: Partial<Record<SegKind, HTMLButtonElement>> = {}
  const viewMap: Partial<Record<SegKind, HTMLElement>> = {}

  const activate = (id: SegKind) => {
    for (const v of views) {
      segMap[v.id]?.classList.toggle('active', v.id === id)
      viewMap[v.id]?.classList.toggle('active', v.id === id)
    }
  }

  views.forEach((v, i) => {
    const seg = document.createElement('button')
    seg.type = 'button'
    seg.className = 'scloud-wf-seg' + (i === 0 ? ' active' : '')
    seg.textContent = v.label
    seg.addEventListener('click', (e) => {
      e.stopPropagation()
      activate(v.id)
    })
    segs.appendChild(seg)
    segMap[v.id] = seg

    // 用包装容器承载视图，避免覆盖 build() 返回元素自身的布局类（如 .scloud-wf-days 的 flex）
    const holder = document.createElement('div')
    holder.className = 'scloud-wf-view' + (i === 0 ? ' active' : '')
    holder.appendChild(v.build())
    viewsBox.appendChild(holder)
    viewMap[v.id] = holder
  })

  card.appendChild(segs)
  card.appendChild(viewsBox)
  return card
}

/** 单根数值柱：顶部数值 + 柱体（flex 自适应高度）+ 底部标注 */
function dayBar(topVal: string, ratio: number, color: string, footHTML: string): HTMLElement {
  const el = document.createElement('div')
  el.className = 'scloud-wd-chart'
  const h = Math.max(Math.round(Math.min(Math.max(ratio, 0), 1) * 100), 8)
  el.innerHTML =
    '<span class="scloud-wd-val">' + topVal + '</span>' +
    '<div class="scloud-wd-track"><div class="scloud-wd-fill" style="height:' + h + '%;background:' + color + '"></div></div>' +
    '<div class="scloud-wd-foot">' + footHTML + '</div>'
  return el
}

/** 天气图标配色（晴黄 / 云雨蓝 / 灰） */
function weatherTint(icon: string): string {
  switch (icon) {
    case 'wb_sunny': return '#ffd54f'
    case 'partly_cloudy_day': return '#ffd54f'
    case 'partly_cloudy_night': return '#9fa8da'
    case 'thunderstorm': return '#ffd54f'
    case 'ac_unit': return '#81d4fa'
    case 'foggy': return '#b0bec5'
    case 'cloud': return '#b0bec5'
    default: return '#90caf9'
  }
}

/**
 * 每日双柱（对照设计图「风况」演示）：
 * 顶部数值 → 柱 → 中部数值 → 柱 → 底部标注（风向三角等）
 */
function dayDoubleBar(s1: string, r1: number, s2: string, r2: number, color: string, footHTML: string): HTMLElement {
  const el = document.createElement('div')
  el.className = 'scloud-wd-chart'
  const h1 = Math.max(Math.round(Math.min(Math.max(r1, 0), 1) * 100), 8)
  const h2 = Math.max(Math.round(Math.min(Math.max(r2, 0), 1) * 100), 8)
  const bg = color ? `;background:${color}` : ''
  el.innerHTML =
    '<span class="scloud-wd-val">' + s1 + '</span>' +
    '<div class="scloud-wd-track"><div class="scloud-wd-fill" style="height:' + h1 + '%' + bg + '"></div></div>' +
    '<span class="scloud-wd-val">' + s2 + '</span>' +
    '<div class="scloud-wd-track"><div class="scloud-wd-fill" style="height:' + h2 + '%' + bg + '"></div></div>' +
    '<div class="scloud-wd-foot">' + footHTML + '</div>'
  return el
}

/** 每日预报视图（天气情况 / 空气质量 / 风况） */
function buildDailyView(weather: WeatherData, kind: SegKind, onPick: (icon: string) => void): HTMLElement {
  const wrap = document.createElement('div')
  wrap.className = 'scloud-wf-days'

  const maxTemp = Math.max(...weather.forecast.map((f) => f.tempHigh), 1)
  const maxWind = Math.max(...weather.forecast.map((f) => Math.max(f.windDay, f.windNight)), 1)

  weather.forecast.forEach((f) => {
    const col = document.createElement('div')
    col.className = 'scloud-wf-day'

    const labels = document.createElement('div')
    labels.className = 'scloud-wd-labels'
    labels.innerHTML = '<span class="scloud-wd-dayname">' + f.day + '</span>' + '<span class="scloud-wd-date">' + f.date + '</span>'
    col.appendChild(labels)

    // 视图专属图标：天气情况=天气图标 / 空气质量=口罩(按等级着色) / 风况=风(绿色)
    const icon = document.createElement('i')
    if (kind === 'condition') {
      icon.className = `scloud-icon ${iconClass(f.icon)} scloud-wd-icon`
      icon.style.color = weatherTint(f.icon)
    } else if (kind === 'aqi') {
      icon.className = `scloud-icon ${iconClass('surgical_mask')} scloud-wd-icon`
      icon.style.color = aqiLevel(f.aqi).color
    } else {
      // 风况：顶部同样为风向标，按风向角度旋转，与底部三角呼应
      icon.className = `scloud-icon ${iconClass('navigation')} scloud-wd-icon`
      icon.style.color = 'var(--wf-green)'
      icon.style.transform = `rotate(${f.windDeg}deg)`
    }
    col.appendChild(icon)

    if (kind === 'condition') {
      // 天气情况：最高/最低温度双柱（暖/冷渐变），底部降水合计
      const precip = (f.precipDay + f.precipNight).toFixed(1)
      col.appendChild(dayDoubleBar(
        `${f.tempHigh}°`, f.tempHigh / maxTemp,
        `${f.tempLow}°`, f.tempLow / maxTemp,
        'linear-gradient(180deg,#ffb74d,#ef6c00)',
        `<span class="scloud-wd-sub">${precip === '0.0' ? '0' : precip}mm</span>`,
      ))
    } else if (kind === 'aqi') {
      const info = aqiLevel(f.aqi)
      col.appendChild(dayBar(
        String(f.aqi),
        f.aqi / 200,
        info.color,
        `<span class="scloud-wd-sub" style="color:${info.color}">${info.label}</span>`,
      ))
    } else {
      // 风况（设计图演示视图）：白天/夜间风速双柱 + 底部风向三角
      col.appendChild(dayDoubleBar(
        f.windDay.toFixed(1), f.windDay / maxWind,
        f.windNight.toFixed(1), f.windNight / maxWind,
        '',
        `<i class="scloud-icon ${iconClass('navigation')} scloud-wd-tri" style="transform:rotate(${f.windDeg}deg)"></i>`,
      ))
    }

    // 点击某天 → 切换天气场景
    col.addEventListener('click', (e) => {
      e.stopPropagation()
      onPick(f.icon)
    })
    wrap.appendChild(col)
  })
  return wrap
}

/**
 * 温度折线曲线 SVG — 覆盖整个列区域（top:0），点位落在 [bandTop, bandTop+bandH] 带内，
 * 不依赖列内部元素的累计高度，避免错位。
 */
function createTempCurveSVG(temps: number[], colW: number, totalH: number, bandTop: number, bandH: number): SVGElement {
  const ns = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(ns, 'svg')
  svg.classList.add('scloud-wh-curve')
  if (temps.length < 2) return svg

  const width = temps.length * colW
  const min = Math.min(...temps)
  const max = Math.max(...temps)
  const range = max - min || 1
  const pad = 12

  const pts = temps.map((v, i) => ({
    x: i * colW + colW / 2,
    y: bandTop + pad + (1 - (v - min) / range) * (bandH - pad * 2),
  }))

  // 平滑曲线：相邻中点作为贝塞尔锚点
  let d = `M ${pts[0].x},${pts[0].y}`
  for (let i = 1; i < pts.length - 1; i++) {
    const xc = (pts[i].x + pts[i + 1].x) / 2
    const yc = (pts[i].y + pts[i + 1].y) / 2
    d += ` Q ${pts[i].x},${pts[i].y} ${xc},${yc}`
  }
  const last = pts[pts.length - 1]
  d += ` T ${last.x},${last.y}`

  svg.setAttribute('viewBox', `0 0 ${width} ${totalH}`)
  svg.setAttribute('width', String(width))
  svg.setAttribute('height', String(totalH))

  const parts: string[] = [
    `<path d="${d}" fill="none" stroke="var(--wf-purple)" stroke-width="2" stroke-linecap="round"/>`,
  ]
  pts.forEach((p, i) => {
    parts.push(`<circle cx="${p.x}" cy="${p.y}" r="3" fill="var(--wf-purple)"/>`)
    parts.push(`<text x="${p.x}" y="${p.y - 9}" text-anchor="middle">${temps[i]}°</text>`)
  })
  svg.innerHTML = parts.join('')
  return svg
}

/** 逐小时预报视图（天气情况 / 空气质量 / 风况） */
function buildHourlyView(weather: WeatherData, kind: SegKind): HTMLElement {
  const scroll = document.createElement('div')
  scroll.className = 'scloud-wh-scroll'
  const inner = document.createElement('div')
  inner.className = 'scloud-wh-inner'
  scroll.appendChild(inner)

  // 鼠标滚轮纵向增量转为横向滚动（滚动条已隐藏，保证能看到全部小时数据）
  scroll.addEventListener('wheel', (e) => {
    if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
      scroll.scrollLeft += e.deltaY
      e.preventDefault()
    }
  }, { passive: false })

  if (kind === 'condition') {
    weather.hourly.forEach((h) => {
      const col = document.createElement('div')
      col.className = 'scloud-wh-col'
      col.innerHTML =
        '<span class="scloud-wh-time">' + h.hour + '</span>' +
        '<i class="scloud-icon ' + iconClass(h.icon) + ' scloud-wh-icon" style="color:' + weatherTint(h.icon) + '"></i>' +
        '<div class="scloud-wh-band"></div>'
      inner.appendChild(col)
    })
    // 列高 112px（与 CSS .scloud-wh-col 一致），列宽 55px，曲线带 top 41（time 14+gap 5+icon 22）、高 71
    inner.appendChild(createTempCurveSVG(weather.hourly.map((h) => h.temp), 55, 112, 41, 71))
  } else {
    const maxWind = Math.max(...weather.hourly.map((h) => h.windSpeed), 1)
    weather.hourly.forEach((h) => {
      const col = document.createElement('div')
      col.className = 'scloud-wh-col'
      col.innerHTML = '<span class="scloud-wh-time">' + h.hour + '</span>'
      if (kind === 'aqi') {
        const info = aqiLevel(h.aqi)
        col.appendChild(dayBar(
          String(h.aqi),
          h.aqi / 200,
          info.color,
          `<span class="scloud-wd-sub" style="color:${info.color}">${info.label}</span>`,
        ))
      } else {
        col.appendChild(dayBar(
          String(h.windSpeed),
          h.windSpeed / maxWind,
          'var(--wf-green)',
          `<i class="scloud-icon ${iconClass('navigation')}" style="transform:rotate(${h.windDeg}deg)"></i>`,
        ))
      }
      inner.appendChild(col)
    })
  }
  return scroll
}

// ============================================================
// 组件
// ============================================================

/** Tab 定义 */
type PanelId = 'weather' | 'info' | 'calendar'

const TABS: { id: PanelId; label: string; icon: string }[] = [
  { id: 'weather', label: 'weather.tabWeather', icon: 'wb_sunny' },
  { id: 'calendar', label: 'calendar.title', icon: 'calendar_today' },
  { id: 'info', label: 'weather.tabInfo', icon: 'info' },
]

export function createWeatherWidget(): HTMLElement {
  const root = document.createElement('div')
  root.className = 'scloud-weather-widget'
  root.setAttribute('role', 'button')
  root.setAttribute('aria-label', t('weather.title'))
  root.tabIndex = 0

  let expanded = false
  let activePanel: PanelId = 'weather'
  // 无真实数据源时（默认）不展示编造的天气数据，仅显示占位
  const weather: WeatherData = isMockDataEnabled()
    ? getMockWeather()
    : {
        city: '--',
        updatedAt: '--',
        temp: NaN,
        feelsLike: NaN,
        tempHigh: NaN,
        tempLow: NaN,
        condition: t('weather.dataSourceNotConfigured'),
        icon: 'cloud',
        humidity: NaN,
        wind: '--',
        uvIndex: NaN,
        aqi: NaN,
        forecast: [],
        hourly: [],
      }
  const fmtTemp = (v: number) => (Number.isFinite(v) ? `${v}°` : '--')

  // ---- 收缩态：圆球内容 ----
  const ballContent = document.createElement('div')
  ballContent.className = 'scloud-weather-ball'
  ballContent.appendChild(createIcon(weather.icon))
  const tempLabel = document.createElement('span')
  tempLabel.className = 'scloud-weather-temp'
  tempLabel.textContent = fmtTemp(weather.temp)
  ballContent.appendChild(tempLabel)
  root.appendChild(ballContent)

  // ---- 展开态：滑出卡片 ----
  const card = document.createElement('div')
  card.className = 'scloud-weather-card hidden'

  // ===== Tab 切换栏 =====
  const tabBar = document.createElement('div')
  tabBar.className = 'scloud-weather-tabs'
  // 用 Map 而不是 `Record<PanelId, HTMLButtonElement> = {} as any`：
  // 后者让"未填充的键"在静态类型上也可用，switchPanel 早于填充调用就是 TypeError。
  const tabButtons = new Map<PanelId, HTMLButtonElement>()
  for (const tab of TABS) {
    const btn = document.createElement('button') as HTMLButtonElement
    btn.className = 'scloud-weather-tab'
    btn.type = 'button'
    if (tab.id === activePanel) btn.classList.add('active')
    btn.innerHTML = '<i class="scloud-icon ' + iconClass(tab.icon) + '"></i>' + '<span>' + t(tab.label) + '</span>'
    btn.addEventListener('click', (e) => {
      e.stopPropagation()
      switchPanel(tab.id)
    })
    tabBar.appendChild(btn)
    tabButtons.set(tab.id, btn)
  }
  card.appendChild(tabBar)

  // ===== 面板容器 — 包裹三个 tab 面板 =====
  const panelContainer = document.createElement('div')
  panelContainer.className = 'scloud-weather-panels weather-active'

  // ---- 天气场景 SVG 管理 ----
  let currentScene: SVGElement | null = null

  function applyWeatherTheme(icon: string) {
    const theme = getWeatherTheme(icon)
    // 同时注入日间/夜间场景底色，由 CSS 依 :root.dark 自动选择
    panelContainer.style.setProperty('--weather-bg-dark', theme.bg)
    panelContainer.style.setProperty('--weather-bg-light', theme.bgLight)
    // 移除旧场景
    if (currentScene) {
      currentScene.remove()
      currentScene = null
    }
    // 创建新场景并淡入
    const scene = createWeatherScene(icon)
    scene.style.opacity = '0'
    panelContainer.insertBefore(scene, panelContainer.firstChild)
    // 下一帧触发过渡
    requestAnimationFrame(() => {
      scene.style.opacity = '1'
    })
    currentScene = scene
  }

  // ===== 面板容器 =====
  const weatherPanel = document.createElement('div')
  weatherPanel.className = 'scloud-weather-panel active'

  // 初始化天气动态背景
  applyWeatherTheme(weather.icon)

  // ---- Hero 区：城市 / 更新时间 / 天气状况 / 大字温度 ----
  const hero = document.createElement('div')
  hero.className = 'scloud-weather-hero'

  const heroTop = document.createElement('div')
  heroTop.className = 'scloud-wh-top'
  // 城市名来自数据源（天气接口的城市是用户可配置项），必须走 textContent，
  // 不能进 innerHTML —— 与下面 makeRow 的处理保持一致。
  heroTop.innerHTML =
    '<span class="scloud-wh-city">' + iconHTML('location_on') + '<span></span></span>' +
    '<span class="scloud-wh-actions">' +
    '<button class="scloud-wh-iconbtn" type="button" aria-label="' + t('file.edit') + '">' + iconHTML('edit') + '</button>' +
    '<button class="scloud-wh-iconbtn" type="button" aria-label="' + t('common.refresh') + '">' + iconHTML('refresh') + '</button>' +
    '</span>'
  const cityText = heroTop.querySelector('.scloud-wh-city > span:last-child')
  if (cityText) cityText.textContent = weather.city
  // 刷新按钮：旋转动画 + 重放天气场景
  const refreshBtn = heroTop.querySelectorAll('.scloud-wh-iconbtn')[1] as HTMLButtonElement
  refreshBtn.addEventListener('click', (e) => {
    e.stopPropagation()
    refreshBtn.classList.remove('spinning')
    void refreshBtn.offsetWidth
    refreshBtn.classList.add('spinning')
    applyWeatherTheme(weather.icon)
  })
  hero.appendChild(heroTop)

  const updated = document.createElement('div')
  updated.className = 'scloud-wh-updated'
  updated.textContent = t('weather.updatedAt', { time: weather.updatedAt })
  hero.appendChild(updated)

  const cond = document.createElement('div')
  cond.className = 'scloud-wh-cond'
  cond.textContent = weather.condition
  hero.appendChild(cond)

  const tempRow = document.createElement('div')
  tempRow.className = 'scloud-wh-temprow'
  const bigTemp = document.createElement('span')
  bigTemp.className = 'scloud-wh-bigtemp'
  bigTemp.textContent = fmtTemp(weather.temp)
  const bigIcon = document.createElement('i')
  bigIcon.className = `scloud-icon ${iconClass(weather.icon)} scloud-wh-bigicon`
  bigIcon.style.color = weatherTint(weather.icon)
  tempRow.appendChild(bigTemp)
  tempRow.appendChild(bigIcon)
  hero.appendChild(tempRow)

  const feels = document.createElement('div')
  feels.className = 'scloud-wh-sub scloud-wh-feels'
  feels.textContent = Number.isFinite(weather.feelsLike)
    ? t('weather.feelsLike', { temp: weather.feelsLike })
    : '--'
  hero.appendChild(feels)

  const highLow = document.createElement('div')
  highLow.className = 'scloud-wh-sub scloud-wh-hl'
  highLow.textContent = Number.isFinite(weather.tempHigh) && Number.isFinite(weather.tempLow)
    ? t('weather.highLow', { high: weather.tempHigh, low: weather.tempLow })
    : '--'
  hero.appendChild(highLow)

  weatherPanel.appendChild(hero)

  // ---- 卡片 1：每日预报（天气情况 / 空气质量 / 风况） — 弹性伸展填满剩余高度 ----
  const dailyViews: SegView[] = [
    { id: 'condition', label: t('weather.segCondition'), build: () => buildDailyView(weather, 'condition', applyWeatherTheme) },
    { id: 'aqi', label: t('weather.segAqi'), build: () => buildDailyView(weather, 'aqi', applyWeatherTheme) },
    { id: 'wind', label: t('weather.segWind'), build: () => buildDailyView(weather, 'wind', applyWeatherTheme) },
  ]
  const dailyCard = createSegCard('calendar_month', t('weather.dailyForecast'), dailyViews)
  dailyCard.classList.add('grow')
  weatherPanel.appendChild(dailyCard)

  // ---- 卡片 2：逐小时预报（天气情况 / 空气质量 / 风况） ----
  const hourlyViews: SegView[] = [
    { id: 'condition', label: t('weather.segCondition'), build: () => buildHourlyView(weather, 'condition') },
    { id: 'aqi', label: t('weather.segAqi'), build: () => buildHourlyView(weather, 'aqi') },
    { id: 'wind', label: t('weather.segWind'), build: () => buildHourlyView(weather, 'wind') },
  ]
  weatherPanel.appendChild(createSegCard('schedule', t('weather.hourlyForecast'), hourlyViews))

  // ===== 信息面板 =====
  const infoPanel = createInfoPanel()

  // ===== 日历面板 =====
  const calendarPanel = document.createElement('div')
  calendarPanel.className = 'scloud-weather-panel scloud-weather-calendar-panel'
  calendarPanel.appendChild(createCalendarPanel())

  // 滚动容器：天气场景/遮罩固定在背后，面板内容在其上滚动
  const scrollBody = document.createElement('div')
  scrollBody.className = 'scloud-weather-scroll'
  scrollBody.appendChild(weatherPanel)
  scrollBody.appendChild(calendarPanel)
  scrollBody.appendChild(infoPanel)
  panelContainer.appendChild(scrollBody)
  card.appendChild(panelContainer)

  // 卡片直接挂到 body，避免祖先 backdrop-filter/transform 破坏 fixed 定位
  getPanelLayer().appendChild(card)

  // ---- 面板切换 ----
  function switchPanel(id: PanelId) {
    activePanel = id
    // 更新 tab 状态
    for (const tab of TABS) {
      tabButtons.get(tab.id)?.classList.toggle('active', tab.id === id)
    }
    // 更新面板显示
    weatherPanel.classList.toggle('active', id === 'weather')
    infoPanel.classList.toggle('active', id === 'info')
    calendarPanel.classList.toggle('active', id === 'calendar')
    // 仅天气面板应用天气场景背景；日历/信息使用主题色 surface 背景
    const isWeather = id === 'weather'
    panelContainer.classList.toggle('weather-active', isWeather)
    if (currentScene) currentScene.style.opacity = isWeather ? '1' : '0'
  }

  // ---- 展开/收起 ----
  function expand() {
    expanded = true
    root.classList.add('expanded')
    card.classList.remove('closing', 'hidden')
    // 清掉上次的吸附内联样式，让 CSS 按当前停靠/视口重新布局
    card.style.left = ''
    card.style.top = ''
    card.style.width = ''
    card.style.height = ''
    // 强制 reflow 以重新触发入场动画
    void card.offsetWidth
    registerActiveBall(root)
    // 入场动画（0.25s）结束后吸附四边到设备像素网格
    setTimeout(() => {
      if (expanded) snapPanelEdges(card)
    }, 300)
  }

  function collapse() {
    if (!expanded) return
    expanded = false
    root.classList.remove('expanded')
    unregisterActiveBall(root)
    // 播放滑出动画后再隐藏，并清掉吸附内联样式（下次展开按 CSS 重新布局）
    card.classList.add('closing')
    card.addEventListener('animationend', () => {
      card.classList.remove('closing')
      card.classList.add('hidden')
      card.style.left = ''
      card.style.top = ''
      card.style.width = ''
      card.style.height = ''
    }, { once: true })
  }

  // 点击 → 切换展开/收起（再次点击收起卡片）
  root.addEventListener('click', (e) => {
    e.stopPropagation()
    if (expanded) { collapse(); return }
    expand()
  })

  // 键盘可访问：Enter / Space 激活
  root.addEventListener('keydown', (e: KeyboardEvent) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      e.stopPropagation()
      if (expanded) collapse()
      else expand()
    }
  })

  // 点击外部收起
  document.addEventListener('click', (e) => {
    if (!expanded) return
    if (!e.composedPath().includes(root)) collapse()
  })

  // 监听全局收起事件（互斥 / ESC）
  root.addEventListener('ball-collapse', () => {
    if (expanded) collapse()
  })

  return root
}

// ============================================================
// 信息面板 — 系统信息 / 存储 / 快捷统计
// ============================================================

function createInfoPanel(): HTMLElement {
  const panel = document.createElement('div')
  panel.className = 'scloud-weather-panel scloud-weather-info-panel'

  const user = auth.user
  const used = user ? formatSize(user.usedBytes) : '—'
  const total = user ? (user.quotaBytes === 0 ? t('user.unlimited') : formatSize(user.quotaBytes)) : '—'
  const usedPct = user && user.quotaBytes > 0
    ? Math.min((user.usedBytes / user.quotaBytes) * 100, 100)
    : 0

  // 存储信息行（label/value 用 textContent 写入，防止用户可控字段注入 HTML）
  const makeRow = (icon: string, label: string, value: string) => {
    const row = document.createElement('div')
    row.className = 'scloud-info-row'
    row.innerHTML =
      '<i class="scloud-icon ' + iconClass(icon) + '"></i>' +
      '<div style="flex:1;display:flex;flex-direction:column;gap:2px"></div>'
    const col = row.lastElementChild as HTMLElement
    const labelEl = document.createElement('span')
    labelEl.className = 'scloud-info-row-label'
    labelEl.textContent = label
    col.appendChild(labelEl)
    const valueEl = document.createElement('span')
    valueEl.className = 'scloud-info-row-value'
    valueEl.textContent = value
    col.appendChild(valueEl)
    return row
  }

  panel.appendChild(makeRow('cloud', t('weather.storageSpace'), `${used} / ${total}`))

  // 存储进度条
  if (user && user.quotaBytes > 0) {
    const quotaBox = document.createElement('div')
    quotaBox.className = 'scloud-info-row'
    quotaBox.style.flexDirection = 'column'
    quotaBox.style.alignItems = 'stretch'
    const line = document.createElement('div')
    line.style.cssText = 'display:flex;justify-content:space-between;font-size:var(--scloud-text-xs);color:var(--md-sys-color-on-surface-variant)'
    const usedSpan = document.createElement('span')
    usedSpan.textContent = t('weather.used', { pct: usedPct.toFixed(0) })
    line.appendChild(usedSpan)
    const availSpan = document.createElement('span')
    availSpan.textContent = t('weather.available', { size: formatSize(user.quotaBytes - user.usedBytes) })
    line.appendChild(availSpan)
    quotaBox.appendChild(line)
    const progress = document.createElement('md-linear-progress')
    progress.value = usedPct
    progress.style.cssText = '--md-linear-progress-active-indicator-height:6px;width:100%'
    quotaBox.appendChild(progress)
    panel.appendChild(quotaBox)
  }

  panel.appendChild(makeRow('people', t('weather.userGroups'), user?.groups?.map(g => g.name).join('\u3001') || t('weather.defaultGroup')))
  panel.appendChild(makeRow('security', t('weather.accountRole'), user?.role === 'admin' ? t('weather.roleAdmin') : t('weather.roleUser')))
  panel.appendChild(makeRow('mail', t('weather.emailBound'), user?.email || t('weather.emailUnbound')))

  // 快捷入口
  const actionsHead = document.createElement('div')
  actionsHead.style.cssText = 'display:flex;align-items:center;gap:8px;margin-top:var(--scloud-space-2);margin-bottom:var(--scloud-space-1)'
  actionsHead.innerHTML = iconHTML('apps') + '<span style="font-size:var(--scloud-text-sm);font-weight:600;color:var(--md-sys-color-on-surface-variant)">' + t('weather.quickAccess') + '</span>'
  const actionsHeadIcon = actionsHead.querySelector('.scloud-icon') as HTMLElement
  if (actionsHeadIcon) actionsHeadIcon.style.cssText = 'font-size:18px;color:var(--md-sys-color-on-surface-variant)'
  panel.appendChild(actionsHead)

  const actions = document.createElement('div')
  actions.style.cssText = 'display:grid;grid-template-columns:1fr 1fr;gap:var(--scloud-space-2)'

  const quickItems = [
    { icon: 'folder', label: 'nav.files', href: '/files' },
    { icon: 'image', label: 'file.image', href: '/files?filter=image' },
    { icon: 'music_note', label: 'file.music', href: '/files?filter=audio' },
    { icon: 'description', label: 'file.document', href: '/files?filter=document' },
  ]
  for (const item of quickItems) {
    const btn = document.createElement('div')
    btn.style.cssText = 'display:flex;flex-direction:column;align-items:center;gap:6px;padding:var(--scloud-space-3);border-radius:var(--scloud-radius-lg);background:var(--md-sys-color-surface-container-highest);cursor:pointer;transition:background-color 0.15s,transform 0.1s'
    btn.innerHTML = '<i class="scloud-icon ' + iconClass(item.icon) + '" style="font-size:24px;color:var(--md-sys-color-primary)"></i>' + '<span style="font-size:var(--scloud-text-sm);color:var(--md-sys-color-on-surface-variant)">' + t(item.label) + '</span>'
    btn.addEventListener('mouseenter', () => { btn.style.background = 'color-mix(in srgb, var(--md-sys-color-primary) 14%, var(--md-sys-color-surface-container-highest))' })
    btn.addEventListener('mouseleave', () => { btn.style.background = 'var(--md-sys-color-surface-container-highest)'; btn.style.transform = '' })
    btn.addEventListener('mousedown', () => { btn.style.transform = 'scale(0.97)' })
    btn.addEventListener('mouseup', () => { btn.style.transform = '' })
    btn.addEventListener('click', (e) => { e.stopPropagation(); router.navigate(item.href) })
    actions.appendChild(btn)
  }
  panel.appendChild(actions)

  return panel
}
