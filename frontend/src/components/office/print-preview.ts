/**
 * 通用打印预览弹窗（doc / spt 用；表格另有按行分页的专用版 sheet-print-preview）。
 *
 * 与专用版的差别：这里不自己做分页 —— 调用方已经给出了"页"（doc 是整篇连续内容，
 * spt 是一页一张幻灯片），弹窗只负责按页展示、缩放、翻页，并把打印交回调用方。
 *
 * 观感与表格预览共用一套 .spp-* 样式与结构（自绘 fixed 遮罩 + 顶栏 + 舞台 + 状态栏）：
 * 此前用 md-dialog 实现，其 headline/content 槽与自定义工具栏出现过重叠/不渲染，
 * 且与表格预览两套观感；统一到 .spp-* 后三处打印预览完全一致。
 */
import { createIcon } from '@/components/md'
import { t } from '@/stores/i18n-store'

export interface PrintPreviewOptions {
  /** 单页尺寸（CSS px） */
  pageW: number
  pageH: number
  /** 页内边距，默认 24px */
  padding?: number
  /** 连续模式：页高随内容增长（长文不硬切页），此时只有一页 */
  continuous?: boolean
  /** 构建每一页的内容（每次渲染都会重新调用，保证拿到最新内容） */
  buildPages: () => HTMLElement[]
  /** 真正的打印（由调用方决定打印什么 DOM） */
  onPrint: () => void
  /** 状态栏左侧标签（文件名 / 工作表名 / 演示名） */
  tabLabel?: string
}

export function openPrintPreview(opts: PrintPreviewOptions): void {
  const pad = opts.padding ?? 24

  const overlay = document.createElement('div')
  overlay.className = 'spp-overlay'
  const shell = document.createElement('div')
  shell.className = 'spp-shell'
  overlay.appendChild(shell)

  const main = document.createElement('div')
  main.className = 'spp-main'
  shell.appendChild(main)

  // 顶栏：标题 + 打印 / 退出预览
  const topbar = document.createElement('div')
  topbar.className = 'spp-topbar'
  const title = document.createElement('span')
  title.className = 'spp-topbar-title'
  title.textContent = t('office.printPreview')
  const topSpacer = document.createElement('span')
  topSpacer.className = 'spp-spacer'
  const printBtn = document.createElement('button')
  printBtn.type = 'button'
  printBtn.className = 'spp-btn spp-btn-text spp-primary'
  printBtn.appendChild(createIcon('ri-printer-line'))
  printBtn.append(t('office.print'))
  const exitBtn = document.createElement('button')
  exitBtn.type = 'button'
  exitBtn.className = 'spp-btn spp-btn-text'
  exitBtn.appendChild(createIcon('ri-logout-box-r-line'))
  exitBtn.append(t('office.ppExit'))
  topbar.append(title, topSpacer, printBtn, exitBtn)
  main.appendChild(topbar)

  const stage = document.createElement('div')
  stage.className = 'spp-stage'
  main.appendChild(stage)

  // 状态栏：标签 + 翻页 + 缩放
  const statusbar = document.createElement('div')
  statusbar.className = 'spp-statusbar'
  const sp1 = document.createElement('span')
  sp1.className = 'spp-spacer'
  const mkIconBtn = (iconName: string, label: string): HTMLButtonElement => {
    const b = document.createElement('button')
    b.type = 'button'
    b.className = 'spp-btn'
    b.title = label
    b.appendChild(createIcon(iconName))
    return b
  }
  const prevBtn = mkIconBtn('ri-arrow-left-s-line', t('file.prevPage'))
  const nextBtn = mkIconBtn('ri-arrow-right-s-line', t('file.nextPage'))
  const info = document.createElement('span')
  info.className = 'spp-info'
  const sp2 = document.createElement('span')
  sp2.className = 'spp-spacer'
  const zoomOut = mkIconBtn('ri-subtract-line', t('office.zoomOut'))
  const zoomIn = mkIconBtn('ri-add-line', t('office.zoomIn'))
  const zoomRange = document.createElement('md-slider') as HTMLElement & {
    value: number
    min: number
    max: number
    step: number
  }
  zoomRange.className = 'spp-zoom-range'
  zoomRange.min = 30
  zoomRange.max = 150
  zoomRange.step = 5
  zoomRange.value = 100
  zoomRange.setAttribute('aria-label', t('office.zoom'))
  const zoomLbl = document.createElement('span')
  zoomLbl.className = 'spp-info'
  if (opts.tabLabel) {
    const tab = document.createElement('span')
    tab.className = 'spp-tab'
    tab.textContent = opts.tabLabel
    statusbar.append(tab)
  }
  statusbar.append(sp1, prevBtn, info, nextBtn, sp2, zoomOut, zoomRange, zoomIn, zoomLbl)
  main.appendChild(statusbar)

  let scale = 0.6
  let curPage = 0
  let total = 0

  const clampScale = (s: number): number => Math.max(0.3, Math.min(1.5, Math.round(s * 100) / 100))

  const applyZoom = (): void => {
    zoomLbl.textContent = Math.round(scale * 100) + '%'
    zoomRange.value = Math.round(scale * 100)
    for (const wrap of Array.from(stage.querySelectorAll<HTMLElement>('.spp-page-wrap'))) {
      wrap.style.width = opts.pageW * scale + 'px'
      // 连续模式：页高随内容，按实测高度折算外框，避免缩放后留白/裁切
      if (opts.continuous) {
        const page = wrap.querySelector<HTMLElement>('.spp-page')
        if (page) wrap.style.height = page.scrollHeight * scale + 'px'
      } else {
        wrap.style.height = opts.pageH * scale + 'px'
      }
    }
    for (const page of Array.from(stage.querySelectorAll<HTMLElement>('.spp-page'))) {
      page.style.transform = `scale(${scale})`
    }
  }

  const gotoPage = (): void => {
    const pages = stage.querySelectorAll<HTMLElement>('.spp-page-wrap')
    pages[curPage]?.scrollIntoView({ behavior: 'smooth', block: 'start' })
    info.textContent = total ? t('office.printPageInfo', { cur: curPage + 1, total }) : ''
    prevBtn.toggleAttribute('disabled', curPage <= 0)
    nextBtn.toggleAttribute('disabled', curPage >= total - 1)
  }

  const render = (): void => {
    const pages = opts.buildPages()
    total = Math.max(1, pages.length)
    if (curPage >= total) curPage = total - 1
    if (curPage < 0) curPage = 0
    stage.innerHTML = ''

    for (const el of pages) {
      const wrap = document.createElement('div')
      wrap.className = 'spp-page-wrap'
      wrap.style.width = opts.pageW * scale + 'px'
      wrap.style.height = opts.pageH * scale + 'px'

      const page = document.createElement('div')
      page.className = 'spp-page'
      page.style.width = opts.pageW + 'px'
      page.style.height = opts.continuous ? 'auto' : opts.pageH + 'px'
      page.style.padding = pad + 'px'
      page.style.transform = `scale(${scale})`
      if (opts.continuous) page.style.overflow = 'visible'

      const inner = document.createElement('div')
      inner.className = 'spp-page-inner'
      inner.style.width = opts.pageW - pad * 2 + 'px'
      if (opts.continuous) inner.style.height = 'auto'
      inner.appendChild(el)

      page.appendChild(inner)
      wrap.appendChild(page)
      stage.appendChild(wrap)
    }

    if (pages.length === 0) {
      const empty = document.createElement('div')
      empty.className = 'spp-empty'
      empty.textContent = t('office.printEmpty')
      stage.appendChild(empty)
    }

    applyZoom()
    gotoPage()
  }

  const close = (): void => {
    overlay.remove()
    window.removeEventListener('keydown', onKey, true)
  }
  function onKey(e: KeyboardEvent): void {
    if (e.key === 'Escape') {
      e.stopPropagation()
      close()
    } else if (e.key === 'Enter' && !(e.target instanceof HTMLInputElement)) {
      e.preventDefault()
      doPrint()
    }
  }
  function doPrint(): void {
    close()
    opts.onPrint()
  }

  printBtn.addEventListener('click', doPrint)
  exitBtn.addEventListener('click', close)
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) close()
  })
  window.addEventListener('keydown', onKey, true)

  prevBtn.addEventListener('click', () => {
    if (curPage > 0) {
      curPage--
      gotoPage()
    }
  })
  nextBtn.addEventListener('click', () => {
    if (curPage < total - 1) {
      curPage++
      gotoPage()
    }
  })
  zoomIn.addEventListener('click', () => {
    scale = clampScale(scale + 0.1)
    applyZoom()
  })
  zoomOut.addEventListener('click', () => {
    scale = clampScale(scale - 0.1)
    applyZoom()
  })
  zoomRange.addEventListener('input', () => {
    scale = clampScale(zoomRange.value / 100)
    applyZoom()
  })

  document.body.appendChild(overlay)
  requestAnimationFrame(() => {
    const avail = stage.clientWidth - 32
    // 首屏适应宽度，但不超过 100%（打印预览把纸张放大没有意义）
    scale = clampScale(Math.min(1, avail / opts.pageW))
    render()
  })
}
