/**
 * 分享浏览页（公开访问） — /share/:token
 *
 * 功能：
 * - 密码保护：验证成功后在 sessionStorage 记忆（同一 tab 内不再重复输入）。
 * - 目录浏览：维护 currentPath，支持进入子目录 / 返回上一级 / 面包屑跳转。
 * - 分页：复用统一分页组件（后端 list 接口支持 page/pageSize）。
 */
import '@/components/md'
import { createButton, createIcon } from '@/components/md'

import type { RouteContext } from '@/core/router'
import { shareApi, downloadShareFile, type ShareMeta, type ShareFileItem } from '@/lib/api/share'
import { toast, createLoading, createEmptyState, createPagination, EXPLORER_PAGINATION_STYLE } from '@/components/ui'
import { formatSize, formatRelativeTime } from '@/lib/utils'
import { dirname, normalizePath } from '@/lib/path'
import { t } from '@/stores/i18n-store'

/** 分享密码验证记忆前缀（sessionStorage，同一 tab 有效） */
const PW_VERIFIED_PREFIX = 'scloud:share-verified:'

/** 每页条数（与后端默认一致） */
const PAGE_SIZE = 50

export function createShareViewPage(ctx: RouteContext): HTMLElement {
  const token = ctx.params.token || ''
  const container = document.createElement('div')
  container.className = 'login-page share-view-page'

  const card = document.createElement('div')
  card.className = 'login-card share-view-card'
  container.appendChild(card)

  const loading = createLoading()
  card.appendChild(loading)

  loadShare(card, token)

  return container
}

/** 拉取分享元信息并渲染（密码验证后也会重新调用） */
async function loadShare(card: HTMLElement, token: string): Promise<void> {
  try {
    const meta = await shareApi.getMeta(token)
    renderShare(card, token, meta)
  } catch (err) {
    card.innerHTML = ''
    const msg = err instanceof Error ? err.message : t('shareView.notFound')
    card.appendChild(createEmptyState(msg, 'broken_image'))
  }
}

/** 渲染分享头部 + 密码门 / 内容区 */
function renderShare(card: HTMLElement, token: string, meta: ShareMeta): void {
  card.innerHTML = ''

  const icon = createIcon(meta.isDir ? 'folder_shared' : 'description')
  icon.style.fontSize = 'var(--scloud-icon-3xl)'
  icon.style.color = 'var(--md-sys-color-primary)'
  icon.style.alignSelf = 'center'
  card.appendChild(icon)

  const title = document.createElement('h2')
  title.style.textAlign = 'center'
  title.style.margin = 'var(--scloud-space-2) 0'
  title.textContent = meta.name
  card.appendChild(title)

  const info = document.createElement('p')
  info.style.cssText = 'text-align:center;color:var(--md-sys-color-on-surface-variant);font-size:var(--scloud-text-md);margin:0'
  const parts: string[] = []
  parts.push(meta.isDir ? t('shareView.folder') : t('shareView.file'))
  if (meta.expireAt) parts.push(t('shareView.expireAt', { time: formatRelativeTime(meta.expireAt) }))
  else parts.push(t('shareView.neverExpire'))
  info.textContent = parts.join(' · ')
  card.appendChild(info)

  // 需要密码且当前 tab 尚未记忆验证 → 显示密码门
  const remembered = readVerified(token)
  if (meta.needPassword && !remembered) {
    renderPasswordGate(card, token)
    return
  }

  renderContent(card, token, meta)
}

// ============================================================
// 密码门
// ============================================================

function renderPasswordGate(card: HTMLElement, token: string): void {
  const passwordInput = document.createElement('md-outlined-text-field')
  passwordInput.setAttribute('label', t('shareView.accessPassword'))
  passwordInput.setAttribute('type', 'password')
  passwordInput.classList.add('w-full')
  passwordInput.style.marginTop = 'var(--scloud-space-6)'
  card.appendChild(passwordInput)

  const verifyBtn = createButton('filled', t('shareView.verify'))
  verifyBtn.classList.add('w-full')
  verifyBtn.style.marginTop = 'var(--scloud-space-3)'
  verifyBtn.addEventListener('click', async () => {
    try {
      const result = await shareApi.verify(token, passwordInput.value || '')
      if (result.verified) {
        markVerified(token)
        toast({ message: t('shareView.verifySuccess') })
        loadShare(card, token)
      } else {
        toast({ message: t('shareView.wrongPassword'), type: 'error' })
      }
    } catch {
      toast({ message: t('shareView.verifyFailed'), type: 'error' })
    }
  })
  card.appendChild(verifyBtn)

  passwordInput.addEventListener('keydown', (e: KeyboardEvent) => {
    if (e.key === 'Enter') verifyBtn.click()
  })
}

// ============================================================
// 内容区（下载 + 目录浏览）
// ============================================================

function renderContent(card: HTMLElement, token: string, meta: ShareMeta): void {
  // 浏览/下载状态必须声明在下载按钮之前：
  // 单文件分享会在下方 `if (!meta.isDir) return` 处提前返回，
  // 若状态声明在其后（原实现），点击下载会因 TDZ 抛
  // "Cannot access 'currentPath' before initialization"，单文件分享永远下载失败。
  //
  // currentPath 为空串表示"分享根自身"（后端 subPath 为空时以分享节点为下载目标），
  // 目录分享进入后由 loadDir 更新为当前目录路径。
  let currentPath = ''
  let page = 1

  const downloadBtn = createButton('filled', t('shareView.download'), 'download')
  downloadBtn.classList.add('w-full')
  downloadBtn.style.marginTop = 'var(--scloud-space-6)'
  downloadBtn.addEventListener('click', async () => {
    try {
      await downloadShareFile(token, currentPath)
      toast({ message: t('shareView.downloadStarted') })
    } catch {
      toast({ message: t('shareView.downloadFailed'), type: 'error' })
    }
  })
  card.appendChild(downloadBtn)

  if (!meta.isDir) return

  const browser = document.createElement('div')
  browser.style.cssText = 'margin-top:var(--scloud-space-4)'
  card.appendChild(browser)

  /** 加载并渲染指定目录 */
  async function loadDir(targetPath: string, targetPage: number): Promise<void> {
    currentPath = normalizePath(targetPath)
    page = targetPage
    const dirPath = currentPath
    browser.innerHTML = ''
    browser.appendChild(createLoading())

    try {
      const result = await shareApi.listDir(token, dirPath, targetPage, PAGE_SIZE)
      // 丢弃过期响应（快速连续导航）
      if (dirPath !== currentPath || targetPage !== page) return
      renderDir(browser, result.items, result.total)
    } catch {
      // 记住的验证状态可能已过期（cookie 失效）→ 清除记忆并向用户重新索取密码
      if (readVerified(token)) {
        clearVerified(token)
        loadShare(card, token)
        return
      }
      browser.innerHTML = ''
      browser.appendChild(createEmptyState(t('shareView.loadFailed'), 'error_outline'))
    }
  }

  function renderDir(host: HTMLElement, items: ShareFileItem[], total: number): void {
    host.innerHTML = ''

    // ---- 面包屑 / 返回 ----
    const navRow = document.createElement('div')
    navRow.style.cssText = 'display:flex;align-items:center;gap:var(--scloud-space-2);margin-bottom:var(--scloud-space-2)'

    if (currentPath !== '/') {
      const backBtn = createButton('text', t('shareView.back'), 'arrow_upward')
      backBtn.addEventListener('click', () => void loadDir(dirname(currentPath), 1))
      navRow.appendChild(backBtn)
    }

    const crumb = document.createElement('div')
    crumb.style.cssText = 'flex:1;font-size:var(--scloud-text-sm);color:var(--md-sys-color-on-surface-variant);overflow:hidden;text-overflow:ellipsis;white-space:nowrap'
    crumb.textContent = currentPath === '/' ? '/' : currentPath
    navRow.appendChild(crumb)
    host.appendChild(navRow)

    // ---- 列表 ----
    if (items.length === 0) {
      host.appendChild(createEmptyState(t('shareView.emptyDir'), 'folder_off'))
      return
    }

    const list = document.createElement('div')
    list.style.cssText = 'display:flex;flex-direction:column;gap:var(--scloud-space-1)'

    for (const item of items) {
      const row = document.createElement('div')
      row.className = 'file-item'
      row.style.cssText = 'display:flex;align-items:center;gap:var(--scloud-space-3);padding:var(--scloud-space-2) var(--scloud-space-3);border-radius:var(--scloud-radius-md);cursor:pointer'

      const icon = createIcon(item.type === 'dir' ? 'folder' : 'draft')
      icon.style.fontSize = 'var(--scloud-icon-xl)'
      row.appendChild(icon)

      const name = document.createElement('span')
      name.classList.add('flex-1')
      name.textContent = item.name
      row.appendChild(name)

      const size = document.createElement('span')
      size.style.cssText = 'font-size:var(--scloud-text-sm);color:var(--md-sys-color-on-surface-variant)'
      size.textContent = item.type === 'dir' ? '' : formatSize(item.size)
      row.appendChild(size)

      if (item.type === 'dir') {
        row.addEventListener('click', () => void loadDir(item.path, 1))
      } else {
        row.addEventListener('click', async () => {
          try {
            await downloadShareFile(token, item.path)
          } catch {
            toast({ message: t('shareView.downloadFailed'), type: 'error' })
          }
        })
      }

      list.appendChild(row)
    }
    host.appendChild(list)

    // ---- 分页 ----
    const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE))
    if (totalPages > 1) {
      host.appendChild(
        createPagination(page, totalPages, (p) => void loadDir(currentPath, p), EXPLORER_PAGINATION_STYLE, {
          prev: t('file.prevPage'),
          next: t('file.nextPage'),
        }),
      )
    }
  }

  void loadDir('/', 1)
}

// ============================================================
// 验证记忆（sessionStorage）
// ============================================================

function readVerified(token: string): boolean {
  try {
    return sessionStorage.getItem(PW_VERIFIED_PREFIX + token) === '1'
  } catch {
    return false
  }
}

function markVerified(token: string): void {
  try {
    sessionStorage.setItem(PW_VERIFIED_PREFIX + token, '1')
  } catch {
    // ignore（隐私模式等）
  }
}

function clearVerified(token: string): void {
  try {
    sessionStorage.removeItem(PW_VERIFIED_PREFIX + token)
  } catch {
    // ignore
  }
}
