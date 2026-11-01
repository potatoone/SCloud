/**
 * UI 工具 — 对话框 / 加载 / 分页 / 空状态 / toast。
 *
 * 对话框、加载、分页已改为自绘实现（见 components/widgets.ts），
 * 不再依赖 Material Web（md-*）组件 —— 尺寸与全应用统一。
 */
import { createIcon, createIconButton, iconHTML } from '@/components/md'
import {
  xButton,
  xConfirmDialog,
  xInputDialog,
  xDialog,
  xLoading,
} from '@/components/widgets'
import { t } from '@/stores/i18n-store'

// ============================================================
// Toast / Snackbar（material-web 无 snackbar 组件，自定义实现）
// ============================================================

export interface ToastOptions {
  message: string
  type?: 'info' | 'success' | 'error' | 'warning'
  /** 应用图标名（Remix Icon），不传则按 type 选默认图标 */
  icon?: string
  duration?: number
}

/** type → 默认图标 */
const TOAST_ICON: Record<string, string> = {
  info: 'info',
  success: 'check',
  error: 'error',
  warning: 'error',
}

// 当前活跃的 toast 元素（互斥：新 toast 来时先让旧的退场）
let activeToast: HTMLElement | null = null

/** 收缩并移除指定 toast（两阶段：先缩回球，再飞走） */
function dismissToast(el: HTMLElement): void {
  if (!el.parentElement) return
  // 第一步：缩回球态（文字淡出 + width 收回）
  el.classList.remove('scloud-toast-expanded')
  el.classList.add('scloud-toast-collapsing')
  // 第二步：向上飞走 + 淡出
  setTimeout(() => {
    el.classList.add('scloud-toast-flying')
  }, 420)
  // 完全移除
  setTimeout(() => el.remove(), 900)
}

/** 显示消息提示 — 圆球向下滑出 → 扩展为长胶囊（同一时刻仅一个） */
export function toast(opts: ToastOptions | string): void {
  const options = typeof opts === 'string' ? { message: opts } : opts
  const iconName = options.icon || TOAST_ICON[options.type || 'info'] || 'info'

  // 互斥：先让上一个 toast 退场
  if (activeToast) {
    dismissToast(activeToast)
    activeToast = null
  }

  const el = document.createElement('div')
  el.className = 'scloud-toast'
  // 无障碍：屏幕阅读器以礼貌方式播报提示
  el.setAttribute('role', 'status')
  el.setAttribute('aria-live', 'polite')
  if (options.type) el.classList.add(`scloud-toast-${options.type}`)

  // 左侧圆球图标
  const ball = document.createElement('div')
  ball.className = 'scloud-toast-ball'
  const iconEl = createIcon(iconName)
  iconEl.classList.add('scloud-toast-icon')
  ball.appendChild(iconEl)
  el.appendChild(ball)

  // 消息文字
  const msg = document.createElement('span')
  msg.className = 'scloud-toast-msg'
  msg.textContent = options.message
  el.appendChild(msg)

  document.body.appendChild(el)
  activeToast = el

  // 触发动画：第一阶段球滑出，第二阶段从球位置扩展为胶囊
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      el.classList.add('scloud-toast-visible')
      // 等球滑出动画完成后（420ms），再扩展为胶囊
      setTimeout(() => el.classList.add('scloud-toast-expanded'), 420)
    })
  })

  // 收缩 + 移除（支持鼠标悬浮暂停）
  const duration = options.duration ?? 3000
  let timer: ReturnType<typeof setTimeout> | null = null
  let remaining = duration
  let startTime = Date.now()

  function startTimer() {
    startTime = Date.now()
    timer = setTimeout(() => {
      if (activeToast === el) activeToast = null
      dismissToast(el)
    }, remaining)
  }

  function clearTimer() {
    if (timer) { clearTimeout(timer); timer = null }
    remaining -= Date.now() - startTime
    if (remaining < 0) remaining = 0
  }

  el.addEventListener('mouseenter', clearTimer)
  el.addEventListener('mouseleave', startTimer)

  startTimer()
}

// ============================================================
// Dialog
// ============================================================

/** 确认对话框（自绘） */
export function confirmDialog(opts: {
  title?: string
  content?: string
  confirmText?: string
  cancelText?: string
}): Promise<boolean> {
  return xConfirmDialog(opts)
}

/** 同名冲突处理方式 */
export type ConflictChoice = 'skip' | 'overwrite'

/**
 * 同名冲突对话框。
 *
 * 与 confirmDialog 的差异：跳过 / 覆盖都是"主动作"（无取消按钮），
 * 点击遮罩或 ESC 关闭时返回 null，表示暂不处理（任务保持 conflict 状态）。
 */
export function conflictDialog(opts: {
  name: string
  isDir?: boolean
  title?: string
  message?: string
  skipText?: string
  overwriteText?: string
}): Promise<ConflictChoice | null> {
  return new Promise((resolve) => {
    const body = document.createElement('div')
    body.className = 'admin-dialog__body admin-dialog__text'
    body.textContent =
      opts.message ||
      (opts.isDir
        ? t('upload.conflictMessageDir', { name: opts.name })
        : t('upload.conflictMessage', { name: opts.name }))

    const actions = document.createElement('div')
    actions.className = 'admin-dialog__foot'

    const skipBtn = xButton('text', opts.skipText || t('upload.conflictSkip'))
    skipBtn.addEventListener('click', () => { dialog.close('skip') })

    const overwriteBtn = xButton('filled', opts.overwriteText || t('upload.conflictOverwrite'))
    overwriteBtn.addEventListener('click', () => { dialog.close('overwrite') })

    actions.append(skipBtn, overwriteBtn)

    const dialog = xDialog({
      title: opts.title || t('upload.conflictTitle'),
      content: body,
      actions,
    })
    dialog.show()

    // 统一在 closed 中结算：按钮点击写入 returnValue，遮罩/ESC 关闭时为其他值
    dialog.el.addEventListener('closed', () => {
      const rv = dialog.returnValue
      resolve(rv === 'skip' || rv === 'overwrite' ? rv : null)
    })
  })
}

/** 输入对话框（自绘） */
export function inputDialog(opts: {
  title?: string
  label?: string
  value?: string
  placeholder?: string
  type?: string
  confirmText?: string
  cancelText?: string
}): Promise<string | null> {
  return xInputDialog(opts)
}

// ============================================================
// Loading
// ============================================================

/** 创建加载指示器（自绘 spinner） */
export function createLoading(): HTMLElement {
  return xLoading()
}

// ============================================================
// Icon
// ============================================================

/** 创建图标元素（Remix Icon，CSS class 模式） */
export { createIcon, iconHTML }

/** 创建带图标按钮 */
export { createIconButton }

// ============================================================
// 页面骨架
// ============================================================

/** 创建页面容器 */
export function createPage(title?: string, subtitle?: string): { container: HTMLElement; content: HTMLElement } {
  const container = document.createElement('div')
  container.className = 'page'

  if (title) {
    const header = document.createElement('div')
    header.className = 'page-header'
    const titleDiv = document.createElement('div')
    const h1 = document.createElement('h2')
    h1.className = 'page-title'
    h1.textContent = title
    titleDiv.appendChild(h1)
    if (subtitle) {
      const p = document.createElement('p')
      p.className = 'page-subtitle'
      p.textContent = subtitle
      titleDiv.appendChild(p)
    }
    header.appendChild(titleDiv)
    container.appendChild(header)
  }

  const content = document.createElement('div')
  container.appendChild(content)

  return { container, content }
}

// ============================================================
// 分页
// ============================================================

/** 分页组件样式变体 */
export interface PaginationStyle {
  /** 外层容器 class */
  containerClass: string
  /** 页码信息元素 class */
  infoClass: string
  /** 禁用态额外 class（不传则用内联 opacity） */
  disabledClass?: string
}

/** 管理后台分页样式（默认） */
export const ADMIN_PAGINATION_STYLE: PaginationStyle = {
  containerClass: 'admin-pagination',
  infoClass: 'admin-pagination__info',
}

/** 文件列表 / 资源管理器分页样式 */
export const EXPLORER_PAGINATION_STYLE: PaginationStyle = {
  containerClass: 'explorer-pagination',
  infoClass: 'explorer-pagination-info',
  disabledClass: 'pagination-disabled',
}

/**
 * 创建分页组件（单一实现，自绘按钮）。
 *
 * disabled 是普通 button 的布尔属性：直接赋值即可，不会出现
 * setAttribute('disabled','false') 仍禁用的坑（此前两处实现中有一处即因此失效）。
 */
export function createPagination(
  current: number,
  total: number,
  onPage: (p: number) => void,
  style: PaginationStyle = ADMIN_PAGINATION_STYLE,
  labels: { prev: string; next: string } = { prev: t('admin.prevPage'), next: t('admin.nextPage') },
): HTMLElement {
  const wrapper = document.createElement('div')
  wrapper.className = style.containerClass

  const applyDisabled = (btn: HTMLButtonElement, disabled: boolean) => {
    btn.disabled = disabled
    if (!disabled) return
    btn.style.pointerEvents = 'none'
    if (style.disabledClass) btn.classList.add(style.disabledClass)
    else btn.style.opacity = '0.5'
  }

  const prevBtn = xButton('text', labels.prev)
  applyDisabled(prevBtn, current <= 1)
  prevBtn.addEventListener('click', () => { if (current > 1) onPage(current - 1) })
  wrapper.appendChild(prevBtn)

  const info = document.createElement('span')
  info.className = style.infoClass
  info.textContent = `${current} / ${total}`
  wrapper.appendChild(info)

  const nextBtn = xButton('text', labels.next)
  applyDisabled(nextBtn, current >= total)
  nextBtn.addEventListener('click', () => { if (current < total) onPage(current + 1) })
  wrapper.appendChild(nextBtn)

  return wrapper
}

/** 创建空状态 */
export function createEmptyState(message: string, icon = 'folder_off'): HTMLElement {
  const div = document.createElement('div')
  div.className = 'empty-state'
  const iconEl = createIcon(icon)
  div.appendChild(iconEl)
  const p = document.createElement('p')
  p.textContent = message
  div.appendChild(p)
  return div
}
