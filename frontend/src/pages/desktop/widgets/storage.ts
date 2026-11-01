/**
 * 存储小组件 — SVG 渐变环形进度 + 用量概览。
 *
 * 数据来自当前登录用户的配额信息（auth-store），未登录时显示占位文案；
 * 进度环用 stroke-dashoffset 过渡动画呈现，中央为细体大百分比。
 */
import { auth } from '@/stores/auth-store'
import { formatSize } from '@/lib/utils'
import type { WidgetContext, WidgetInstance } from '@/types/widget'
import { t } from '@/stores/i18n-store'

const NS = 'http://www.w3.org/2000/svg'
/** 进度环半径（viewBox 100）与对应周长 */
const R = 42
const CIRC = 2 * Math.PI * R

export function createStorageWidget(_ctx: WidgetContext): WidgetInstance {
  const root = document.createElement('div')
  root.className = 'widget-storage'

  const user = auth.user
  if (!user) {
    const empty = document.createElement('div')
    empty.className = 'w-storage-empty'
    empty.textContent = t('widget.storage.notLogin')
    root.appendChild(empty)
    return { root }
  }

  const quota = user.quotaBytes
  const used = user.usedBytes
  // 无配额限制（quotaBytes=0）时按 100% 展示，避免出现无意义进度
  const pct = quota > 0 ? Math.min((used / quota) * 100, 100) : 100

  // ---- SVG 渐变环形进度 ----
  const ring = document.createElement('div')
  ring.className = 'w-storage-ring'

  const svg = document.createElementNS(NS, 'svg')
  svg.setAttribute('viewBox', '0 0 100 100')
  svg.classList.add('w-storage-svg')
  const gradId = `w-storage-grad-${Math.random().toString(36).slice(2, 8)}`
  svg.innerHTML =
    '<defs>' +
    '<linearGradient id="' + gradId + '" x1="0" y1="0" x2="1" y2="1">' +
    '<stop offset="0%" stop-color="var(--md-sys-color-primary)"/>' +
    '<stop offset="100%" stop-color="var(--md-sys-color-tertiary)"/>' +
    '</linearGradient>' +
    '</defs>' +
    '<circle class="w-storage-track" cx="50" cy="50" r="' + R + '"/>' +
    '<circle class="w-storage-bar" cx="50" cy="50" r="' + R + '" stroke="url(#' + gradId + ')"/>'

  // 进度动画：从 0 过渡到目标占比（下一帧触发过渡）
  const bar = svg.querySelector('.w-storage-bar') as SVGCircleElement
  bar.style.strokeDasharray = `${CIRC}`
  bar.style.strokeDashoffset = `${CIRC}`
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      bar.style.strokeDashoffset = `${CIRC * (1 - pct / 100)}`
    })
  })

  const pctLabel = document.createElement('div')
  pctLabel.className = 'w-storage-pct'
  pctLabel.textContent = `${Math.round(pct)}%`
  ring.append(svg, pctLabel)
  root.appendChild(ring)

  // ---- 用量信息 ----
  const info = document.createElement('div')
  info.className = 'w-storage-info'

  const usedEl = document.createElement('div')
  usedEl.className = 'w-storage-used'
  usedEl.textContent = formatSize(used)

  const totalEl = document.createElement('div')
  totalEl.className = 'w-storage-total'
  totalEl.textContent = quota > 0 ? `/ ${formatSize(quota)}` : t('widget.storage.unlimited')

  const freeEl = document.createElement('div')
  freeEl.className = 'w-storage-free'
  freeEl.textContent = quota > 0
    ? t('widget.storage.free', { size: formatSize(Math.max(quota - used, 0)) })
    : t('widget.storage.usedNoLimit', { size: formatSize(used) })

  info.append(usedEl, totalEl, freeEl)
  root.appendChild(info)

  return { root }
}
