/**
 * App Shell — 应用主框架 (v3.0 三段式四球)。
 *
 * 布局：顶部状态栏（三段式四球架构）+ 桌面内容区。
 * - 左段: 品牌(SCloud) + 应用菜单 + 天气球(左滑展开)
 * - 中段: 快速启动(文件/搜索/桌面) + 音乐球(Dynamic Island 放大)
 * - 右段: 系统托盘(主题面板/全屏/用户，用户菜单内含语言切换)
 * 互斥展开: 同时只有一个球处于展开状态。
 * 基于 Material Design 3 Expressive 主题设计。无毛玻璃。
 */
import '@/components/md'
import { createIcon } from '@/components/md'

import { router } from '@/core/router'
import { authStore } from '@/stores/auth-store'
import { ui, uiStore } from '@/stores/ui-store'
import { ROUTES, APP_NAME } from '@/lib/constants'
import { createThemePanel } from '@/components/theme-panel'
import { createMusicPlayer } from '@/components/music/music-player'
import { createWeatherWidget } from '@/components/widgets/weather-widget'
import { createUploadBall } from '@/components/upload/upload-ball'
import { createDownloadTray } from '@/components/download/download-tray'
import { t } from '@/stores/i18n-store'
import { windowManager } from '@/components/window-manager'

import { collapseAllBalls } from './topbar/ball-manager'
import { createAppMenuButton, quickLaunch, findAppByPath, openAppWindow } from './topbar/app-menu'
import { createUserButton } from './topbar/user-menu'
import { openSearchPopup } from './topbar/search-popup'

// Re-export for backward compatibility
export { registerActiveBall, unregisterActiveBall, collapseAllBalls } from './topbar/ball-manager'
export { updateNavActive } from './topbar/user-menu'

export async function createAppShell(contentContainer: HTMLElement): Promise<HTMLElement> {
  // ---- 顶部状态栏 ----
  const topbar = document.createElement('header')
  topbar.className = 'scloud-topbar'

  // ═══ 左段: 品牌 + 应用菜单按钮 ═══
  const leftSection = document.createElement('div')
  leftSection.className = 'scloud-topbar-left'

  const { button: appsBtn, rerender: rerenderAppMenu } = createAppMenuButton()
  appsBtn.addEventListener('click', () => appsBtn.blur())
  leftSection.appendChild(appsBtn)

  // 品牌文字 — 点击切换显示桌面/恢复窗口
  const brand = document.createElement('span')
  brand.className = 'scloud-topbar-brand'
  brand.textContent = APP_NAME
  brand.setAttribute('role', 'button')
  brand.setAttribute('aria-label', t('common.showDesktop'))
  brand.title = t('common.showDesktop')
  brand.addEventListener('click', () => {
    brand.blur()
    const showing = windowManager.toggleShowDesktop()
    brand.classList.toggle('desktop-active', showing)
    brand.title = showing ? t('common.restoreWindows') : t('common.showDesktop')
  })
  leftSection.appendChild(brand)

  // 天气球（紧挨左段右侧，点击卡片从左侧滑出展开）
  const weatherSection = document.createElement('div')
  weatherSection.className = 'scloud-topbar-weather'
  weatherSection.appendChild(createWeatherWidget())

  // 左段组：左段 + 天气球，两两挨着
  const leftGroup = document.createElement('div')
  leftGroup.className = 'scloud-topbar-group scloud-topbar-group-left'
  leftGroup.appendChild(leftSection)
  leftGroup.appendChild(weatherSection)
  topbar.appendChild(leftGroup)

  // ═══ 中段: 快速启动 + 日历球 ═══
  const centerSection = document.createElement('div')
  centerSection.className = 'scloud-topbar-center'

  let searchBtn: HTMLElement | null = null
  for (const item of quickLaunch) {
    const btn = document.createElement('md-icon-button')
    btn.setAttribute('aria-label', item.label)
    btn.title = item.label
    btn.appendChild(createIcon(item.icon))
    btn.addEventListener('click', () => {
      btn.blur()
      // 搜索按钮使用缩放弹出搜索框，不使用窗口样式
      if (item.href === ROUTES.search) {
        openSearchPopup(btn)
        return
      }
      // 其他按钮打开窗口；已存在且可见时再次点击最小化
      const app = findAppByPath(item.href)
      if (app) {
        if (windowManager.has(app.id) && !windowManager.isMinimized(app.id)) {
          windowManager.minimize(app.id)
        } else {
          openAppWindow(app, item.href)
        }
      } else {
        router.navigate(item.href)
      }
    })
    if (window.location.pathname.startsWith(item.href)) {
      btn.classList.add('active')
    }
    if (item.href === ROUTES.search) searchBtn = btn
    centerSection.appendChild(btn)
  }

  // 音乐球（放入中段胶囊内末尾，点击 Dynamic Island 放大展开为播放器面板）
  const musicPlayer = createMusicPlayer()
  centerSection.appendChild(musicPlayer)

  // 中段组：仅中段胶囊（音乐球已并入胶囊内）
  const centerGroup = document.createElement('div')
  centerGroup.className = 'scloud-topbar-group scloud-topbar-group-center'
  centerGroup.appendChild(centerSection)
  topbar.appendChild(centerGroup)

  // ═══ 右段: 系统托盘胶囊（上传球 + 主题 + 全屏 + 用户） ═══
  const rightSection = document.createElement('div')
  rightSection.className = 'scloud-topbar-right'

  // 上传球（胶囊内首位，有任务时显示，无队列时不占位）
  const uploadBall = createUploadBall()
  rightSection.appendChild(uploadBall)

  // 主题切换（弹出面板：日夜模式 + 主题色 + 壁纸）
  // panel 已在 createThemePanel 内部 append 到 body
  // class 供配色选择器稳定定位（胶囊内首位是上传球，:nth-child 会错位）
  const { btn: themeBtn } = createThemePanel()
  themeBtn.classList.add('scloud-tray-btn--theme')
  rightSection.appendChild(themeBtn)

  // 全屏
  const fullscreenBtn = document.createElement('md-icon-button')
  fullscreenBtn.classList.add('scloud-tray-btn--fullscreen')
  fullscreenBtn.setAttribute('aria-label', t('common.fullscreen'))
  fullscreenBtn.title = t('common.fullscreen')
  fullscreenBtn.appendChild(createIcon('fullscreen'))
  fullscreenBtn.addEventListener('click', () => {
    fullscreenBtn.blur()
    if (!document.fullscreenElement) {
      document.documentElement.requestFullscreen().catch(() => {})
    } else {
      document.exitFullscreen().catch(() => {})
    }
  })
  rightSection.appendChild(fullscreenBtn)

  // 用户区
  let userBtn: HTMLElement = createUserButton()
  rightSection.appendChild(userBtn)

  // 右段组：仅右段胶囊（上传球已并入胶囊内）。日历面板已并入天气卡片（日历 tab）
  const rightGroup = document.createElement('div')
  rightGroup.className = 'scloud-topbar-group scloud-topbar-group-right'
  rightGroup.appendChild(rightSection)
  topbar.appendChild(rightGroup)

  // ---- 内容区 (全高度，顶部栏浮动在上) ----
  contentContainer.className = 'app-content'

  // ---- 外层容器 (topbar 绝对定位浮于内容之上) ----
  const shell = document.createElement('div')
  shell.className = 'scloud-shell'
  shell.style.cssText = 'position:relative;z-index:1;height:100%;width:100%;overflow:hidden'
  shell.appendChild(contentContainer)
  shell.appendChild(topbar)  // topbar 浮在内容之上

  // 下载托盘（固定右下角，跨标签页同步的下载任务列表）
  document.body.appendChild(createDownloadTray())

  // ---- 状态栏停靠方向 ----
  // data-topbar-pos 同步到 shell（控制 app-content 边距）和 html（控制窗口动画方向、浮层面板方向）

  // ---- 胶囊/球体像素吸附 ----
  // 所有边缘对齐到设备像素网格（edge' = round(edge × dpr) / dpr）：
  // 100% 缩放下等价于整数像素；非整数 DPR（125%/150%）下消除半物理像素细缝。
  // 1) 左/上缘：translate 平移吸附（仅动绘制，不影响布局）；
  // 2) 右/下缘：内联宽高向上吸附到网格（保证不裁内容）；
  // 3) 内容被旧的内联尺寸钳住时（如组件升级后内容变宽、右侧内边距被挤掉），
  //    先清除内联宽高重新量自然尺寸。
  const pillDx = new WeakMap<HTMLElement, { dx: number; dy: number }>()
  const PILL_SELS = '.scloud-topbar-left, .scloud-topbar-center, .scloud-topbar-right, .scloud-topbar-user, .scloud-weather-widget, .scloud-music-player, .scloud-upload-ball, .scloud-calendar-widget'
  const observedPills = new Set<HTMLElement>()
  // 几何修正挂起（停靠切换动画期间不写内联样式，避免与缩放动画打架）
  let pillFixSuspendedUntil = 0
  // 阶段 1：宽/高吸附到设备像素网格（影响布局，需迭代收敛）。
  // clearFirst 时先清除旧的内联宽高度量自然尺寸（组件升级/字体加载后内容变宽
  // 会被旧尺寸钳住，表现为右侧内边距被挤掉）
  const pillSizeSnap = (el: HTMLElement, clearFirst: boolean): number => {
    if (performance.now() < pillFixSuspendedUntil) return 0
    const dpr = window.devicePixelRatio || 1
    const offGrid = (v: number): boolean => Math.abs(v * dpr - Math.round(v * dpr)) > 0.01
    const tol = 0.01 / dpr

    if (clearFirst) {
      el.style.width = ''
      el.style.height = ''
    }
    const r = el.getBoundingClientRect()
    // 布局未就绪（组件未升级/字体未加载）时跳过，避免写入错误的内联尺寸
    if (r.width === 0 || r.height === 0) return 0

    let writes = 0
    const targetW = Math.ceil(r.width * dpr - 0.01) / dpr
    const targetH = Math.ceil(r.height * dpr - 0.01) / dpr
    if (offGrid(r.width) || Math.abs(r.width - targetW) > tol) {
      el.style.width = `${targetW}px`
      writes++
    }
    if (offGrid(r.height) || Math.abs(r.height - targetH) > tol) {
      el.style.height = `${targetH}px`
      writes++
    }
    return writes
  }
  // 阶段 2：左/上缘 translate 吸附。translate 仅动绘制、不影响布局，
  // 必须在宽高全部吸附完、布局稳定后统一执行一轮，所有元素即可同时落格
  const pillEdgeSnap = (el: HTMLElement): void => {
    if (performance.now() < pillFixSuspendedUntil) return
    const dpr = window.devicePixelRatio || 1
    const snap = (v: number): number => Math.round(v * dpr) / dpr
    const tol = 0.01 / dpr

    const r = el.getBoundingClientRect()
    if (r.width === 0 || r.height === 0) return
    const prev = pillDx.get(el) ?? { dx: 0, dy: 0 }
    const sdx = snap(r.left) - r.left
    const sdy = snap(r.top) - r.top
    if (Math.abs(sdx) > tol || Math.abs(sdy) > tol) {
      const dx = prev.dx + sdx
      const dy = prev.dy + sdy
      pillDx.set(el, { dx, dy })
      el.style.transform = `translate(${dx}px, ${dy}px)`
    }
  }
  const pillFixRounds = (rounds = 30) => {
    // 阶段 1：宽高吸附迭代至稳定（第 1 轮清除内联宽高度量自然尺寸）
    for (let i = 0; i < rounds - 1; i++) {
      let writes = 0
      const clearFirst = i === 0
      observedPills.forEach((el) => { writes += pillSizeSnap(el, clearFirst) })
      if (writes === 0) break
    }
    // 阶段 2：统一左/上缘 translate 吸附（一轮全落格，无连锁）
    observedPills.forEach((el) => pillEdgeSnap(el))
  }
  const pillRO = new ResizeObserver(() => {
    pillFixRounds(30)
  })
  // 布局漂移兜底：默认停用常驻轮询，仅在 resize / 字体加载完成后自启少量收敛轮次
  // （ResizeObserver 已覆盖绝大多数布局变化，400ms 轮询是不必要的常驻开销）
  window.addEventListener('resize', () => pillFixRounds(3))
  document.fonts?.ready.then(() => pillFixRounds(3)).catch(() => {})
  const observePills = (root: ParentNode) => {
    root.querySelectorAll<HTMLElement>(PILL_SELS).forEach((el) => pillRO.observe(el))
  }

  let dockAnimToken = 0
  const applyPosNow = (pos: string) => {
    shell.dataset.topbarPos = pos
    topbar.dataset.pos = pos
    document.documentElement.dataset.topbarPos = pos
    // 清掉取整用的内联样式（旧方向的内联宽高会顶住新布局），随后按新方向重新吸附
    topbar.querySelectorAll<HTMLElement>(PILL_SELS)
      .forEach((el) => { el.style.width = ''; el.style.height = ''; el.style.transform = ''; pillDx.delete(el) })
    pillFixRounds(30)
    if (pos === 'left' || pos === 'right') {
      // 竖排切换瞬间布局未稳，稍后再收敛一轮
      setTimeout(() => pillFixRounds(30), 60)
    }
  }

  function applyTopbarPos() {
    const pos = ui.topbarPos
    const prevPos = topbar.dataset.pos
    // 首次应用或方向未变：直接应用
    if (!prevPos || prevPos === pos) {
      applyPosNow(pos)
      return
    }
    // 停靠切换动画：按钮朝目标停靠边缩小消失(0.16s) → 切换布局(边框开始滑动) → 从目标边放大出现(0.24s)
    const token = ++dockAnimToken
    pillFixSuspendedUntil = performance.now() + 800
    const groups = topbar.querySelectorAll<HTMLElement>(':scope > .scloud-topbar-group')
    // 清除残留的动画 class（快速连续拖动时旧 setTimeout 可能被 token 跳过，残留 class 会导致按钮保持不可见）
    groups.forEach((g) => {
      for (const p of ['top', 'bottom', 'left', 'right']) {
        g.classList.remove(`scloud-btn-out-${p}`, `scloud-btn-in-${p}`)
      }
    })
    groups.forEach((g) => g.classList.add(`scloud-btn-out-${pos}`))
    setTimeout(() => {
      if (token !== dockAnimToken) return
      groups.forEach((g) => { g.classList.remove(`scloud-btn-out-${pos}`); g.classList.add(`scloud-btn-in-${pos}`) })
      applyPosNow(pos)
      setTimeout(() => {
        if (token !== dockAnimToken) return
        groups.forEach((g) => g.classList.remove(`scloud-btn-in-${pos}`))
        pillFixSuspendedUntil = 0
        pillFixRounds(10)
      }, 280)
    }, 170)
  }
  applyTopbarPos()
  uiStore.subscribe(applyTopbarPos)
  observePills(topbar)

  // ---- 拖动状态栏空白处改停靠方向 ----
  // 状态栏本身 pointer-events:auto（空白区域可拖），内部交互元素的事件自然冒泡由各自处理
  let dragStart: { x: number; y: number } | null = null
  let shellRect: DOMRect | null = null

  topbar.addEventListener('pointerdown', (e) => {
    // 只有空白处（状态栏自身/组间空隙）触发，按钮、输入等交互元素不触发
    const target = e.target as HTMLElement
    if (target !== topbar) return
    dragStart = { x: e.clientX, y: e.clientY }
    shellRect = shell.getBoundingClientRect()
    topbar.classList.add('dock-dragging')
    // 捕获指针：移出状态栏后仍持续收到 move/up
    topbar.setPointerCapture(e.pointerId)
  })

  topbar.addEventListener('pointermove', (e) => {
    if (!dragStart) return

    // 停靠方向跟随指针最近的边缘，移动超过 16px 才生效，避免误触
    if (!shellRect) return
    const moved = Math.hypot(e.clientX - dragStart.x, e.clientY - dragStart.y)
    if (moved < 16) return
    const x = e.clientX - shellRect.left
    const y = e.clientY - shellRect.top
    const dist: Record<'top' | 'bottom' | 'left' | 'right', number> = {
      top: y,
      bottom: shellRect.height - y,
      left: x,
      right: shellRect.width - x,
    }
    const edge = (Object.keys(dist) as Array<keyof typeof dist>)
      .reduce((a, b) => (dist[a] <= dist[b] ? a : b))
    if (edge !== ui.topbarPos) ui.setTopbarPos(edge)
  })

  const endTopbarDrag = () => {
    dragStart = null
    shellRect = null
    topbar.classList.remove('dock-dragging')
  }
  topbar.addEventListener('pointerup', endTopbarDrag)
  topbar.addEventListener('pointercancel', endTopbarDrag)

  // 初始化沉浸模式/框架模式
  // topbarBg=true → 框架模式（添加 scloud-framed）；topbarBg=false → 沉浸模式
  topbar.classList.toggle('scloud-topbar--bg', ui.topbarBg)
  topbar.classList.toggle('scloud-topbar--blur', ui.topbarBlur)
  shell.classList.toggle('scloud-framed', ui.topbarBg)
  shell.classList.toggle('scloud-blur', ui.topbarBlur)
  // 同步到 html 元素，供全局模糊选择器 :root.scloud-blur 使用
  document.documentElement.classList.toggle('scloud-blur', ui.topbarBlur)

  // 监听 store 变化
  authStore.subscribe(() => {
    // 更新用户按钮：先销毁旧按钮（移除其 body 中的 panel 与 document/window 监听），防止越积越多
    if (typeof (userBtn as HTMLElement & { _destroy?: () => void })._destroy === 'function') {
      ;(userBtn as HTMLElement & { _destroy?: () => void })._destroy!()
    }
    const newUserBtn = createUserButton()
    userBtn.replaceWith(newUserBtn)
    userBtn = newUserBtn as HTMLElement
    observePills(newUserBtn)
    // 重新渲染应用菜单
    rerenderAppMenu()
  })

  // ESC 键收起所有展开的球；Ctrl+F 打开状态栏搜索
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      collapseAllBalls()
    } else if ((e.ctrlKey || e.metaKey) && (e.key === 'f' || e.key === 'F')) {
      // 全局拦截浏览器原生查找框
      e.preventDefault()
      if (searchBtn) openSearchPopup(searchBtn)
    }
  })

  return shell
}
