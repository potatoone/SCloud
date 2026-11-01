/**
 * Desktop Widget Layer — 桌面小组件层。
 *
 * 职责：
 * - 渲染持久化配置中的小组件（MD3 卡片外壳 + 组件内容）
 * - 标题栏拖拽移动、右下角拖拽缩放，位置/尺寸写入 widget-store
 * - 右键菜单：恢复默认尺寸 / 移除 / 清空
 * - 增量同步：仅当实例增删时重建，移动与缩放不打断组件内部状态（如便签输入）
 * - 窗口尺寸变化后把越界的小组件拉回可视区
 *
 * 图层本身 pointer-events:none，仅卡片可交互，空白处仍可框选/右键桌面。
 */
import { toast } from '@/components/ui'
import { showContextMenu } from '@/components/file/context-menu'
import { widgetStore, widgetActions } from '@/stores/widget-store'
import { getWidgetDef } from './widget-registry'
import type { WidgetConfig, WidgetDefinition, WidgetInstance } from '@/types/widget'
import { t } from '@/stores/i18n-store'

/** 拖拽吸附网格（px） */
const SNAP = 8

/** 卡片层级起始值（点击置顶时递增） */
const Z_BASE = 1

interface Mounted {
  id: string
  el: HTMLElement
  instance: WidgetInstance
  def: WidgetDefinition
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(v, max))
}

function snap(v: number): number {
  return Math.round(v / SNAP) * SNAP
}

/** 按尺寸给出档位，供 CSS 做内容取舍 */
function sizeLevel(w: number, h: number): 'sm' | 'md' | 'lg' {
  if (w < 200 || h < 170) return 'sm'
  if (w >= 280 && h >= 230) return 'lg'
  return 'md'
}

export interface WidgetLayer {
  /** 图层元素（由 desktop 页挂到窗口层之下） */
  el: HTMLElement
  /** 解绑监听并销毁全部小组件实例 */
  destroy(): void
}

/** 创建小组件层（挂载后的 el 需由调用方插入桌面 DOM） */
export function createWidgetLayer(): WidgetLayer {
  const layer = document.createElement('div')
  layer.className = 'desktop-widget-layer'

  const mounted = new Map<string, Mounted>()
  let zTop = Z_BASE

  /** 取当前持久化配置 */
  const configOf = (id: string): WidgetConfig | undefined =>
    widgetStore.get().widgets.find((w) => w.id === id)

  /** 组件 → 编辑框（外部框线 + 缩放手柄；独立于外壳，避免时钟花形/天气胶囊的 mask 裁掉框线） */
  const editboxOf = new WeakMap<HTMLElement, HTMLElement>()

  /** 编辑框相对组件的外扩距离（px）：比组件本体大一圈，框线不贴边 */
  const EDITBOX_PAD = 8

  /** 同步编辑框几何与层级（跟随组件位置/尺寸/旋转，四周外扩 EDITBOX_PAD） */
  const syncEditbox = (el: HTMLElement): void => {
    const box = editboxOf.get(el)
    if (!box) return
    box.style.left = `${(parseFloat(el.style.left) || 0) - EDITBOX_PAD}px`
    box.style.top = `${(parseFloat(el.style.top) || 0) - EDITBOX_PAD}px`
    box.style.width = `${el.offsetWidth + EDITBOX_PAD * 2}px`
    box.style.height = `${el.offsetHeight + EDITBOX_PAD * 2}px`
    box.style.zIndex = el.style.zIndex
  }

  /** 写入尺寸相关的 CSS 变量与档位 */
  const applySize = (el: HTMLElement, w: number, h: number): void => {
    el.style.width = `${w}px`
    el.style.height = `${h}px`
    el.style.setProperty('--ww', `${w}px`)
    el.style.setProperty('--wh', `${h}px`)
    el.dataset.size = sizeLevel(w, h)
    syncEditbox(el)
  }

  /** 把卡片约束在图层可视范围内 */
  const clampIntoView = (el: HTMLElement, id: string, persist: boolean): void => {
    // 图层尚未完成布局（未挂载 / 尺寸为 0）时不做约束，
    // 否则会把所有卡片误收拢到左上角；挂载后由 ResizeObserver 补一次
    if (layer.clientWidth <= 0 || layer.clientHeight <= 0) return
    const cfg = configOf(id)
    if (!cfg) return
    const maxX = Math.max(0, layer.clientWidth - el.offsetWidth)
    const maxY = Math.max(0, layer.clientHeight - el.offsetHeight)
    const x = snap(clamp(cfg.x, 0, maxX))
    const y = snap(clamp(cfg.y, 0, maxY))
    el.style.left = `${x}px`
    el.style.top = `${y}px`
    if (persist && (x !== cfg.x || y !== cfg.y)) widgetActions.move(id, x, y)
  }

  /** 点击置顶（后添加/后点击的卡片盖在上面） */
  const bringToFront = (el: HTMLElement): void => {
    el.style.zIndex = String(++zTop)
    syncEditbox(el)
  }

  /**
   * 整体拖拽移动：在卡片根节点监听 mousedown，
   * 但交互元素（输入/按钮/链接/缩放手柄）不触发拖拽，以免妨碍其自身行为。
   */
  const enableDrag = (el: HTMLElement, id: string): void => {
    el.addEventListener('mousedown', (e: MouseEvent) => {
      if (e.button !== 0) return
      const target = e.target as HTMLElement
      if (target.closest('textarea, input, button, a, .desktop-widget-resize')) return

      const cfg = configOf(id)
      if (!cfg) return

      e.preventDefault()
      e.stopPropagation()
      bringToFront(el)

      const startX = e.clientX
      const startY = e.clientY
      const originX = parseFloat(el.style.left) || cfg.x
      const originY = parseFloat(el.style.top) || cfg.y
      let moved = false

      const onMove = (ev: MouseEvent): void => {
        const dx = ev.clientX - startX
        const dy = ev.clientY - startY
        if (!moved && Math.abs(dx) < 3 && Math.abs(dy) < 3) return
        if (!moved) {
          moved = true
          el.classList.add('dragging')
        }
        const maxX = Math.max(0, layer.clientWidth - el.offsetWidth)
        const maxY = Math.max(0, layer.clientHeight - el.offsetHeight)
        el.style.left = `${snap(clamp(originX + dx, 0, maxX))}px`
        el.style.top = `${snap(clamp(originY + dy, 0, maxY))}px`
        syncEditbox(el)
      }

      const onUp = (): void => {
        document.removeEventListener('mousemove', onMove)
        document.removeEventListener('mouseup', onUp)
        el.classList.remove('dragging')
        // 未发生拖动 => 视为点击，进入调整大小模式（外部框线 + 缩放手柄）
        if (!moved) {
          enterEditing(el)
          return
        }
        widgetActions.move(id, parseFloat(el.style.left) || 0, parseFloat(el.style.top) || 0)
      }

      document.addEventListener('mousemove', onMove)
      document.addEventListener('mouseup', onUp)
    })
  }

  /** 右下角拖拽缩放 */
  const enableResize = (el: HTMLElement, handle: HTMLElement, id: string, def: WidgetDefinition): void => {
    handle.addEventListener('mousedown', (e: MouseEvent) => {
      if (e.button !== 0) return
      e.preventDefault()
      e.stopPropagation()
      bringToFront(el)

      const startX = e.clientX
      const startY = e.clientY
      const startW = el.offsetWidth
      const startH = el.offsetHeight
      let moved = false

      const onMove = (ev: MouseEvent): void => {
        const dx = ev.clientX - startX
        const dy = ev.clientY - startY
        if (!moved && Math.abs(dx) < 3 && Math.abs(dy) < 3) return
        moved = true
        // 时钟/存储（正方形）与天气（胶囊比例）锁定默认比例，避免形状拉伸
        const lockRatio = def.kind === 'clock' || def.kind === 'storage' || def.kind === 'weather'
        const ratio = def.defaultSize.w / def.defaultSize.h
        let w: number
        let h: number
        if (lockRatio) {
          // 等比缩放：应用连续值（网格取整会破坏比例），位置仍走吸附
          w = clamp(startW + dx, def.minSize.w, def.maxSize.w)
          h = clamp(w / ratio, def.minSize.h, def.maxSize.h)
        } else {
          w = snap(clamp(startW + dx, def.minSize.w, def.maxSize.w))
          h = snap(clamp(startH + dy, def.minSize.h, def.maxSize.h))
        }
        applySize(el, w, h)
        el.classList.add('resizing')
        // 缩放后可能越界，实时回收到可视区内
        clampIntoView(el, id, false)
      }

      const onUp = (): void => {
        document.removeEventListener('mousemove', onMove)
        document.removeEventListener('mouseup', onUp)
        el.classList.remove('resizing')
        if (!moved) return
        widgetActions.resize(id, el.offsetWidth, el.offsetHeight)
        // 位置可能在缩放回收中改变，一并按最终值落盘
        widgetActions.move(id, parseFloat(el.style.left) || 0, parseFloat(el.style.top) || 0)
      }

      document.addEventListener('mousemove', onMove)
      document.addEventListener('mouseup', onUp)
    })
  }

  /** 挂载一个小组件卡片 */
  const mount = (config: WidgetConfig): void => {
    const def = getWidgetDef(config.kind)
    if (!def) return

    const el = document.createElement('div')
    el.className = 'desktop-widget'
    el.dataset.widgetId = config.id
    el.dataset.kind = config.kind
    el.style.left = `${config.x}px`
    el.style.top = `${config.y}px`
    applySize(el, config.w, config.h)

    // ---- 内容区 ----
    const body = document.createElement('div')
    body.className = 'desktop-widget-body'

    // ---- 编辑框（外部框线 + 缩放手柄，独立于外壳避免 mask 裁切） ----
    const editbox = document.createElement('div')
    editbox.className = 'desktop-widget-editbox'
    const resizeHandle = document.createElement('div')
    resizeHandle.className = 'desktop-widget-resize'
    resizeHandle.title = t('widget.resize')
    editbox.appendChild(resizeHandle)
    editboxOf.set(el, editbox)

    el.append(body)
    layer.append(el, editbox)

    const instance = def.create({
      config,
      setData: (patch) => widgetActions.setData(config.id, patch),
    })
    body.appendChild(instance.root)

    enableDrag(el, config.id)
    enableResize(el, resizeHandle, config.id, def)
    el.addEventListener('mousedown', () => bringToFront(el))
    el.addEventListener('contextmenu', (e) => {
      // 输入类内容保留浏览器原生右键菜单（复制/粘贴）
      if ((e.target as HTMLElement).closest('textarea, input')) return
      showWidgetMenu(e, config.id, def)
    })

    mounted.set(config.id, { id: config.id, el, instance, def })

    // 首次挂载时修正越界（上次退出后窗口可能变小）
    clampIntoView(el, config.id, true)
    instance.onResize?.(config.w, config.h)
  }

  /** 卸载并销毁 */
  const unmount = (item: Mounted): void => {
    item.instance.destroy?.()
    item.el.remove()
    editboxOf.get(item.el)?.remove()
    editboxOf.delete(item.el)
    mounted.delete(item.id)
  }

  /** 移除单个小组件（含提示） */
  const removeWidget = (id: string): void => {
    widgetActions.remove(id)
    toast({ message: t('widget.removed') })
  }

  /** 恢复默认尺寸 */
  const resetSize = (id: string, def: WidgetDefinition): void => {
    const item = mounted.get(id)
    if (!item) return
    applySize(item.el, def.defaultSize.w, def.defaultSize.h)
    widgetActions.resize(id, def.defaultSize.w, def.defaultSize.h)
    clampIntoView(item.el, id, true)
    item.instance.onResize?.(def.defaultSize.w, def.defaultSize.h)
  }

  /** 清空全部 */
  const clearAll = (): void => {
    widgetActions.clear()
    toast({ message: t('widget.cleared') })
  }

  /** 退出编辑态 */
  const exitEditing = (el: HTMLElement): void => {
    el.classList.remove('editing')
    editboxOf.get(el)?.classList.remove('visible')
  }

  /**
   * 当前编辑态的"点击外部退出"监听与注册定时器。
   *
   * 全局唯一：此前每次 enterEditing 都往 document 追加一个新的捕获级
   * pointerdown 监听（含已卸载卡片的闭包），destroy() 又不清理 ——
   * 离开桌面页后每次点击都会跑一次无意义的 exitEditing()。
   */
  let exitHandler: ((ev: PointerEvent) => void) | null = null
  let exitRegTimer: ReturnType<typeof setTimeout> | null = null

  const clearExitHandler = (): void => {
    if (exitRegTimer) {
      clearTimeout(exitRegTimer)
      exitRegTimer = null
    }
    if (exitHandler) {
      document.removeEventListener('pointerdown', exitHandler, true)
      exitHandler = null
    }
  }

  /** 进入编辑态：显示外部框线与缩放手柄；点击组件/编辑框/菜单外部退出 */
  const enterEditing = (el: HTMLElement): void => {
    clearExitHandler()
    for (const item of mounted.values()) {
      if (item.el !== el) exitEditing(item.el)
    }
    el.classList.add('editing')
    const box = editboxOf.get(el)
    if (box) {
      // 框线倾斜角跟随外壳（如天气胶囊的 --wrot）
      box.style.setProperty('--wrot', getComputedStyle(el).getPropertyValue('--wrot').trim() || '0deg')
      syncEditbox(el)
      box.classList.add('visible')
    }
    const exit = (ev: PointerEvent): void => {
      const path = ev.composedPath()
      const inMenu = path.some(
        (n) => n instanceof HTMLElement && n.classList.contains('ctx-menu'),
      )
      const boxEl = editboxOf.get(el)
      if (path.includes(el) || (boxEl && path.includes(boxEl)) || inMenu) return
      exitEditing(el)
      clearExitHandler()
    }
    // 延后注册，避免本次点击事件立即触发退出
    exitRegTimer = setTimeout(() => {
      exitRegTimer = null
      if (exitHandler) document.addEventListener('pointerdown', exitHandler, true)
    }, 0)
    exitHandler = exit
  }

  /** 卡片右键菜单 */
  const showWidgetMenu = (e: MouseEvent, id: string, def: WidgetDefinition): void => {
    showContextMenu(e, (menu) => {
      menu.groupLabel({ title: t(def.nameKey) })
      menu.item({
        icon: 'crop_square',
        label: t('widget.resetSize'),
        onClick: () => resetSize(id, def),
      })
      menu.separator()
      menu.item({
        icon: 'delete',
        label: t('widget.remove'),
        danger: true,
        onClick: () => removeWidget(id),
      })
      menu.item({
        icon: 'clear',
        label: t('widget.removeAll'),
        danger: true,
        onClick: clearAll,
      })
      return menu
    })
  }

  /** 按持久化配置增量同步（增删生效，位置/尺寸不重建） */
  const sync = (list: WidgetConfig[] = widgetStore.get().widgets): void => {
    const ids = new Set(list.map((w) => w.id))
    for (const item of Array.from(mounted.values())) {
      if (!ids.has(item.id)) unmount(item)
    }
    for (const config of list) {
      if (!mounted.has(config.id)) mount(config)
    }
  }

  /** 窗口尺寸变化：回收越界卡片 */
  const handleWindowResize = (): void => {
    for (const item of mounted.values()) {
      clampIntoView(item.el, item.id, true)
      item.instance.onResize?.(item.el.offsetWidth, item.el.offsetHeight)
    }
  }

  sync()
  const unsubscribe = widgetStore.subscribe((state) => sync(state.widgets))
  window.addEventListener('resize', handleWindowResize)

  // 图层首次获得尺寸（桌面挂载完成）以及后续尺寸变化，
  // 都会把越界卡片收回可视区并通知组件刷新布局
  const observer = new ResizeObserver(() => handleWindowResize())
  observer.observe(layer)

  return {
    el: layer,
    destroy() {
      clearExitHandler()
      unsubscribe()
      window.removeEventListener('resize', handleWindowResize)
      observer.disconnect()
      for (const item of Array.from(mounted.values())) unmount(item)
    },
  }
}
