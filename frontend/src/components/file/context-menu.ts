/**
 * 统一右键菜单系统 — Windows / macOS 资源管理器风格
 *
 * 特性:
 * - MD3 Expressive 实体卡片样式（无毛玻璃）
 * - 支持子菜单（hover 展开，支持多级嵌套）
 * - 支持图标 + 快捷键标签 + 禁用态
 * - 支持 checkbox 切换项（如「只读」属性）
 * - 菜单项分组（分隔线）+ 分组标题
 * - 键盘导航（↑↓ Enter Esc）
 * - 边界自动调整（不超出视口）
 * - 动画入场/退场（scale + fade）
 * - 全局单例管理（同时只有一个菜单打开）
 */
import '@/components/md'
import { createIcon } from '@/components/md'
import { WINDOW_GEOMETRY_EVENT } from '@/components/window-snap'

import type {
  ContextMenuCommand,
  ContextMenuItemOptions,
  SubmenuOptions,
  GroupLabelOptions,
  CloseReason,
  CloseCallback,
} from './context-menu-types'

// Re-export types for backward compatibility.
// 注意：这里**只**重导出类型。曾在此重导出 context-menu-helpers 的
// showFileContextMenu，而 helpers 又 import 本文件的 showContextMenu ——
// 形成 import 环（context-menu → helpers → context-menu）。该导出在全仓库
// 无调用方（desktop-icons.ts 的同名函数是本地私有实现），故删除以断开环。
// 需要 helpers 的能力请直接从 './context-menu-helpers' 导入。
export type {
  ContextMenuCommand,
  ContextMenuItemOptions,
  SubmenuOptions,
  GroupLabelOptions,
  CloseReason,
  CloseCallback,
} from './context-menu-types'

// ============================================================
// ContextMenu 类
// ============================================================

export class ContextMenu {
  private el: HTMLElement
  private itemsEl: HTMLElement
  private open = false
  private closeCallback: CloseCallback | null = null
  private activeSubmenu: ContextMenu | null = null
  private parentMenu: ContextMenu | null = null
  private focusedIndex = -1
  private itemElements: HTMLElement[] = []
  /** 菜单项 → 悬停/聚焦预览回调（onHover），键盘上下键也要触发预览 */
  private hoverHandlers = new Map<HTMLElement, () => void>()
  /**
   * 锚点元素与打开时的视口矩形 —— 浮层挂在 body（fixed），锚点却在窗口里，
   * 窗口拖动 / 缩放 / 内容滚动都会让两者错位，靠这两个值做增量重定位。
   */
  private anchorEl: HTMLElement | null = null
  private anchorRect: DOMRect | null = null
  private _handleKeydown: ((e: KeyboardEvent) => void) | null = null
  private _handleClickOutside: ((e: MouseEvent) => void) | null = null
  private _handleReposition: (() => void) | null = null

  constructor() {
    this.el = document.createElement('div')
    this.el.className = 'ctx-menu'
    this.el.setAttribute('role', 'menu')
    this.el.tabIndex = -1

    this.itemsEl = document.createElement('div')
    this.itemsEl.className = 'ctx-menu-items'
    this.el.appendChild(this.itemsEl)

    // 退场动画结束即从 DOM 移除。动画名必须与 _menu.css 的
    // `@keyframes ctx-menu-out`（.ctx-menu-exiting）一致 —— 此前写成
    // 'ctx-menu-exit'，事件永不命中，每个关闭过的菜单都会永久留在 body 下
    // （office 的菜单每次交互新建，等于每次开菜单泄漏一棵 DOM 子树）。
    this.el.addEventListener('animationend', (e) => {
      if (e.animationName === 'ctx-menu-out') this.el.remove()
    })
  }

  // ---- 构建方法链 ----

  item(opts: ContextMenuItemOptions): this {
    if (opts.hidden) return this

    const isDisabled = opts.disabled || (opts.enabled ? !opts.enabled() : false)

    const item = document.createElement('div')
    item.className = 'ctx-menu-item'
    item.setAttribute('role', 'menuitem')
    item.dataset.label = opts.label.toLowerCase()

    if (isDisabled) {
      item.classList.add('disabled')
      item.setAttribute('aria-disabled', 'true')
    }
    if (opts.danger) item.classList.add('danger')
    if (opts.checked) item.classList.add('checked')

    const left = document.createElement('span')
    left.className = 'ctx-menu-left'

    if (opts.icon || opts.prefix) {
      const iconArea = document.createElement('span')
      iconArea.className = 'ctx-menu-icon'
      if (opts.prefix instanceof HTMLElement) {
        iconArea.appendChild(opts.prefix)
      } else if (opts.icon) {
        iconArea.appendChild(createIcon(opts.icon))
      } else {
        iconArea.innerHTML = opts.prefix || ''
      }
      left.appendChild(iconArea)
    }

    const label = document.createElement('span')
    label.className = 'ctx-menu-label'
    label.textContent = opts.label
    left.appendChild(label)
    item.appendChild(left)

    const right = document.createElement('span')
    right.className = 'ctx-menu-right'

    // 二者可并存（不再是 else if）：数字格式这类菜单需要"示例预览 + 当前项打勾"
    // 同时出现，否则当前生效的那一项反而看不到示例。
    if (opts.shortcut) {
      const shortcut = document.createElement('span')
      shortcut.className = 'ctx-menu-shortcut'
      shortcut.textContent = opts.shortcut
      right.appendChild(shortcut)
    }
    if (opts.shortcutIcon) {
      // 右侧标记（当前项打勾等）走图标：字号由 .ctx-menu-shortcut 收到菜单文本尺度
      const mark = document.createElement('span')
      mark.className = 'ctx-menu-shortcut'
      mark.appendChild(createIcon(opts.shortcutIcon))
      right.appendChild(mark)
    }
    item.appendChild(right)

    if (opts.checked !== undefined) {
      const check = document.createElement('span')
      check.className = 'ctx-menu-check'
      check.appendChild(createIcon(opts.checked ? 'check_box' : 'check_box_outline_blank'))
      item.querySelector('.ctx-menu-icon')?.prepend(check)
    }

    if (!isDisabled && opts.onClick) {
      item.addEventListener('click', (e) => {
        e.stopPropagation()
        opts.onClick!()
        this.close('click-item')
      })
      item.addEventListener('pointerdown', (e) => e.stopPropagation())
    }

    item.addEventListener('mouseenter', () => {
      this.focusItem(item)
      this.closeSubmenu()
    })

    if (opts.onHover) {
      this.hoverHandlers.set(item, opts.onHover)
      item.addEventListener('mouseenter', () => {
        if (!isDisabled) opts.onHover!()
      })
    }

    this.itemsEl.appendChild(item)
    this.itemElements.push(item)
    return this
  }

  /**
   * Win11 风格命令按钮行。
   * - 默认：无文字纯图标（剪切/复制/粘贴/重命名）。
   * - `{ labeled: true }`：图标 + 文字。
   * - `{ text: true }`：纯文字（同类操作横向排成一行）。
   */
  commandRow(actions: ContextMenuCommand[], opts?: { labeled?: boolean; text?: boolean }): this {
    const visible = actions.filter((a) => !a.hidden)
    if (visible.length === 0) return this
    const labeled = opts?.labeled === true
    const text = opts?.text === true
    const row = document.createElement('div')
    row.className = 'ctx-menu-command-row'
    if (text) row.classList.add('text')
    else if (labeled) row.classList.add('labeled')
    for (const a of visible) {
      const disabled = a.disabled || (a.enabled ? !a.enabled() : false)
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'ctx-menu-cmd'
      if (text) btn.classList.add('text')
      else if (labeled) btn.classList.add('labeled')
      if (a.danger) btn.classList.add('danger')
      if (disabled) {
        btn.classList.add('disabled')
        btn.setAttribute('aria-disabled', 'true')
      }
      btn.title = a.shortcut ? `${a.label} (${a.shortcut})` : a.label
      btn.setAttribute('aria-label', a.label)
      if (!text) btn.appendChild(createIcon(a.icon))
      if (text) {
        btn.textContent = a.label
      } else if (labeled) {
        const span = document.createElement('span')
        span.className = 'ctx-menu-cmd-label'
        span.textContent = a.label
        btn.appendChild(span)
      }
      if (!disabled && a.onClick) {
        btn.addEventListener('click', (e) => {
          e.stopPropagation()
          a.onClick!()
          this.close('click-item')
        })
      }
      row.appendChild(btn)
    }
    this.itemsEl.appendChild(row)
    return this
  }

  separator(): this {
    const sep = document.createElement('div')
    sep.className = 'ctx-menu-separator'
    this.itemsEl.appendChild(sep)
    return this
  }

  submenu(opts: SubmenuOptions): this {
    if (opts.hidden) return this

    const item = document.createElement('div')
    item.className = 'ctx-menu-item ctx-menu-submenu-parent'
    item.setAttribute('role', 'menuitem')
    item.setAttribute('aria-haspopup', 'true')
    item.dataset.label = opts.label.toLowerCase()

    if (opts.disabled) {
      item.classList.add('disabled')
      item.setAttribute('aria-disabled', 'true')
    }

    const left = document.createElement('span')
    left.className = 'ctx-menu-left'

    if (opts.icon) {
      const iconArea = document.createElement('span')
      iconArea.className = 'ctx-menu-icon'
      iconArea.appendChild(createIcon(opts.icon))
      left.appendChild(iconArea)
    }

    const label = document.createElement('span')
    label.className = 'ctx-menu-label'
    label.textContent = opts.label
    left.appendChild(label)
    item.appendChild(left)

    const right = document.createElement('span')
    right.className = 'ctx-menu-right'
    const arrow = document.createElement('span')
    arrow.className = 'ctx-menu-arrow'
    arrow.appendChild(createIcon('chevron_right'))
    right.appendChild(arrow)
    item.appendChild(right)

    let childMenu: ContextMenu | null = null

    const showSubmenu = () => {
      if (opts.disabled) return
      if (childMenu && childMenu.isOpen) return
      // 互斥：打开本子菜单前先关闭兄弟子菜单
      this.closeSubmenu()

      childMenu = opts.items(new ContextMenu())
      childMenu.parentMenu = this
      this.activeSubmenu = childMenu

      childMenu.onClose(() => { childMenu = null })

      const itemRect = item.getBoundingClientRect()
      const menuRect = this.el.getBoundingClientRect()
      childMenu.showAt(menuRect.right - 4, itemRect.top - 4, { parentEl: this.el })
    }

    let enterTimer: ReturnType<typeof setTimeout> | null = null
    item.addEventListener('mouseenter', () => {
      this.focusItem(item)
      enterTimer = setTimeout(() => showSubmenu(), 200)
    })
    item.addEventListener('mouseleave', () => {
      if (enterTimer) { clearTimeout(enterTimer); enterTimer = null }
    })

    if (!opts.disabled) {
      item.addEventListener('click', (e) => {
        e.stopPropagation()
        if (childMenu && childMenu.isOpen) this.closeSubmenu()
        else showSubmenu()
      })
    }

    this.itemsEl.appendChild(item)
    this.itemElements.push(item)
    return this
  }

  groupLabel(opts: GroupLabelOptions): this {
    if (opts.hidden) return this
    const label = document.createElement('div')
    label.className = 'ctx-menu-group-label'
    label.textContent = opts.title
    this.itemsEl.appendChild(label)
    return this
  }

  custom(el: HTMLElement): this {
    this.itemsEl.appendChild(el)
    return this
  }

  /**
   * 声明本浮层装的不是菜单，而是自定义内容（如日期选择器）。
   *
   * 用 custom() 注入非菜单内容时必须调用：容器默认是 role="menu"，而 ARIA 要求
   * menu 的子元素都是 menuitem —— 日历里的日期按钮不是，读屏会把结构念错。
   * 同时加上 --custom 修饰符，让 CSS 去掉菜单专属的宽度下限与内边距。
   *
   * 保留 ContextMenu 而非另写浮层：定位/视口夹取、点击外部关闭、ESC、
   * 出入场动画、全局互斥都是现成的，重写一份只会多一处会漂移的实现。
   */
  containerRole(role: string): this {
    this.el.setAttribute('role', role)
    this.el.classList.add('ctx-menu--custom')
    return this
  }

  // ---- 显示/关闭 ----

  get isOpen(): boolean { return this.open }

  /** 浮层根元素（自定义内容需要挂额外监听，如 mouseleave 还原预览） */
  get element(): HTMLElement { return this.el }

  /**
   * 在鼠标位置弹出。
   *
   * `opts.anchor` 用于指定跟随重定位的锚点：默认取事件目标，但目标元素可能
   * 因为右键后立即重渲染（如编辑器切换选中态）而脱离文档 —— 那会让浮层在
   * 下一次滚动/移动窗口时被误判为"锚点已消失"而关闭。这种场景请显式传入
   * 稳定的容器（画布 / 舞台 / 编辑器根节点）。
   */
  show(e: MouseEvent, opts?: { anchor?: HTMLElement }): this {
    closeAllContextMenus()
    document.body.appendChild(this.el)
    this.adjustPosition(e.clientX, e.clientY)
    // 右键菜单跟着被点的元素走（窗口移动时它也在移动）
    this.anchorEl = opts?.anchor ?? (e.target instanceof HTMLElement ? e.target : null)
    this.anchorRect = this.anchorEl?.getBoundingClientRect() ?? null
    this.enterAnimation()
    this.open = true
    this.setupGlobalListeners()
    return this
  }

  showAt(x: number, y: number, opts?: { parentEl?: HTMLElement }): this {
    if (!opts?.parentEl) closeAllContextMenus()
    document.body.appendChild(this.el)
    this.adjustPosition(x, y)
    this.anchorEl = opts?.parentEl ?? null
    this.anchorRect = null
    this.enterAnimation()
    this.open = true
    this.setupGlobalListeners()
    return this
  }

  showBelow(anchor: HTMLElement, opts?: { align?: 'left' | 'right' }): this {
    closeAllContextMenus()
    const rect = anchor.getBoundingClientRect()
    const x = opts?.align === 'right' ? rect.right - 200 : rect.left
    const y = rect.bottom + 4
    document.body.appendChild(this.el)
    this.adjustPosition(x, y)
    this.anchorEl = anchor
    this.anchorRect = rect
    this.enterAnimation()
    this.open = true
    this.setupGlobalListeners()
    return this
  }

  /**
   * 跟随锚点重新定位（增量法）：拿锚点当前的矩形与打开时的矩形求位移，
   * 把同样的位移加到浮层上，再做视口夹取 —— 不必重算"下方/右对齐"等摆放规则。
   */
  reposition(): void {
    if (!this.open || !this.anchorEl || !this.anchorRect) return
    // 锚点随窗口一起被移除（窗口关闭 / 内容重渲染）→ 浮层没有继续存在的意义
    if (!this.anchorEl.isConnected) {
      this.close('programmatic')
      return
    }
    const r = this.anchorEl.getBoundingClientRect()
    const dx = r.left - this.anchorRect.left
    const dy = r.top - this.anchorRect.top
    if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) return
    this.anchorRect = r
    const left = Number.parseFloat(this.el.style.left) || 0
    const top = Number.parseFloat(this.el.style.top) || 0
    this.adjustPosition(left + dx, top + dy)
  }

  close(reason: CloseReason = 'programmatic'): void {
    if (!this.open) return
    this.open = false
    this.closeSubmenu()
    this.exitAnimation()
    this.removeGlobalListeners()
    this.closeCallback?.(reason)
    if (this.parentMenu) {
      this.parentMenu.activeSubmenu = null
      // 点击子菜单里的项后，整条父菜单链都应跟着收起；而鼠标移开（programmatic）
      // 或 ESC 只关闭当前子菜单，父菜单保持打开。
      if (reason === 'click-item') this.parentMenu.close('click-item')
    }
  }

  // ---- 内部方法 ----

  private enterAnimation(): void {
    this.el.classList.add('ctx-menu-entering')
    requestAnimationFrame(() => {
      this.el.classList.remove('ctx-menu-entering')
      this.el.classList.add('ctx-menu-visible')
    })
  }

  private exitAnimation(): void {
    this.el.classList.remove('ctx-menu-visible')
    this.el.classList.add('ctx-menu-exiting')
  }

  private adjustPosition(x: number, y: number): void {
    this.el.style.left = '0'
    this.el.style.top = '0'
    const menuWidth = this.el.offsetWidth || 200
    const menuHeight = this.el.offsetHeight || 100
    let finalX = x
    let finalY = y
    if (finalX + menuWidth > window.innerWidth) finalX = window.innerWidth - menuWidth - 4
    if (finalY + menuHeight > window.innerHeight) finalY = window.innerHeight - menuHeight - 4
    if (finalX < 0) finalX = 4
    if (finalY < 0) finalY = 4
    this.el.style.left = `${finalX}px`
    this.el.style.top = `${finalY}px`
  }

  private focusItem(item: HTMLElement): void {
    this.itemElements.forEach((el) => el.classList.remove('focused'))
    item.classList.add('focused')
    this.focusedIndex = this.itemElements.indexOf(item)
  }

  private focusByIndex(idx: number): void {
    const focusableItems = this.itemElements.filter((el) =>
      el.classList.contains('ctx-menu-item') && !el.classList.contains('disabled')
    )
    if (focusableItems.length === 0) return
    if (idx < 0) idx = focusableItems.length - 1
    if (idx >= focusableItems.length) idx = 0
    const target = focusableItems[idx]
    this.focusItem(target)
    this.focusedIndex = this.itemElements.indexOf(target)
    // 键盘移动也要预览，否则只有鼠标悬停能看到效果
    this.hoverHandlers.get(target)?.()
  }

  private closeSubmenu(): void {
    if (this.activeSubmenu) {
      this.activeSubmenu.close('programmatic')
      this.activeSubmenu = null
    }
  }

  private setupGlobalListeners(): void {
    this._handleKeydown = (e: KeyboardEvent) => {
      // 焦点在菜单内的输入控件（如"插入 N 行"的数字输入框）时，除 Esc（关闭菜单）外，
      // 键盘交给控件自己处理 —— 否则方向键会被菜单导航抢走、Enter 会误触发某个菜单项。
      const target = e.target as HTMLElement | null
      if (
        target &&
        e.key !== 'Escape' &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
      ) {
        return
      }
      switch (e.key) {
        case 'Escape':
          e.stopPropagation()
          this.close('esc')
          break
        case 'ArrowDown':
          e.preventDefault()
          this.focusByIndex(this.focusedIndex + 1)
          break
        case 'ArrowUp':
          e.preventDefault()
          this.focusByIndex(this.focusedIndex - 1)
          break
        case 'ArrowRight': {
          e.preventDefault()
          const focused = this.itemElements[this.focusedIndex]
          if (focused?.classList.contains('ctx-menu-submenu-parent')) {
            focused.dispatchEvent(new MouseEvent('mouseenter'))
          }
          break
        }
        case 'ArrowLeft':
          e.preventDefault()
          if (this.parentMenu) {
            this.close('programmatic')
            this.parentMenu.el.focus()
          }
          break
        case 'Enter': {
          e.preventDefault()
          const focused = this.itemElements[this.focusedIndex]
          if (focused && !focused.classList.contains('disabled')) focused.click()
          break
        }
      }
    }

    this._handleClickOutside = (e: MouseEvent) => {
      const target = e.target as HTMLElement
      if (!this.el.contains(target)) {
        if (this.parentMenu && this.parentMenu.el.contains(target)) return
        if (this.activeSubmenu && this.activeSubmenu.el.contains(target)) return
        this.close('click-outside')
      }
    }

    // 锚点漂移监听：窗口拖动 / 缩放（自定义事件，见 window-snap）、
    // 浏览器窗口尺寸变化、任意滚动容器滚动（scroll 不冒泡 → 用捕获阶段）
    this._handleReposition = () => this.reposition()

    document.addEventListener('keydown', this._handleKeydown as EventListener, true)
    document.addEventListener('mousedown', this._handleClickOutside as EventListener, true)
    document.addEventListener(WINDOW_GEOMETRY_EVENT, this._handleReposition as EventListener, true)
    document.addEventListener('scroll', this._handleReposition as EventListener, true)
    window.addEventListener('resize', this._handleReposition)
  }

  private removeGlobalListeners(): void {
    if (this._handleKeydown) document.removeEventListener('keydown', this._handleKeydown as EventListener, true)
    if (this._handleClickOutside) document.removeEventListener('mousedown', this._handleClickOutside as EventListener, true)
    if (this._handleReposition) {
      document.removeEventListener(WINDOW_GEOMETRY_EVENT, this._handleReposition as EventListener, true)
      document.removeEventListener('scroll', this._handleReposition as EventListener, true)
      window.removeEventListener('resize', this._handleReposition)
      this._handleReposition = null
    }
  }

  onClose(cb: CloseCallback): this {
    this.closeCallback = cb
    return this
  }

  destroy(): void {
    this.close('programmatic')
    this.el.remove()
  }
}

// ============================================================
// 全局单例管理
// ============================================================

const activeMenus = new Set<ContextMenu>()

export function closeAllContextMenus(): void {
  Array.from(activeMenus).forEach((m) => {
    try { m.close('programmatic') } catch { /* ignore */ }
  })
  activeMenus.clear()
}

// 跟踪活跃菜单。
// 注意 add 必须放在 original* 调用之后：show / showAt(无 parentEl) / showBelow
// 内部第一件事就是 closeAllContextMenus()，它会 activeMenus.clear()。若先 add
// 自己，这次 clear 会把自己一并清掉（此刻 open 尚为 false，close 对自己是
// 空操作、不会重新登记），此后该菜单就脱离跟踪 —— closeAllContextMenus()
// 永远关不掉它。表现为：子菜单项点击后子菜单关闭，顶层菜单残留悬浮
// （桌面右键「添加小组件」即此场景：子菜单关了、主菜单还开着）。
const originalShow = ContextMenu.prototype.show
const originalShowAt = ContextMenu.prototype.showAt
const originalShowBelow = ContextMenu.prototype.showBelow
const originalClose = ContextMenu.prototype.close

ContextMenu.prototype.show = function (this: ContextMenu, e: MouseEvent) {
  const result = originalShow.call(this, e)
  activeMenus.add(this)
  return result
}
ContextMenu.prototype.showAt = function (this: ContextMenu, x: number, y: number, opts?: { parentEl?: HTMLElement }) {
  const result = originalShowAt.call(this, x, y, opts)
  activeMenus.add(this)
  return result
}
ContextMenu.prototype.showBelow = function (this: ContextMenu, anchor: HTMLElement, opts?: { align?: 'left' | 'right' }) {
  const result = originalShowBelow.call(this, anchor, opts)
  activeMenus.add(this)
  return result
}
ContextMenu.prototype.close = function (this: ContextMenu, reason?: CloseReason) {
  activeMenus.delete(this)
  return originalClose.call(this, reason)
}

// ============================================================
// 便捷工厂函数
// ============================================================

export function showContextMenu(
  e: MouseEvent,
  builder: (menu: ContextMenu) => ContextMenu,
): ContextMenu {
  e.preventDefault()
  e.stopPropagation()
  const menu = builder(new ContextMenu())
  menu.show(e)
  return menu
}
