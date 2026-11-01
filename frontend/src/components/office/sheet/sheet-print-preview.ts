/**
 * 表格打印预览（WPS 式左右布局）。
 *
 * 左：预览区 —— 顶部「打印预览 / 退出预览」，中部纸张画布，底部 Sheet 标签 + 翻页 + 缩放滑块。
 * 右：「打印设置」面板 —— 打印机 / 份数 / 纸张与方向 / 打印方式 / 打印范围 / 页码范围 /
 *      颜色 / 每页版数 / 缩放 / 页边距 / 视图 / 页面 / 显示 / 同步设置 + 「打印(Enter)」。
 *
 * 整表由调用方传入 buildTable（复用 sheet-toolbar 的 buildPrintTable），按**每张纸的内容区**
 * （考虑每页版数时分格后更小）做竖向分页，逐张纸展示；「打印」走通用 printElement
 * （浏览器负责真实分页）；份数 / 顺序由浏览器打印对话框接管，这里仅作设置项展示。
 *
 * 结构用自绘 fixed 遮罩（md-dialog 的槽布局与自定义工具栏曾出现重叠不渲染的问题）。
 */
import { printElement } from '../print'
import { openOfficeMenu } from '../office-menu'
import { createIcon } from '@/components/md'
import { toast } from '@/components/ui'
import { t } from '@/stores/i18n-store'
import {
  MARGIN_PRESETS,
  PAGE_SIZES,
  type MarginPresetKey,
  type PageSizeKey,
} from '@/lib/office/page-model'

type Orient = 'portrait' | 'landscape'
type ScaleMode = 'none' | 'fitWidth' | 'fitCol' | 'fitSheet'
type ViewMode = 'normal' | 'pageBreak'
type PerSheet = 1 | 2 | 4 | 6

/** mm → CSS px（96dpi） */
const mm2px = (mm: number): number => (mm / 25.4) * 96

interface PpState {
  size: PageSizeKey
  orientation: Orient
  margin: MarginPresetKey
  perSheet: PerSheet
  scale: ScaleMode
  color: 'color' | 'mono'
  gridlines: boolean
  view: ViewMode
  headerFooter: boolean
  shrink: boolean
  copies: number
  collate: boolean
  from: number
  to: number
}

/** 分页结果：某逻辑页在整表行序列里的起始行与行数 */
interface Slice {
  start: number
  count: number
}

/**
 * 打开表格打印预览。
 * @param buildTable 返回一个已渲染好的打印容器（含 <h2> 标题与 <table>）。
 */
export function openSheetPrintPreview(buildTable: () => HTMLElement): void {
  const host = buildTable()
  const title = host.querySelector('h2')
  const table = host.querySelector('table') as HTMLTableElement | null
  const rows = table ? (Array.from(table.querySelectorAll('tbody tr')) as HTMLTableRowElement[]) : []
  if (table) table.classList.add('w-full')
  const titleH = title ? title.getBoundingClientRect().height + 8 : 0

  const st: PpState = {
    size: 'A4',
    orientation: 'portrait',
    margin: 'normal',
    perSheet: 1,
    scale: 'none',
    color: 'color',
    gridlines: true,
    view: 'normal',
    headerFooter: false,
    shrink: false,
    copies: 1,
    collate: true,
    from: 0,
    to: 0,
  }

  // ---- 纸张 / 分格几何 ----
  const paperPx = (): { w: number; h: number } => {
    const s = PAGE_SIZES[st.size]
    const w = mm2px(s.w)
    const h = mm2px(s.h)
    return st.orientation === 'portrait' ? { w, h } : { w: h, h: w }
  }
  const marginPx = (): number => {
    const m = MARGIN_PRESETS[st.margin]
    return mm2px((m.left + m.right + m.top + m.bottom) / 4)
  }
  const perSheetCols = (): number => (st.perSheet === 2 ? 2 : st.perSheet === 4 ? 2 : st.perSheet === 6 ? 3 : 1)
  const perSheetRows = (): number => Math.ceil(st.perSheet / perSheetCols())
  /** 单个版（格）的内容区尺寸（px） */
  const cellGeom = (): { w: number; h: number } => {
    const { w, h } = paperPx()
    const m = marginPx()
    return { w: (w - m * 2) / perSheetCols(), h: (h - m * 2) / perSheetRows() }
  }

  // ---- 行高测量（按当前版宽，随纸张 / 版数变化重测） ----
  let measuredW = -1
  let rowHs: number[] = []
  const measureRowsAt = (width: number): void => {
    if (Math.abs(width - measuredW) < 0.5) return
    measuredW = width
    const box = document.createElement('div')
    box.style.cssText = 'position:fixed;left:-10000px;top:0;visibility:hidden;width:' + width + 'px'
    box.appendChild(host)
    document.body.appendChild(box)
    rowHs = rows.map((r) => r.getBoundingClientRect().height)
    box.remove()
  }

  // ---- 遮罩骨架 ----
  const overlay = document.createElement('div')
  overlay.className = 'spp-overlay'
  const shell = document.createElement('div')
  shell.className = 'spp-shell'
  overlay.appendChild(shell)

  // ===== 左侧：预览 =====
  const main = document.createElement('div')
  main.className = 'spp-main'
  shell.appendChild(main)

  const topbar = document.createElement('div')
  topbar.className = 'spp-topbar'
  const topTitle = document.createElement('span')
  topTitle.className = 'spp-topbar-title'
  topTitle.textContent = t('office.printPreview')
  const exitBtn = document.createElement('button')
  exitBtn.type = 'button'
  exitBtn.className = 'spp-btn spp-btn-text'
  exitBtn.appendChild(createIcon('ri-logout-box-r-line'))
  exitBtn.append(t('office.ppExit'))
  const topSpacer = document.createElement('span')
  topSpacer.className = 'spp-spacer'
  topbar.append(topTitle, topSpacer, exitBtn)
  main.appendChild(topbar)

  const stage = document.createElement('div')
  stage.className = 'spp-stage'
  main.appendChild(stage)

  const statusbar = document.createElement('div')
  statusbar.className = 'spp-statusbar'
  main.appendChild(statusbar)

  const tab = document.createElement('span')
  tab.className = 'spp-tab'
  tab.textContent = 'Sheet1'
  const sp1 = document.createElement('span')
  sp1.className = 'spp-spacer'
  const prevBtn = mkIconBtn('ri-arrow-left-s-line', t('file.prevPage'))
  const nextBtn = mkIconBtn('ri-arrow-right-s-line', t('file.nextPage'))
  const info = document.createElement('span')
  info.className = 'spp-info'
  const sp2 = document.createElement('span')
  sp2.className = 'spp-spacer'
  const zoomOut = mkIconBtn('ri-subtract-line', t('office.zoomOut'))
  const zoomIn = mkIconBtn('ri-add-line', t('office.zoomIn'))
  // 缩放条 = 全站统一组件 md-slider（原生 input[type=range] 与主题规范脱节）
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
  const zoomLabel = document.createElement('span')
  zoomLabel.className = 'spp-info'
  statusbar.append(tab, sp1, prevBtn, info, nextBtn, sp2, zoomOut, zoomRange, zoomIn, zoomLabel)

  // ===== 右侧：打印设置 =====
  const side = document.createElement('div')
  side.className = 'spp-side'
  shell.appendChild(side)

  const sideTitle = document.createElement('div')
  sideTitle.className = 'spp-side-title'
  sideTitle.textContent = t('office.ppPrintSettings')
  side.appendChild(sideTitle)

  const printers = ['Microsoft Print to PDF', '默认打印机', 'OneNote (Desktop)']
  side.appendChild(
    mkField(
      t('office.ppPrinter'),
      mkMenuSelect({
        options: printers.map((p) => ({ value: p, label: p, icon: 'ri-printer-line' })),
        value: printers[0]!,
        onPick: () => {},
      }).el,
    ),
  )

  // 份数 + 顺序
  const copiesRow = document.createElement('div')
  copiesRow.className = 'spp-field'
  const copiesLabel = document.createElement('span')
  copiesLabel.className = 'spp-field-label'
  copiesLabel.textContent = t('office.ppCopies')
  const copiesInput = mkNumField('1', () => {
    st.copies = Math.max(1, Math.min(99, Math.floor(Number(copiesInput.value) || 1)))
    copiesInput.value = String(st.copies)
  })
  const collateSel = mkMenuSelect({
    options: [t('office.ppCollateSeq'), t('office.ppCollatePages')].map((v) => ({
      value: v,
      label: v,
      icon: 'ri-file-copy-line',
    })),
    value: t('office.ppCollateSeq'),
    onPick: () => {},
  })
  copiesRow.append(copiesLabel, copiesInput, collateSel.el)
  side.appendChild(copiesRow)

  // 纸张信息：尺寸 + 纵向/横向
  const paperRow = document.createElement('div')
  paperRow.className = 'spp-field spp-paper-row'
  const paperLabel = document.createElement('span')
  paperLabel.className = 'spp-field-label'
  paperLabel.textContent = t('office.ppPaper')
  const sizeSel = mkMenuSelect({
    options: (Object.keys(PAGE_SIZES) as PageSizeKey[]).map((k) => ({
      value: k,
      label: k,
      icon: 'ri-file-2-line',
    })),
    value: st.size,
    onPick: (v) => {
      st.size = v as PageSizeKey
      render()
    },
  })
  const orientSeg = mkSegmented(
    [
      { key: 'portrait', label: t('office.pagePortrait') },
      { key: 'landscape', label: t('office.pageLandscape') },
    ],
    st.orientation,
    (k) => {
      st.orientation = k as Orient
      orientSeg.set(k)
      render()
    },
  )
  paperRow.append(paperLabel, sizeSel.el, orientSeg.el)
  side.appendChild(paperRow)

  side.appendChild(
    mkField(
      t('office.ppPrintMethod'),
      mkMenuSelect({
        options: [{ value: 'simplex', label: t('office.ppDuplexAll'), icon: 'ri-file-list-3-line' }],
        value: 'simplex',
        onPick: () => {},
      }).el,
    ),
  )
  side.appendChild(
    mkField(
      t('office.ppPrintRange'),
      mkMenuSelect({
        options: [{ value: 'selected', label: t('office.ppSelectedSheet'), icon: 'ri-file-list-line' }],
        value: 'selected',
        onPick: () => {},
      }).el,
    ),
  )

  // 页码范围
  const rangeRow = document.createElement('div')
  rangeRow.className = 'spp-field'
  const rangeLabel = document.createElement('span')
  rangeLabel.className = 'spp-field-label'
  rangeLabel.textContent = t('office.ppPageRange')
  const fromInput = mkNumField('', () => {
    st.from = Math.max(0, Math.floor(Number(fromInput.value) || 0))
    render()
  })
  const toInput = mkNumField('', () => {
    st.to = Math.max(0, Math.floor(Number(toInput.value) || 0))
    render()
  })
  const toLabel = document.createElement('span')
  toLabel.className = 'spp-field-hint'
  toLabel.textContent = t('office.ppTo')
  rangeRow.append(rangeLabel, fromInput, toLabel, toInput)
  side.appendChild(rangeRow)

  // 打印颜色
  const colorRow = document.createElement('div')
  colorRow.className = 'spp-field'
  const colorLabel = document.createElement('span')
  colorLabel.className = 'spp-field-label'
  colorLabel.textContent = t('office.ppPrintColor')
  const colorSeg = mkSegmented(
    // 纯文字档位：Material 分段按钮选中时会把图标位替换成对勾，
    // 两档一个带图标一个变对勾会不对称；图标统一留给下拉菜单
    [
      { key: 'mono', label: t('office.ppMono') },
      { key: 'color', label: t('office.ppColor') },
    ],
    st.color,
    (k) => {
      st.color = k as 'color' | 'mono'
      colorSeg.set(k)
      render()
    },
  )
  colorRow.append(colorLabel, colorSeg.el)
  side.appendChild(colorRow)

  // 每页版数
  const perRow = document.createElement('div')
  perRow.className = 'spp-field spp-field-col'
  const perLabel = document.createElement('span')
  perLabel.className = 'spp-field-label'
  perLabel.textContent = t('office.ppPerSheet')
  const perSeg = mkSegmented(
    [1, 2, 4, 6].map((n) => ({ key: String(n), label: t('office.ppSheetsN', { n }) })),
    String(st.perSheet),
    (k) => {
      st.perSheet = Number(k) as PerSheet
      perSeg.set(k)
      render()
    },
  )
  perRow.append(perLabel, perSeg.el)
  side.appendChild(perRow)

  // 缩放
  const scaleRow = document.createElement('div')
  scaleRow.className = 'spp-field'
  const scaleLabel = document.createElement('span')
  scaleLabel.className = 'spp-field-label'
  scaleLabel.textContent = t('office.ppScaling')
  const scaleSel = mkMenuSelect({
    options: [
      { value: 'none', label: t('office.ppNoScaling'), icon: 'ri-zoom-in-line' },
      { value: 'fitWidth', label: t('office.ppFitWidth'), icon: 'ri-expand-horizontal-line' },
      { value: 'fitCol', label: t('office.ppFitCol'), icon: 'ri-expand-vertical-line' },
      { value: 'fitSheet', label: t('office.ppFitSheet'), icon: 'ri-fullscreen-line' },
    ],
    value: st.scale,
    onPick: (v) => {
      st.scale = v as ScaleMode
      render()
    },
  })
  const scalePct = document.createElement('span')
  scalePct.className = 'spp-field-hint'
  scaleRow.append(scaleLabel, scaleSel.el, scalePct)
  side.appendChild(scaleRow)

  // 页边距
  side.appendChild(
    mkField(
      t('office.pageMargins'),
      mkMenuSelect({
        options: (['normal', 'narrow', 'moderate', 'wide'] as MarginPresetKey[]).map((k) => ({
          value: k,
          label: t(`office.margin${k[0]!.toUpperCase()}${k.slice(1)}`),
          icon: 'ri-layout-line',
        })),
        value: st.margin,
        onPick: (v) => {
          st.margin = v as MarginPresetKey
          render()
        },
      }).el,
    ),
  )

  // 视图
  const viewRow = document.createElement('div')
  viewRow.className = 'spp-field'
  const viewLabel = document.createElement('span')
  viewLabel.className = 'spp-field-label'
  viewLabel.textContent = t('office.ppView')
  const viewSeg = mkSegmented(
    [
      { key: 'normal', label: t('office.ppNormalView') },
      { key: 'pageBreak', label: t('office.ppPageBreakView') },
    ],
    st.view,
    (k) => {
      st.view = k as ViewMode
      viewSeg.set(k)
      render()
    },
  )
  // 网格线是独立开关，不混进「视图」分段：混在一起会破坏两档选中的高亮
  //（切换视图时 set() 会把网格线的激活态一起清掉）
  const gridBtn = mkPill(t('office.ppGridlines'), st.gridlines, (on) => {
    st.gridlines = on
    render()
  })
  const viewCtl = mkGroup(viewSeg.el, gridBtn)
  viewRow.append(viewLabel, viewCtl)
  side.appendChild(viewRow)

  // 页面：页眉页脚 / 标题 / 打印区域
  const pageRow = document.createElement('div')
  pageRow.className = 'spp-field'
  const pageLabel = document.createElement('span')
  pageLabel.className = 'spp-field-label'
  pageLabel.textContent = t('office.ppPage')
  const hfBtn = mkPill(t('office.ppHeaderFooter'), false, (on) => {
    st.headerFooter = on
    render()
  })
  const titleBtn = mkPill(t('office.ppTitle'), false, () => toast(t('office.ppComingSoon')))
  const areaBtn = mkPill(t('office.ppPrintArea'), false, () => toast(t('office.ppComingSoon')))
  pageRow.append(pageLabel, hfBtn, titleBtn, areaBtn)
  side.appendChild(pageRow)

  // 显示：缩小字号
  const displayRow = document.createElement('div')
  displayRow.className = 'spp-field'
  const displayLabel = document.createElement('span')
  displayLabel.className = 'spp-field-label'
  displayLabel.textContent = t('office.ppDisplay')
  const shrinkWrap = document.createElement('div')
  shrinkWrap.className = 'spp-check'
  const shrinkBox = mkCheckbox(st.shrink, (on) => {
    st.shrink = on
    render()
  })
  const shrinkText = document.createElement('span')
  shrinkText.textContent = t('office.ppShrinkToFit')
  shrinkWrap.append(shrinkBox.el, shrinkText)
  // 点整行（含文字）都能切换
  shrinkWrap.addEventListener('click', () => {
    const next = !st.shrink
    shrinkBox.set(next)
    st.shrink = next
    render()
  })
  displayRow.append(displayLabel, shrinkWrap)
  side.appendChild(displayRow)

  // 同步设置
  const syncRow = document.createElement('div')
  syncRow.className = 'spp-field'
  const syncLabel = document.createElement('span')
  syncLabel.className = 'spp-field-label'
  syncLabel.textContent = t('office.ppSync')
  const applyBtn = mkPill(t('office.ppApplyOthers'), false, () => toast(t('office.ppApplied')))
  syncRow.append(syncLabel, applyBtn)
  side.appendChild(syncRow)

  // 打印按钮（吸底：设置项多时需滚动，主操作始终可见）
  const printBtn = document.createElement('button')
  printBtn.type = 'button'
  printBtn.className = 'spp-print-btn'
  printBtn.textContent = t('office.ppPrintEnter')
  printBtn.addEventListener('click', doPrint)
  const sideFoot = document.createElement('div')
  sideFoot.className = 'spp-side-foot'
  sideFoot.appendChild(printBtn)
  side.appendChild(sideFoot)

  // ---- 交互：关闭 / 打印 ----
  const close = (): void => {
    overlay.remove()
    window.removeEventListener('keydown', onKey, true)
  }
  function doPrint(): void {
    close()
    printElement(buildTable())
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
  exitBtn.addEventListener('click', close)
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) close()
  })
  window.addEventListener('keydown', onKey, true)

  // ---- 分页（按“版（格）内容高”切行） ----
  const computeSlices = (): Slice[] => {
    const { h: cellH } = cellGeom()
    const slices: Slice[] = []
    // 适应 1 页 / 适应 1 页高 → 强行单页
    if (st.scale === 'fitSheet' || st.scale === 'fitCol') {
      slices.push({ start: 0, count: rows.length })
      return slices
    }
    let cur = titleH
    let start = 0
    for (let i = 0; i < rows.length; i++) {
      const rh = rowHs[i] * (st.shrink ? 0.85 : 1)
      if (cur > 0 && cur + rh > cellH && i > start) {
        slices.push({ start, count: i - start })
        start = i
        cur = 0
      }
      cur += rh
    }
    slices.push({ start, count: rows.length - start })
    return slices
  }

  /** 单张逻辑版内容（首页带标题 + 可选页眉页脚） */
  const buildPageInner = (
    slice: Slice,
    pageNo: number,
    totalPages: number,
    cellW: number,
    showTitle: boolean,
  ): HTMLElement => {
    const inner = document.createElement('div')
    inner.className = 'spp-page-inner'
    inner.style.width = cellW + 'px'
    if (st.shrink) inner.style.fontSize = 'var(--scloud-text-xs)'
    if (st.headerFooter) {
      const head = document.createElement('div')
      head.className = 'spp-hf'
      head.textContent = t('office.ppHeaderText')
      inner.appendChild(head)
    }
    if (showTitle && title) inner.appendChild(title.cloneNode(true))
    if (table) {
      const pt = table.cloneNode(false) as HTMLTableElement
      pt.classList.add('w-full')
      if (!st.gridlines) pt.classList.add('no-grid')
      const tb = document.createElement('tbody')
      for (let i = slice.start; i < slice.start + slice.count; i++) tb.appendChild(rows[i].cloneNode(true))
      pt.appendChild(tb)
      inner.appendChild(pt)
    }
    if (st.headerFooter) {
      const foot = document.createElement('div')
      foot.className = 'spp-hf spp-hf-foot'
      foot.textContent = t('office.ppFooterPage', { cur: pageNo, total: totalPages })
      inner.appendChild(foot)
    }
    return inner
  }

  // ---- 渲染 ----
  let displayScale = 0.6
  let sheetsCount = 0
  let curSheet = 0

  const applyZoom = (): void => {
    const { w, h } = paperPx()
    stage.querySelectorAll<HTMLElement>('.spp-sheet').forEach((el) => {
      el.style.transform = `scale(${displayScale})`
    })
    stage.querySelectorAll<HTMLElement>('.spp-sheet-wrap').forEach((wrap) => {
      wrap.style.width = w * displayScale + 'px'
      wrap.style.height = h * displayScale + 'px'
    })
    zoomLabel.textContent = Math.round(displayScale * 100) + '%'
    zoomRange.value = Math.round(displayScale * 100)
  }

  const render = (): void => {
    const { w, h } = paperPx()
    const m = marginPx()
    const { w: cellW, h: cellH } = cellGeom()
    measureRowsAt(cellW)

    stage.innerHTML = ''
    stage.classList.toggle('mono', st.color === 'mono')
    stage.classList.toggle('pagebreak', st.view === 'pageBreak')

    let pages = computeSlices()
    const total = pages.length
    if (st.from > 0 || st.to > 0) {
      const from = st.from > 0 ? st.from : 1
      const to = st.to > 0 ? Math.min(st.to, total) : total
      pages = pages.slice(Math.max(0, from - 1), Math.max(0, to))
    }

    const rowsAllH = rows.reduce((a, _, i) => a + rowHs[i]!, 0) + titleH
    scalePct.textContent =
      st.scale === 'fitSheet' || st.scale === 'fitCol'
        ? Math.max(5, Math.min(100, Math.round((cellH / Math.max(1, rowsAllH)) * 100))) + '%'
        : '100%'

    if (!table || rows.length === 0 || pages.length === 0) {
      const empty = document.createElement('div')
      empty.className = 'spp-empty'
      empty.textContent = t('office.printEmpty')
      stage.appendChild(empty)
      sheetsCount = 0
      curSheet = 0
      info.textContent = ''
      applyZoom()
      return
    }

    const cols = perSheetCols()
    sheetsCount = Math.ceil(pages.length / st.perSheet)

    for (let s = 0; s < sheetsCount; s++) {
      const wrap = document.createElement('div')
      wrap.className = 'spp-sheet-wrap'
      wrap.style.width = w * displayScale + 'px'
      wrap.style.height = h * displayScale + 'px'

      const sheet = document.createElement('div')
      sheet.className = 'spp-sheet'
      sheet.style.width = w + 'px'
      sheet.style.height = h + 'px'
      sheet.style.padding = m + 'px'
      sheet.style.transform = `scale(${displayScale})`

      if (st.perSheet === 1) {
        const lp = pages[s]!
        sheet.appendChild(buildPageInner(lp, s + 1, total, cellW, lp.start === 0))
      } else {
        const grid = document.createElement('div')
        grid.className = 'spp-grid'
        grid.style.gridTemplateColumns = `repeat(${cols}, 1fr)`
        grid.style.gridTemplateRows = `repeat(${perSheetRows()}, 1fr)`
        for (let k = 0; k < st.perSheet; k++) {
          const cell = document.createElement('div')
          cell.className = 'spp-cell'
          const pi = s * st.perSheet + k
          if (pi < pages.length) {
            const lp = pages[pi]!
            cell.appendChild(buildPageInner(lp, pi + 1, total, cellW, lp.start === 0))
          }
          grid.appendChild(cell)
        }
        sheet.appendChild(grid)
      }
      wrap.appendChild(sheet)
      stage.appendChild(wrap)
    }

    if (curSheet >= sheetsCount) curSheet = sheetsCount - 1
    if (curSheet < 0) curSheet = 0
    updateNav()
    applyZoom()
  }

  const updateNav = (): void => {
    info.textContent = sheetsCount ? `${curSheet + 1} / ${sheetsCount}` : ''
    prevBtn.toggleAttribute('disabled', curSheet <= 0)
    nextBtn.toggleAttribute('disabled', curSheet >= sheetsCount - 1)
  }
  const gotoSheet = (idx: number): void => {
    curSheet = Math.max(0, Math.min(sheetsCount - 1, idx))
    const el = stage.querySelectorAll<HTMLElement>('.spp-sheet-wrap')[curSheet]
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' })
    updateNav()
  }

  prevBtn.addEventListener('click', () => gotoSheet(curSheet - 1))
  nextBtn.addEventListener('click', () => gotoSheet(curSheet + 1))
  zoomIn.addEventListener('click', () => {
    displayScale = clampScale(displayScale + 0.1)
    applyZoom()
  })
  zoomOut.addEventListener('click', () => {
    displayScale = clampScale(displayScale - 0.1)
    applyZoom()
  })
  zoomRange.addEventListener('input', () => {
    displayScale = clampScale(zoomRange.value / 100)
    applyZoom()
  })

  // 首屏：适应宽度
  document.body.appendChild(overlay)
  requestAnimationFrame(() => {
    const avail = stage.clientWidth - 32
    displayScale = clampScale(avail / paperPx().w)
    render()
    gotoSheet(0)
  })
}

// ============ 小构件 ============
function mkIconBtn(icon: string, title: string): HTMLButtonElement {
  const b = document.createElement('button')
  b.type = 'button'
  b.className = 'spp-btn'
  b.title = title
  b.appendChild(createIcon(icon))
  return b
}

/**
 * 常规下拉菜单（与工具栏边框/对齐菜单同款行式浮层，openOfficeMenu）：
 * 按钮显示当前值 + 展开箭头，点开是「图标 + 文案 + 当前项打勾」的浮层菜单。
 * 表单式的 md-outlined-select 在设置面板里既占宽又和左栏工具栏风格不一致。
 */
interface MenuSelect {
  el: HTMLElement
  set: (value: string) => void
}
function mkMenuSelect(opts: {
  options: { value: string; label: string; icon?: string }[]
  value: string
  onPick: (v: string) => void
  title?: string
}): MenuSelect {
  let current = opts.value
  const btn = document.createElement('button')
  btn.type = 'button'
  btn.className = 'spp-select spp-menu-select'
  if (opts.title) btn.title = opts.title
  const text = document.createElement('span')
  text.className = 'spp-select-text'
  btn.append(text, createIcon('ri-arrow-down-s-line'))

  const labelOf = (v: string): string => opts.options.find((o) => o.value === v)?.label ?? v
  const sync = (): void => {
    text.textContent = labelOf(current)
  }
  sync()

  btn.addEventListener('click', (e) => {
    e.stopPropagation()
    openOfficeMenu(
      btn,
      opts.options.map((o) => ({
        label: o.label,
        icon: o.icon,
        checked: o.value === current,
        run: () => {
          current = o.value
          sync()
          opts.onPick(o.value)
        },
      })),
    )
  })
  return {
    el: btn,
    set: (v) => {
      current = v
      sync()
    },
  }
}

function mkField(label: string, control: HTMLElement): HTMLElement {
  const row = document.createElement('div')
  row.className = 'spp-field'
  const l = document.createElement('span')
  l.className = 'spp-field-label'
  l.textContent = label
  row.append(l, control)
  return row
}

/** 数字输入：自制紧凑输入框（样式与同栏下拉按钮一致，见 .spp-input） */
function mkNumField(value: string, onChange: () => void): HTMLInputElement {
  const i = document.createElement('input')
  i.type = 'number'
  i.min = '0'
  i.className = 'spp-input'
  i.value = value
  i.addEventListener('change', onChange)
  return i
}

/** 自制复选框（不依赖 md-checkbox；样式见 .spp-checkbox） */
function mkCheckbox(checked: boolean, onToggle: (on: boolean) => void): { el: HTMLButtonElement; set: (on: boolean) => void } {
  const box = document.createElement('button')
  box.type = 'button'
  box.className = 'spp-checkbox'
  box.setAttribute('role', 'checkbox')
  box.setAttribute('aria-checked', String(checked))
  box.appendChild(createIcon('ri-check-line'))
  let on = checked
  const set = (v: boolean): void => {
    on = v
    box.classList.toggle('checked', v)
    box.setAttribute('aria-checked', String(v))
  }
  set(checked)
  box.addEventListener('click', (e) => {
    e.stopPropagation()
    set(!on)
    onToggle(on)
  })
  return { el: box, set }
}

/** 控件横排容器（分段 + 开关等） */
function mkGroup(...els: HTMLElement[]): HTMLElement {
  const g = document.createElement('div')
  g.className = 'spp-ctl-group'
  g.append(...els)
  return g
}

/**
 * 分段按钮组（2~4 档单选）：自绘（不用 md-outlined-segmented-button-set）。
 * 连体描边 + 档间分隔线，选中档主色实心 + 白字，尺寸/圆角与同栏下拉、输入框一致。
 */
interface Segmented {
  el: HTMLElement
  set: (key: string) => void
}
function mkSegmented(
  opts: { key: string; label: string; icon?: string }[],
  value: string,
  onPick: (key: string) => void,
): Segmented {
  const el = document.createElement('div')
  el.className = 'spp-seg'
  const btns = new Map<string, HTMLButtonElement>()
  for (const o of opts) {
    const b = document.createElement('button')
    b.type = 'button'
    b.className = 'spp-seg-btn'
    if (o.icon) b.appendChild(createIcon(o.icon))
    b.append(o.label)
    b.addEventListener('click', () => onPick(o.key))
    el.appendChild(b)
    btns.set(o.key, b)
  }
  const setSel = (key: string): void => {
    for (const [k, b] of btns) b.classList.toggle('active', k === key)
  }
  setSel(value)
  return { el, set: setSel }
}

function mkPill(label: string, active: boolean, onClick: (on: boolean) => void): HTMLButtonElement {
  const b = document.createElement('button')
  b.type = 'button'
  b.className = 'spp-pill'
  b.textContent = label
  b.classList.toggle('active', active)
  b.addEventListener('click', () => {
    const next = !b.classList.contains('active')
    b.classList.toggle('active', next)
    onClick(next)
  })
  return b
}

function clampScale(s: number): number {
  return Math.max(0.3, Math.min(1.5, Math.round(s * 100) / 100))
}
