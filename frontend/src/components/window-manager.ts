/**
 * 窗口管理器 — 桌面浮动窗口系统。
 *
 * 支持拖拽、缩放、最小化/最大化/关闭、焦点管理。
 * Windows Aero Snap：
 * - 拖到顶部 → 最大化
 * - 拖到左/右边 → 左/右半屏
 * - 拖到四角 → 四分之一屏
 * - 拖拽时显示半透明预览覆盖层
 * - 从最大化/吸附状态拖出时自动恢复原始大小
 */
import { createIcon, iconClass } from '@/components/md'
import { createCircularProgress } from '@/components/md'
import { t } from '@/stores/i18n-store'
import { safeCssColor } from '@/lib/css-safe'
import { createCleanupScope, runInCleanupScope, type CleanupScope } from '@/core/lifecycle'

import type { WindowInstance, SnapState, WorkArea, ResizeDir } from './window-snap'
import {
  getWorkArea,
  getSnapStyles,
  getSnapRect,
  showSnapPreview,
  hideSnapPreview,
  notifyWindowGeometry,
  WINDOW_GEOMETRY_EVENT,
  SNAP_DIRS,
} from './window-snap'
import type { DragApi } from './window-drag'
import { makeDraggable } from './window-drag'
import type { ResizeApi } from './window-resize'
import { makeResizable } from './window-resize'

// Re-export types for external consumers
export type { WindowConfig } from './window-snap'

import type { WindowConfig } from './window-snap'

/** 贴边窗口的"基础取直角"位置（顺序：左上 右上 右下 左下）——
 *  与屏幕边框四角"有连接"的角取直角，其余角（含朝内的）保留圆角。
 *  屏幕边框（.app-content）自身的圆角不动，屏幕角落位置的外观由它的弧线裁出。
 *  与相邻贴边窗口贴合的交界角在 syncWindowClips 里叠加计算。 */
const BASE_SQUARE: Partial<Record<SnapState, { tl: boolean; tr: boolean; br: boolean; bl: boolean }>> = {
  left:  { tl: true,  tr: false, br: false, bl: true },
  right: { tl: false, tr: true,  br: true,  bl: false },
  tl:    { tl: true,  tr: false, br: false, bl: false },
  tr:    { tl: false, tr: true,  br: false, bl: false },
  bl:    { tl: false, tr: false, br: false, bl: true },
  br:    { tl: false, tr: false, br: true,  bl: false },
}

/** 窗口内容渲染工厂：RouteContext 由调用方捕获，返回值可为内容元素 Promise */
type WindowRenderer = () => HTMLElement | Promise<HTMLElement>

/** 标题栏最多展示的协作头像数（超出折叠为 "+n"） */
const COLLAB_AVATAR_MAX = 4

/** 协作头像：名字首字 + 用户色（hover 经全局 tooltip 显示全名） */
function createCollabAvatar(peer: { name: string; color?: string }): HTMLElement {
  const el = document.createElement('span')
  el.className = 'scloud-window-collab-avatar'
  el.textContent = peer.name.trim().charAt(0).toUpperCase() || '?'
  // 用户色来自协作端 awareness（远端可控）：只接受确定的颜色字面量，
  // 拒绝 `red;background-image:url(//evil)` 这类注入（见 lib/css-safe.ts）
  const color = safeCssColor(peer.color)
  if (color) el.style.background = color
  el.title = peer.name
  return el
}

/** 元素是否位于桌面窗口内（整页模式下返回 false） */
export function isInWindow(el: HTMLElement): boolean {
  return el.closest('.scloud-window') !== null
}

/**
 * 键盘焦点是否确实落在 el 所在的窗口（或 el 自身）里 —— 供全局快捷键
 * （Ctrl+F / Ctrl+S / Delete 这类会 preventDefault 甚至 stopPropagation 的）判断该不该响应。
 *
 * 只判断 `.focused` 不够：点状态栏全局搜索框、桌面空白处时窗口并不会失焦，
 * `.focused` 还挂在最后一个窗口上，编辑器会把这些键抢走（全局搜索打不开、
 * 桌面按 Delete 却删掉表格单元格）。
 * 整页模式（不在窗口内）仍照旧响应 —— 那时页面即全部内容，不存在归属歧义。
 */
export function ownsKeyboardFocus(el: HTMLElement): boolean {
  const winEl = el.closest('.scloud-window')
  if (!winEl) return true
  if (!winEl.classList.contains('focused')) return false
  const ae = document.activeElement
  return !!ae && (winEl === ae || winEl.contains(ae))
}

class WindowManager {
  private windows = new Map<string, WindowInstance>()
  private container: HTMLElement | null = null
  /** 窗口层尺寸观察器 — 状态栏换边/浏览器窗口缩放时让吸附窗口重新贴合 */
  private resizeObserver: ResizeObserver | null = null
  private relayoutTimer: ReturnType<typeof setTimeout> | null = null
  private zIndexCounter = 10
  private cascadeOffset = 0
  private snapPreview: HTMLElement | null = null
  private focusedId: string | null = null
  private _onChangeCallbacks: Array<() => void> = []
  /** 每个窗口当前内容对应的清理作用域（页面注册的副作用随窗口生命周期回收） */
  private scopes = new Map<string, CleanupScope>()
  /** 每个窗口当前内容的渲染工厂（窗口内子路由切换后更新，供 rerender 使用） */
  private renderFactories = new Map<string, WindowRenderer>()
  /** 每个窗口的标题点击处理器（编辑器窗口弹出共享菜单等），入参为标题元素（菜单定位锚点） */
  private titleTapHandlers = new Map<string, (anchor: HTMLElement) => void>()
  /** 每个窗口的标题栏操作按钮处理器（独立权限控件），入参为按钮元素（菜单定位锚点） */
  private titleActionHandlers = new Map<string, (anchor: HTMLElement) => void>()
  /**
   * 每个窗口的关闭守卫：返回非空字符串表示需要确认（如"有未保存修改"），
   * 用户取消则中止关闭。窗口内容（编辑器页）在挂载时注册。
   */
  private closeGuards = new Map<string, () => string | null>()

  get size() { return this.windows.size }

  /** 注册/清除窗口关闭守卫（返回提示文案表示需要确认，null 表示可直接关闭） */
  setCloseGuard(id: string, guard: (() => string | null) | null): void {
    if (guard) this.closeGuards.set(id, guard)
    else this.closeGuards.delete(id)
  }

  // ---- 事件回调 ----

  onChange(callback: () => void): void {
    this._onChangeCallbacks.push(callback)
  }

  offChange(callback: () => void): void {
    this._onChangeCallbacks = this._onChangeCallbacks.filter((cb) => cb !== callback)
  }

  toggleShowDesktop(): boolean {
    if (this.windows.size === 0) return false
    const visible = Array.from(this.windows.values()).filter((w) => !w.minimized)
    if (visible.length > 0) {
      visible.forEach((w) => { w.minimized = true; w.el.classList.add('minimized') })
      this.syncWindowClips()
      this.emitChange()
      return true
    }
    this.windows.forEach((w) => { if (w.minimized) this.restore(w.id) })
    return false
  }

  private emitChange(): void {
    for (const cb of this._onChangeCallbacks) {
      try { cb() } catch (e) { console.error('[WM] onChange callback error:', e) }
    }
  }

  has(id: string): boolean { return this.windows.has(id) }

  /** 窗口是否处于最小化状态 */
  isMinimized(id: string): boolean {
    return this.windows.get(id)?.minimized ?? false
  }

  mount(container: HTMLElement) {
    this.container = container
    // 窗口层尺寸变化（状态栏换边、模式切换、浏览器窗口缩放）后，已吸附/最大化
    // 窗口需按新工作区几何重新贴合：窗口是内联像素定位，不会自动跟随容器变化
    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => this.scheduleRelayout())
      this.resizeObserver.observe(container)
    }
    // 窗口几何变化（拖动/缩放/吸附/还原）时，让已打开的 md 下拉/自动完成菜单
    // 重新对齐锚点跟随窗口；不支持重定位则安全关闭，避免菜单飘在原坐标错位。
    document.addEventListener(WINDOW_GEOMETRY_EVENT, this.handleWindowGeometry as EventListener, true)
  }

  unmount() {
    this.resizeObserver?.disconnect()
    this.resizeObserver = null
    document.removeEventListener(WINDOW_GEOMETRY_EVENT, this.handleWindowGeometry as EventListener, true)
    if (this.relayoutTimer) { clearTimeout(this.relayoutTimer); this.relayoutTimer = null }
    // 先回收各窗口内页面注册的副作用（全局导航拦截器 / document 监听等），
    // 再移除 DOM：否则桌面页被路由清理后，这些副作用会悬挂在整个应用上。
    for (const id of Array.from(this.scopes.keys())) this.disposeScope(id)
    this.renderFactories.clear()
    this.titleTapHandlers.clear()
    this.titleActionHandlers.clear()
    this.windows.forEach((win) => win.el.remove())
    this.windows.clear()
    this.container = null
    this.cascadeOffset = 0
    this.focusedId = null
    this._onChangeCallbacks = []
    this.hideSnapPreview()
  }

  /**
   * 窗口几何变化（拖动/缩放/吸附/还原）时，让内部已打开的 md 下拉菜单重新对齐锚点。
   * md-menu（fixed/popover 定位）只在打开瞬间按锚点坐标算一次位置，窗口改 left/top
   * 后不会自动重算，会飘在原坐标；material-web 的 md-menu 暴露了公开的 reposition()
   * —— 源码 menu.ts：reposition() { if (this.open) this.menuPositionController.position() }。
   * 注意：md-select 的 open 是 property、不反射为 attribute，不能用 [open] 选择器。
   */
  private handleWindowGeometry = (e: Event): void => {
    const winEl = e.target as HTMLElement | null
    if (!winEl || !winEl.classList?.contains('scloud-window')) return
    const hosts = winEl.querySelectorAll<HTMLElement>('md-select, md-autocomplete')
    hosts.forEach((el) => {
      if (!(el as unknown as { open?: boolean }).open) return
      const menu = (el.shadowRoot?.querySelector('md-menu') ?? null) as
        | (HTMLElement & { reposition?: () => void })
        | null
      try {
        if (menu && typeof menu.reposition === 'function') {
          menu.reposition()
          return
        }
      } catch {
        /* 重定位失败则回退关闭 */
      }
      ;(el as unknown as { open: boolean }).open = false
    })
  }

  open(config: WindowConfig) {
    if (!this.container) return
    const existing = this.windows.get(config.id)
    if (existing) {
      if (existing.minimized) this.restore(config.id)
      this.focus(config.id)
      return
    }
    const win = this.createWindow(config)
    this.windows.set(config.id, win)
    win.el.classList.add('opening')
    this.container.appendChild(win.el)
    requestAnimationFrame(() => {
      requestAnimationFrame(() => { win.el.classList.remove('opening') })
    })
    this.renderFactories.set(config.id, config.render)
    this.setContent(config.id, config.render())
    this.focus(config.id)
    this.emitChange()
  }

  close(id: string) {
    const win = this.windows.get(id)
    if (!win) return
    // 关闭前确认（窗口内容注册的守卫，如编辑器未保存修改）。
    // 缺少这一步时点窗口关闭按钮会静默丢弃未保存内容。
    const guard = this.closeGuards.get(id)
    if (guard) {
      const message = guard()
      if (message && !window.confirm(message)) return
      this.closeGuards.delete(id)
    }
    this.windows.delete(id)
    this.syncWindowClips()
    // 窗口关闭即回收其内容页面的副作用（拦截器/document 监听/定时器等）
    this.disposeScope(id)
    this.renderFactories.delete(id)
    this.titleTapHandlers.delete(id)
    this.titleActionHandlers.delete(id)
    win.el.classList.add('closing')
    // 关闭焦点窗口时，自动聚焦下一个可见窗口
    if (this.focusedId === id) {
      this.focusedId = null
      const next = Array.from(this.windows.values()).find((w) => !w.minimized)
      if (next) this.focus(next.id)
    }
    this.emitChange()
    // 与 .closing 的 transition 时长(0.18s)保持一致后再移除 DOM
    setTimeout(() => { win.el.remove() }, 180)
  }

  closeAll() {
    Array.from(this.windows.keys()).forEach((id) => this.close(id))
  }

  focus(id: string) {
    const win = this.windows.get(id)
    if (!win) return
    this.zIndexCounter++
    win.el.style.zIndex = String(this.zIndexCounter)
    // 只更新前一个焦点窗口和当前窗口，避免全量遍历
    if (this.focusedId && this.focusedId !== id) {
      const prev = this.windows.get(this.focusedId)
      if (prev) prev.el.classList.remove('focused')
    }
    win.el.classList.add('focused')
    this.focusedId = id
    this.emitChange()
  }

  minimize(id: string) {
    const win = this.windows.get(id)
    if (!win) return
    win.minimized = true
    win.el.classList.add('minimized')
    this.syncWindowClips()
    const next = Array.from(this.windows.values()).find((w) => !w.minimized && w.id !== id)
    if (next) this.focus(next.id)
    else this.emitChange()
  }

  restore(id: string) {
    const win = this.windows.get(id)
    if (!win) return
    win.minimized = false
    win.el.classList.remove('minimized')
    this.syncWindowClips()
    this.focus(id)
  }

  toggleMaximize(id: string) {
    const win = this.windows.get(id)
    if (!win) return
    if (win.maximized || win.snapState !== 'none') {
      this.restoreRect(win, true)
    } else {
      this.saveRect(win)
      this.applySnap(win, 'maximized')
    }
  }

  /** 当前（最近获得焦点）窗口 id；无窗口时返回 null。供 refreshPage 判断是否窗口内页面 */
  activeWindowId(): string | null {
    return this.focusedId
  }

  /**
   * 更新窗口标题 / 图标 / 模式标识 / 协作者头像 / 标题点击行为。
   *
   * 编辑器窗口按打开的文件调用：窗口图标 = 文件类型图标，标题 = 文件名，
   * 文件名尾部小图标标识"编辑 / 预览"模式，标题右侧（控制按钮左边）显示
   * 实时编辑者头像，点击标题可打开权限设置（见 pages/editor.ts）。
   * modeIcon 传 null 隐藏模式标识；collaborators 传 [] 隐藏头像区。
   */
  setWindowMeta(
    id: string,
    meta: {
      title?: string
      icon?: string
      iconColor?: string
      modeIcon?: string | null
      modeLabel?: string
      /** 实时编辑者（协作中他人）：显示在窗口控制按钮左侧 */
      collaborators?: { name: string; color?: string }[]
      /** 标题是否可点击（可点击时加 hover 提示样式） */
      titleClickable?: boolean
      /** 标题点击处理器（入参为标题元素，可用作菜单锚点）；传 null 清除 */
      onTitleClick?: ((anchor: HTMLElement) => void) | null
      /** 标题悬浮提示（如"点击设置权限"），空串清除 */
      titleHint?: string
      /**
       * 标题栏独立操作按钮（如可编辑文件的"共享与权限"控件）：
       * 显示在文件名尾部，点击回调拿到按钮元素作菜单锚点；传 null 隐藏
       */
      titleAction?: { icon: string; label: string; onClick: (anchor: HTMLElement) => void } | null
    },
  ): void {
    const win = this.windows.get(id)
    if (!win) return

    if (meta.title !== undefined) {
      const titleEl = win.el.querySelector<HTMLElement>('.scloud-window-title')
      if (titleEl) titleEl.textContent = meta.title
    }

    if (meta.titleClickable !== undefined) {
      const titleEl = win.el.querySelector<HTMLElement>('.scloud-window-title')
      titleEl?.classList.toggle('clickable', meta.titleClickable)
    }

    if (meta.onTitleClick !== undefined) {
      if (meta.onTitleClick) this.titleTapHandlers.set(id, meta.onTitleClick)
      else this.titleTapHandlers.delete(id)
    }

    if (meta.titleAction !== undefined) {
      const btn = win.el.querySelector<HTMLElement>('.scloud-titlebar-action')
      if (btn) {
        if (!meta.titleAction) {
          btn.hidden = true
          btn.replaceChildren()
          btn.removeAttribute('title')
          btn.removeAttribute('aria-label')
          this.titleActionHandlers.delete(id)
        } else {
          btn.hidden = false
          btn.replaceChildren(createIcon(meta.titleAction.icon))
          btn.title = meta.titleAction.label
          btn.setAttribute('aria-label', meta.titleAction.label)
          this.titleActionHandlers.set(id, meta.titleAction.onClick)
        }
      }
    }

    if (meta.titleHint !== undefined) {
      const titleEl = win.el.querySelector<HTMLElement>('.scloud-window-title')
      if (titleEl) {
        if (meta.titleHint) titleEl.title = meta.titleHint
        else titleEl.removeAttribute('title')
      }
    }

    if (meta.collaborators !== undefined) {
      const box = win.el.querySelector<HTMLElement>('.scloud-window-collab')
      if (box) {
        const peers = meta.collaborators
        const shown = peers.slice(0, COLLAB_AVATAR_MAX).map(createCollabAvatar)
        if (peers.length > COLLAB_AVATAR_MAX) {
          const more = document.createElement('span')
          more.className = 'scloud-window-collab-avatar scloud-window-collab-more'
          more.textContent = `+${peers.length - COLLAB_AVATAR_MAX}`
          more.title = peers.map((p) => p.name).join(', ')
          shown.push(more)
        }
        box.replaceChildren(...shown)
        box.hidden = peers.length === 0
      }
    }

    if (meta.icon !== undefined) {
      const iconEl = win.el.querySelector<HTMLElement>('.scloud-titlebar-icon')
      if (iconEl) {
        iconEl.className = `scloud-icon ${iconClass(meta.icon)} scloud-titlebar-icon`
        // 文件类型图标用固定类别色（不随主题）；未指定时保留 createWindow 的主题色
        if (meta.iconColor) iconEl.style.color = meta.iconColor
      }
    }

    if (meta.modeIcon !== undefined) {
      const modeEl = win.el.querySelector<HTMLElement>('.scloud-titlebar-mode')
      if (modeEl) {
        if (meta.modeIcon === null) {
          modeEl.hidden = true
          modeEl.className = 'scloud-titlebar-mode'
          modeEl.removeAttribute('title')
          modeEl.removeAttribute('aria-label')
        } else {
          modeEl.className = `scloud-icon ${iconClass(meta.modeIcon)} scloud-titlebar-mode`
          modeEl.hidden = false
          const label = meta.modeLabel || ''
          if (label) {
            modeEl.title = label
            modeEl.setAttribute('aria-label', label)
          }
        }
      }
    }
  }

  /**
   * 替换窗口内容，并回收上一份内容的页面副作用。
   *
   * 页面在渲染期间通过 router.setCleanup 注册的清理函数会绑定到本次内容的作用域
   * （见 core/lifecycle），因此内容替换 / 窗口关闭时能统一回收——修复"窗口关掉了，
   * pages/files 抢占的全局导航拦截器还在"造成的导航假死。
   */
  setContent(id: string, content: HTMLElement | Promise<HTMLElement>) {
    if (!this.windows.has(id)) return
    this.disposeScope(id)
    const scope = createCleanupScope()
    this.scopes.set(id, scope)
    // runInCleanupScope 覆盖异步渲染：页面在 await 之后注册的清理仍归属本作用域
    this.updateContent(id, runInCleanupScope(scope, () => content))
  }

  /**
   * 向窗口内容作用域追加清理函数（供"生命周期晚于初始渲染"的副作用登记）。
   *
   * 为什么需要它：`createEditorPage` 这类页面 renderer 是**同步**的，`config.render()`
   * 在 open() 里于 setContent 之前就整段跑完了；setContent 拿到非 Promise 的返回值
   * 会让 runInCleanupScope 在同步返回时立即退栈 —— 于是页面内任何 router.setCleanup
   * 都只能进路由清理栈。而**关闭窗口不触发路由切换**，那些副作用便永久悬挂：
   * 典型如 loadFile 里 await 之后才挂载的 office 编辑器，handle.destroy() 从不执行，
   * 协作 provider / WebSocket 一直在线，反复开关窗口就让同一个人在房间里叠加出
   * 多个"自己"（重复协作者），还会白占编辑席位。
   *
   * 窗口不存在 / 内容已替换（作用域已释放）时立刻执行 fn，避免副作用泄漏。
   */
  addWindowCleanup(id: string, fn: () => void): void {
    const scope = this.scopes.get(id)
    if (!scope) {
      fn()
      return
    }
    scope.add(fn)
  }

  /**
   * 用新的渲染工厂替换窗口内容（窗口内子路由切换时使用）。
   * 同时记录工厂，保证后续 rerender 反映最新路径，而不是打开窗口时捕获的旧 ctx。
   */
  renderWith(id: string, factory: WindowRenderer) {
    if (!this.windows.has(id)) return
    this.renderFactories.set(id, factory)
    this.setContent(id, factory())
  }

  /**
   * 重渲染窗口内容（保留窗口位置/尺寸，仅重建内容），
   * 使用该窗口最近一次的渲染工厂（见 renderWith）。
   * 返回 false 表示窗口不存在或无可用工厂（调用方应回退到路由级刷新）。
   */
  rerender(id: string): boolean {
    if (!this.windows.has(id)) return false
    const factory = this.renderFactories.get(id)
    if (!factory) return false
    this.setContent(id, factory())
    return true
  }

  /** 释放窗口内容作用域（幂等）。 */
  private disposeScope(id: string): void {
    const scope = this.scopes.get(id)
    if (!scope) return
    this.scopes.delete(id)
    scope.dispose()
  }

  updateContent(id: string, content: HTMLElement | Promise<HTMLElement>) {
    const win = this.windows.get(id)
    if (!win) return
    // 保留旧内容直到新内容就绪再一次性替换：否则每次切换 section / 保存配置重渲染
    // 都会先清空内容、闪一下 loading 转圈，体验上就是"窗口闪烁"。
    // 仅首次渲染（contentEl 尚空）才显示加载态；重渲染期间保留旧内容，新内容
    // 异步就位后整块替换（replaceChildren 一次完成清空+插入，无中间空白帧）。
    const hasOld = win.contentEl.childElementCount > 0
    const swap = (el: HTMLElement) => {
      // 窗口已被关闭/替换则不写入
      if (this.windows.get(id) !== win) return
      win.contentEl.replaceChildren(el)
    }
    if (content instanceof Promise) {
      if (!hasOld) {
        const loading = document.createElement('div')
        loading.className = 'loading-center'
        loading.appendChild(createCircularProgress(true))
        win.contentEl.appendChild(loading)
      }
      content
        .then((el) => swap(el))
        .catch(() => {
          const err = document.createElement('div')
          err.className = 'empty-state'
          const p = document.createElement('p')
          p.textContent = t('common.failed')
          err.appendChild(p)
          swap(err)
        })
    } else {
      swap(content)
    }
  }

  // ---- 内部方法 ----

  private saveRect(win: WindowInstance): void {
    const rect = win.el.getBoundingClientRect()
    const containerRect = this.container?.getBoundingClientRect()
    win.prevRect = {
      left: rect.left - (containerRect?.left || 0),
      top: rect.top - (containerRect?.top || 0),
      width: rect.width,
      height: rect.height,
    }
  }

  private restoreRect(win: WindowInstance, animate = false): void {
    const r = win.prevRect
    if (animate) this.beginTransition(win)
    win.el.style.left = r.left + 'px'
    win.el.style.top = r.top + 'px'
    win.el.style.width = r.width + 'px'
    win.el.style.height = r.height + 'px'
    win.maximized = false
    win.snapState = 'none'
    win.el.classList.remove('maximized', 'snapped', ...SNAP_DIRS.map((s) => `snap-${s}`))
    this.syncWindowClips()
    notifyWindowGeometry(win.el)
  }

  /**
   * 重算所有贴边窗口的角裁剪（内联 clip-path），两类"连接"处取直角：
   *  1. 与屏幕边框四角连接（基础值，见 BASE_SQUARE）；
   *  2. 与另一个贴边窗口的边贴合（窗口之间严丝合缝拼合，交界段两端的角也取直，
   *     两侧同时处理，交界处不留背景缺口）。
   * 其余角保留 16px 圆角；非贴边窗口清掉内联裁剪。
   */
  private syncWindowClips(): void {
    const wa = this.getWorkArea()
    const eps = 0.5
    const R = 'var(--scloud-radius-xl)'
    const geos: Array<{ win: WindowInstance; l: number; t: number; r: number; b: number }> = []
    for (const win of this.windows.values()) {
      if (win.minimized || !BASE_SQUARE[win.snapState]) continue
      const [l, t, w, h] = getSnapRect(win.snapState, wa)
      geos.push({ win, l, t, r: l + w, b: t + h })
    }
    for (const g of geos) {
      const base = BASE_SQUARE[g.win.snapState]!
      let { tl, tr, br, bl } = base
      for (const o of geos) {
        if (o.win === g.win) continue
        // 右边缘 ↔ 对方左边缘（竖向接缝）：对方覆盖到本窗顶/底 → 对应角取直
        if (Math.abs(g.r - o.l) < eps && o.t < g.b - eps && o.b > g.t + eps) {
          if (o.t <= g.t + eps) tr = true
          if (o.b >= g.b - eps) br = true
        }
        // 左边缘 ↔ 对方右边缘
        if (Math.abs(g.l - o.r) < eps && o.t < g.b - eps && o.b > g.t + eps) {
          if (o.t <= g.t + eps) tl = true
          if (o.b >= g.b - eps) bl = true
        }
        // 下边缘 ↔ 对方上边缘（横向接缝）
        if (Math.abs(g.b - o.t) < eps && o.l < g.r - eps && o.r > g.l + eps) {
          if (o.l <= g.l + eps) bl = true
          if (o.r >= g.r - eps) br = true
        }
        // 上边缘 ↔ 对方下边缘
        if (Math.abs(g.t - o.b) < eps && o.l < g.r - eps && o.r > g.l + eps) {
          if (o.l <= g.l + eps) tl = true
          if (o.r >= g.r - eps) tr = true
        }
      }
      const rr = (square: boolean): string => (square ? '0' : R)
      g.win.el.style.clipPath = `inset(0 round ${rr(tl)} ${rr(tr)} ${rr(br)} ${rr(bl)})`
    }
    // 非贴边窗口（自由/最大化/最小化）清掉内联裁剪
    for (const win of this.windows.values()) {
      if (win.minimized || !BASE_SQUARE[win.snapState]) win.el.style.clipPath = ''
    }
  }

  private beginTransition(win: WindowInstance): void {
    win.el.classList.add('snapping')
    void win.el.offsetWidth
    if (win._snapTimer) clearTimeout(win._snapTimer)
    win._snapTimer = window.setTimeout(() => {
      win.el.classList.remove('snapping')
      win._snapTimer = undefined
    }, 280)
  }

  private applySnap(win: WindowInstance, state: SnapState): void {
    const wa = this.getWorkArea()
    this.beginTransition(win)
    win.maximized = state === 'maximized'
    win.snapState = state
    win.el.classList.toggle('maximized', win.maximized)
    win.el.classList.toggle('snapped', state !== 'none')
    // 方向类：框架模式下窗口按方向决定哪几个角交给 .app-content 裁 ——
    // 与内容区角重合的角不自裁（避免两条重合弧线叠加出细痕），自由角仍由窗口自裁
    for (const s of SNAP_DIRS) win.el.classList.toggle(`snap-${s}`, state === s)
    const [l, t, w, h] = getSnapStyles(state, wa)
    win.el.style.left = l
    win.el.style.top = t
    win.el.style.width = w
    win.el.style.height = h
    this.syncWindowClips()
    notifyWindowGeometry(win.el)
    // 不做像素吸附收尾：窗口层边界（= 内容区矩形）是布局浮点值（如 1424.8px），
    // 而吸附会把窗口的四边 round 到设备像素网格，两者最多错开半个物理像素 ——
    // 于是窗口圆角与 .app-content 裁剪圆角不同心，弧线嵌合不齐（一圈错位痕迹）。
    // 保持窗口严格等于 snap 几何后，两个圆角同圆心同半径、精确重合；
    // 直边处的亚像素由"窗口与 shell 边框同色"兜底，不会显现
  }

  private createWindow(config: WindowConfig): WindowInstance {
    const w = config.width || 720
    const h = config.height || 480
    const containerRect = this.container?.getBoundingClientRect() || { width: 1200, height: 800 }
    const x = Math.min(80 + this.cascadeOffset, Math.max(0, containerRect.width - w - 20))
    const y = Math.min(20 + this.cascadeOffset, Math.max(0, containerRect.height - h - 20))
    this.cascadeOffset = (this.cascadeOffset + 28) % 140

    const el = document.createElement('div')
    el.className = 'scloud-window'
    el.dataset.windowId = config.id
    el.style.cssText = `left:${x}px;top:${y}px;width:${w}px;height:${h}px`

    // 标题栏
    const titleBar = document.createElement('div')
    titleBar.className = 'scloud-window-titlebar'

    const iconEl = createIcon(config.icon)
    iconEl.classList.add('scloud-titlebar-icon')
    titleBar.appendChild(iconEl)

    const title = document.createElement('span')
    title.className = 'scloud-window-title'
    title.textContent = config.title
    titleBar.appendChild(title)

    // 文件名尾部模式标识（编辑 / 预览）：编辑器窗口按打开的文件动态显示，默认隐藏
    const modeIcon = document.createElement('i')
    modeIcon.className = 'scloud-titlebar-mode'
    modeIcon.hidden = true
    titleBar.appendChild(modeIcon)

    // 独立权限 / 共享控件（可编辑文件显示）：点击弹出快捷菜单（见 setWindowMeta.titleAction）
    const actionBtn = document.createElement('button')
    actionBtn.type = 'button'
    actionBtn.className = 'scloud-titlebar-action'
    actionBtn.hidden = true
    actionBtn.addEventListener('click', (e) => {
      e.stopPropagation()
      this.titleActionHandlers.get(config.id)?.(actionBtn)
    })

    // 撑开控件区：标题区只保留「文件图标 + 文件名 + 模式标识」成组靠左，
    // 权限 / 共享控件与协作头像、窗口控制按钮一起靠右
    const titleSpacer = document.createElement('div')
    titleSpacer.className = 'scloud-window-titlebar-spacer'
    titleBar.appendChild(titleSpacer)
    titleBar.appendChild(actionBtn)

    // 实时编辑者（协作头像）：位于窗口控制按钮左侧，默认隐藏
    const collabBar = document.createElement('div')
    collabBar.className = 'scloud-window-collab'
    collabBar.hidden = true
    titleBar.appendChild(collabBar)

    // 标题点击（非拖拽）：编辑器窗口用它弹出共享菜单（事件来自 window-drag 的点击判定）
    titleBar.addEventListener('scloud:window-title-tap', () => {
      const handler = this.titleTapHandlers.get(config.id)
      const titleEl = titleBar.querySelector<HTMLElement>('.scloud-window-title')
      if (handler && titleEl) handler(titleEl)
    })

    // 控制按钮
    const controls = document.createElement('div')
    controls.className = 'scloud-window-controls'
    const makeCtrlBtn = (iconName: string, label: string, onClick: () => void, iconSize = 16) => {
      // 自绘按钮：不用 md-icon-button，图标居中与悬浮圈完全可控（样式见 _window-manager.css）
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'scloud-window-ctrl'
      btn.setAttribute('aria-label', label)
      const icon = createIcon(iconName)
      icon.style.fontSize = `${iconSize}px`
      btn.appendChild(icon)
      btn.addEventListener('click', (e) => { e.stopPropagation(); onClick() })
      return btn
    }
    controls.appendChild(makeCtrlBtn('remove', t('window.minimize'), () => this.minimize(config.id)))
    // crop_square 字形几乎占满 em 框，比 remove/close 显大，单独缩小一号
    controls.appendChild(makeCtrlBtn('crop_square', t('window.maximize'), () => this.toggleMaximize(config.id), 14))
    controls.appendChild(makeCtrlBtn('close', t('window.close'), () => this.close(config.id)))
    titleBar.appendChild(controls)
    el.appendChild(titleBar)

    // 内容区
    const contentEl = document.createElement('div')
    contentEl.className = 'scloud-window-content'
    el.appendChild(contentEl)

    // 拖拽
    this.setupDrag(el, titleBar)

    // 缩放手柄
    const resizeDirs = ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw'] as const
    for (const dir of resizeDirs) {
      const handle = document.createElement('div')
      handle.className = `scloud-window-resize r-${dir}`
      handle.dataset.resizeDir = dir
      el.appendChild(handle)
      this.setupResize(el, handle, dir)
    }

    titleBar.addEventListener('dblclick', (e) => {
      if ((e.target as HTMLElement).closest('.scloud-window-controls button')) return
      this.toggleMaximize(config.id)
    })

    el.addEventListener('pointerdown', () => this.focus(config.id))

    return {
      id: config.id, config, el, contentEl,
      minimized: false, maximized: false, snapState: 'none',
      prevRect: { left: 0, top: 0, width: 0, height: 0 },
    }
  }

  // ---- DragApi 实现 ----

  private getWindowByEl(el: HTMLElement): WindowInstance | undefined {
    return this.windows.get(el.dataset.windowId || '')
  }

  private setupDrag(el: HTMLElement, handle: HTMLElement): void {
    const api: DragApi = {
      getWindow: (el) => this.getWindowByEl(el),
      getContainerRect: () => this.container?.getBoundingClientRect(),
      getWorkArea: () => this.getWorkArea(),
      showSnapPreview: (zone) => this.showSnapPreview(zone),
      hideSnapPreview: () => this.hideSnapPreview(),
      saveRect: (win) => this.saveRect(win),
      restoreRect: (win, animate) => this.restoreRect(win, animate),
      applySnap: (win, state) => this.applySnap(win, state),
      clearSnapTimer: (win) => {
        win.el.classList.remove('snapping')
        if (win._snapTimer) { clearTimeout(win._snapTimer); win._snapTimer = undefined }
      },
    }
    makeDraggable(el, handle, api)
  }

  // ---- ResizeApi 实现 ----

  private setupResize(el: HTMLElement, handle: HTMLElement, dir: ResizeDir): void {
    const api: ResizeApi = {
      getWindow: (el) => this.getWindowByEl(el),
      beginTransition: (win) => this.beginTransition(win),
      clearSnapTimer: (win) => {
        win.el.classList.remove('snapping')
        if (win._snapTimer) { clearTimeout(win._snapTimer); win._snapTimer = undefined }
      },
    }
    makeResizable(el, handle, dir, api)
  }

  // ---- Snap preview ----

  private showSnapPreview(zone: SnapState): void {
    if (!this.snapPreview) {
      this.snapPreview = document.createElement('div')
      this.snapPreview.className = 'scloud-snap-preview'
      this.container?.appendChild(this.snapPreview)
    }
    const wa = this.getWorkArea()
    showSnapPreview(this.container, this.snapPreview, zone, wa)
  }

  private hideSnapPreview(): void {
    hideSnapPreview(this.snapPreview)
  }

  // ---- 工作区变化后的重排 ----

  /** 去抖：等窗口层 0.3s 过渡结束、尺寸稳定后再重排，避免过渡中反复重算 */
  private scheduleRelayout(): void {
    if (this.relayoutTimer) clearTimeout(this.relayoutTimer)
    this.relayoutTimer = setTimeout(() => {
      this.relayoutTimer = null
      this.relayoutSnappedWindows()
    }, 240)
  }

  /** 保持吸附状态，按当前工作区几何重新计算已吸附/最大化窗口的位置与尺寸 */
  private relayoutSnappedWindows(): void {
    this.windows.forEach((win) => {
      // 未吸附窗口维持用户手动摆放；缩放中的窗口有自己的实时几何（吸附态不可缩放）
      if (win.snapState === 'none') return
      if (win.el.classList.contains('resizing')) return
      this.applySnap(win, win.snapState)
    })
  }

  // ---- 工作区计算 ----

  private getWorkArea(): WorkArea {
    return getWorkArea(this.container)
  }
}

export const windowManager = new WindowManager()
