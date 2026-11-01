/**
 * 下载托盘 — 固定在右下角的下载任务列表。
 *
 * 订阅 downloadManager（跨标签页同步后的权威状态），展示每个下载的文件名、
 * 进度与状态，并提供取消（进行中）或移除（已结束）按钮。空列表时自动隐藏。
 */
import { downloadManager, type DownloadState } from '@/core/download-manager'
import { t } from '@/stores/i18n-store'

export function createDownloadTray(): HTMLElement {
  const root = document.createElement('div')
  root.className = 'scloud-download-tray'
  Object.assign(root.style, {
    position: 'fixed',
    right: '16px',
    bottom: '16px',
    zIndex: '60',
    display: 'flex',
    flexDirection: 'column',
    gap: '8px',
    maxWidth: '320px',
    pointerEvents: 'none',
  } as CSSStyleDeclaration)

  const render = (list: DownloadState[]) => {
    root.innerHTML = ''
    const visible = list.filter(
      (d) => d.status === 'pending' || d.status === 'active' || d.status === 'error' || d.status === 'canceled' || d.status === 'done',
    )
    if (visible.length === 0) {
      root.style.display = 'none'
      return
    }
    root.style.display = 'flex'

    for (const d of visible) {
      root.appendChild(renderItem(d))
    }
  }

  downloadManager.subscribe(render)

  // 兜底：首次若恰好为空，确保隐藏
  root.style.display = 'none'
  return root
}

function renderItem(d: DownloadState): HTMLElement {
  const card = document.createElement('div')
  card.className = 'scloud-download-item'
  Object.assign(card.style, {
    pointerEvents: 'auto',
    background: 'var(--md-sys-color-surface-container-high, #e9eef1)',
    color: 'var(--md-sys-color-on-surface, #1a1c1e)',
    borderRadius: '12px',
    padding: '10px 12px',
    boxShadow: '0 6px 20px rgba(0,0,0,.18)',
    fontSize: '13px',
    display: 'flex',
    flexDirection: 'column',
    gap: '6px',
  } as CSSStyleDeclaration)

  const top = document.createElement('div')
  Object.assign(top.style, { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' })
  const name = document.createElement('span')
  name.textContent = d.filename
  name.title = d.filename
  Object.assign(name.style, { fontWeight: '600', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' })
  const close = document.createElement('button')
  close.textContent = '✕'
  close.setAttribute('aria-label', t('download.remove'))
  Object.assign(close.style, {
    border: 'none', background: 'transparent', cursor: 'pointer', fontSize: '14px', lineHeight: '1', padding: '2px 4px',
  } as CSSStyleDeclaration)
  close.addEventListener('click', () => downloadManager.remove(d.id))
  top.append(name, close)

  const status = document.createElement('div')
  Object.assign(status.style, { fontSize: '12px', opacity: '0.8', display: 'flex', justifyContent: 'space-between', gap: '8px' })
  const statusText = document.createElement('span')
  statusText.textContent = statusLabel(d)
  const pct = document.createElement('span')
  if (d.total > 0) {
    const p = Math.min(100, Math.round((d.loaded / d.total) * 100))
    pct.textContent = `${p}%`
  } else if (d.status === 'active' || d.status === 'pending') {
    pct.textContent = '…'
  }
  status.append(statusText, pct)

  const bar = document.createElement('div')
  Object.assign(bar.style, { height: '4px', borderRadius: '2px', background: 'rgba(0,0,0,.12)', overflow: 'hidden' })
  const fill = document.createElement('div')
  const ratio = d.total > 0 ? Math.min(1, d.loaded / d.total) : d.status === 'active' ? 0.08 : 0
  Object.assign(fill.style, {
    height: '100%',
    width: `${Math.round(ratio * 100)}%`,
    background: d.status === 'error' ? '#d32f2f' : d.status === 'canceled' ? '#888' : 'var(--md-sys-color-primary, #00639b)',
    transition: 'width .2s ease',
  } as CSSStyleDeclaration)
  bar.appendChild(fill)

  const actions = document.createElement('div')
  Object.assign(actions.style, { display: 'flex', justifyContent: 'flex-end' })
  if (d.status === 'pending' || d.status === 'active') {
    const cancel = document.createElement('button')
    cancel.textContent = t('download.cancel')
    Object.assign(cancel.style, {
      border: 'none', background: 'transparent', cursor: 'pointer', color: 'var(--md-sys-color-error, #ba1a1a)', fontSize: '12px', padding: '2px 6px',
    } as CSSStyleDeclaration)
    cancel.addEventListener('click', () => downloadManager.cancel(d.id))
    actions.appendChild(cancel)
  }

  card.append(top, status, bar, actions)
  return card
}

function statusLabel(d: DownloadState): string {
  switch (d.status) {
    case 'pending':
      return '排队中'
    case 'active':
      return '下载中'
    case 'done':
      return '已完成'
    case 'canceled':
      return '已取消'
    case 'error':
      return d.error ? `失败：${d.error}` : '失败'
  }
}
