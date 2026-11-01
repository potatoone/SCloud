import { t } from '@/stores/i18n-store'
import { toast } from '@/components/ui'
import { cellKey, type SxlCell, type SxlCellStyle, type SxlCellBorder } from '@/lib/office/sheet-model'
import type { SheetEditorCtx } from './sheet-editor-ctx'

/**
 * 剪贴板：复制 / 剪切 / 粘贴（TSV；复制原始值防百分比退化，公式按 =f 复制）。
 *
 * 全部走 ctx 上的选区与文档状态：复制时逐格取原始文本（公式导出 =f，值取 evaluator 显示结果），
 * 多选（Ctrl 加选）复制时所有选区**纵向拼接**成一块；粘贴一律「左上角单次还原」整块，
 * 直接改写数据模型（空串=清除、= 开头=公式、纯数值文本=数字，否则原样字符串），
 * 末尾统一 markModified + evaluator.invalidate + repaint + refreshPanels。
 * 挂载时把能力挂回 ctx，供键盘区与右键菜单调用。
 *
 * 另外维护一份**内存快照**（值 / 公式 / 样式），供「选择性粘贴」（全部 / 只粘贴值 / 只粘贴格式）
 * 使用 —— 系统剪贴板只有文本，承载不了格式。
 */

/** 选择性粘贴模式 */
export type PasteMode = 'all' | 'values' | 'formats'

/** 内存快照里的单格 */
interface ClipCell {
  v?: SxlCell['v']
  f?: string
  /** 复制时的求值结果显示值（供"只粘贴值"固化公式结果） */
  evaluated?: SxlCell['v']
  s?: SxlCellStyle
}

/** 内存剪贴板：整块快照（行优先） */
interface ClipSnapshot {
  rows: number
  cols: number
  data: (ClipCell | undefined)[]
  /** 复制时写入系统剪贴板的 TSV：粘贴时比对，判断快照是否仍是剪贴板里的最新内容 */
  text: string
}

/** 样式深拷贝（border 是嵌套对象，浅拷贝会与源共享引用） */
const cloneStyle = (s: SxlCellStyle | undefined): SxlCellStyle | undefined =>
  s ? { ...s, ...(s.border ? { border: { ...s.border } } : {}) } : undefined

export function installSheetClipboard(ctx: SheetEditorCtx): void {
  /** 内存剪贴板（跨复制/粘贴保留，供选择性粘贴用） */
  let clip: ClipSnapshot | null = null

  const rawCellText = (r: number, c: number): string => {
    const cell = ctx.sheet().cells[cellKey(r, c)]
    if (!cell) return ''
    if (cell.f) return `=${cell.f}`
    const v = ctx.evaluator.value(r, c)
    return v === null || v === undefined ? '' : String(v)
  }
  const copySel = (): void => {
    const s = ctx.sheet()
    // 多选（Ctrl 加选）时把所有选区**纵向拼接**成一块（WPS/Google 同款）：
    // 粘贴仍是「左上角单次还原」，还原的是拼接后的整块 —— 各选区的内容与样式
    // 因此都能被还原（此前只复制主选区，加选区域的样式/内容全部丢失）。
    // 宽度取各选区最大列数，窄选区右侧以空格补齐（粘贴 = 清除对应格）。
    const ranges = [ctx.norm(ctx.sel), ...ctx.extra.map((e) => ctx.norm(e))]
    const rows = ranges.reduce((acc, n) => acc + (n.r2 - n.r1 + 1), 0)
    const cols = ranges.reduce((acc, n) => Math.max(acc, n.c2 - n.c1 + 1), 1)
    // 内存快照：值 / 公式 / 求值结果 / 样式
    const data: (ClipCell | undefined)[] = new Array(rows * cols)
    const textRows: string[] = []
    let outR = 0
    for (const n of ranges) {
      const h = n.r2 - n.r1 + 1
      const w = n.c2 - n.c1 + 1
      for (let r = 0; r < h; r++) {
        const texts: string[] = []
        for (let c = 0; c < cols; c++) {
          const sr = n.r1 + r
          const sc = n.c1 + c
          const slot = outR * cols + c
          const cell = c < w ? s.cells[cellKey(sr, sc)] : undefined
          if (cell) {
            data[slot] = {
              v: cell.v,
              f: cell.f,
              evaluated: cell.f ? ctx.evaluator.value(sr, sc) : cell.v,
              s: cloneStyle(cell.s),
            }
          }
          texts.push(c < w ? rawCellText(sr, sc) : '')
        }
        textRows.push(texts.join('\t'))
        outR++
      }
    }
    clip = { rows, cols, data, text: textRows.join('\n') }
    // 系统剪贴板仍写 TSV（供外部程序 / 纯文本粘贴）
    void navigator.clipboard?.writeText(textRows.join('\n')).catch(() => {
      toast({ message: t('office.sheetPasteDenied'), type: 'error' })
    })
  }
  const cutSel = (): void => {
    // 剪切是写操作（会清空源区）：受保护时连复制都不做，避免留下"已剪切"的错觉
    if (!ctx.guardWritable()) return
    copySel()
    ctx.clearSelection()
  }

  /**
   * 粘贴内存快照（应用内复制的保真链路：值 / 公式 / 样式齐全）。
   * 标准的左上角单次还原：整块快照按原始尺寸落一次，锚点 = 当前选区左上角
   * （不按选区平铺、不写入 Ctrl 加选区 —— 与 Excel/WPS 的单区域粘贴一致）。
   * 复制空白格 → 粘贴 = 清除对应目标格。此前普通粘贴只认系统剪贴板文本，
   * 「复制空白格不生效」「粘贴丢格式」皆源于此。
   */
  const pasteSnapshot = (): void => {
    if (!ctx.guardWritable() || !clip) return
    const s = ctx.sheet()
    ctx.pushUndo()
    const writeCell = (r: number, c: number, src: ClipCell | undefined): void => {
      if (r >= s.rows || c >= s.cols) return
      if (ctx.coveredBy.has(cellKey(r, c))) return
      const key = cellKey(r, c)
      const next: SxlCell = { ...(s.cells[key] ?? {}) }
      if (src?.f !== undefined) {
        delete next.v
        next.f = src.f
      } else if (src?.v !== undefined) {
        delete next.f
        next.v = src.v
      } else {
        delete next.v
        delete next.f
      }
      if (src?.s) next.s = cloneStyle(src.s)
      else delete next.s
      if (next.v === undefined && next.f === undefined && next.s === undefined) delete s.cells[key]
      else s.cells[key] = next
    }
    const n = ctx.norm(ctx.sel)
    for (let dr = 0; dr < clip.rows; dr++) {
      for (let dc = 0; dc < clip.cols; dc++) {
        writeCell(n.r1 + dr, n.c1 + dc, clip.data[dr * clip.cols + dc])
      }
    }
    ctx.markModified()
    ctx.evaluator.invalidate()
    ctx.repaint()
    ctx.refreshPanels()
  }
  /** 指纹比对前的轻量规整：去 \r、去尾部空行（部分平台剪贴板会补换行） */
  const normClipText = (t: string): string => t.replace(/\r/g, '').replace(/\n+$/, '')

  /**
   * 原生 paste 事件的入口（键盘拦截未生效时的兜底，与菜单粘贴同一条链路）：
   * 事件携带的 text/plain 与内存快照指纹比对 → 命中则带样式整块还原；
   * 否则按外部来源处理 —— 事件自带的 text/html 优先（Excel / 网页复制的样式），
   * 纯文本 TSV 兜底。绝不能直接 pasteAt 纯文本，那会绕过快照丢掉全部样式。
   */
  const pasteFromEventData = (text: string, html: string | null): void => {
    if (!ctx.guardWritable()) return
    const t = text.replace(/\r/g, '')
    if (clip && (t === '' ? clip.text === '' : normClipText(t) === normClipText(clip.text))) {
      pasteSnapshot()
      return
    }
    if (html) {
      const grid = parseHtmlTable(html)
      if (grid && grid.length) {
        pasteHtmlGrid(grid)
        return
      }
    }
    if (t) pasteAt(t)
  }

  /** @param opts.literal 「只粘贴值」的外部回落：不把 `=` 开头解析成公式，按字面值写入 */
  const pasteAt = (text: string, opts?: { literal?: boolean }): void => {
    if (!ctx.guardWritable()) return
    const lines = text.replace(/\r/g, '').split('\n')
    if (lines.length && lines[lines.length - 1] === '') lines.pop()
    if (!lines.length) return
    const grid = lines.map((line) => line.split('\t'))
    const s = ctx.sheet()
    ctx.pushUndo()
    const writeVal = (r: number, c: number, val: string): void => {
      if (r >= s.rows || c >= s.cols) return
      // 被合并覆盖的格跳过（写入不可见，取消合并后才冒出来）
      if (ctx.coveredBy.has(cellKey(r, c))) return
      const key = cellKey(r, c)
      // 空串 = 清除（不是写入空值单元格）；以 = 开头按公式处理
      if (val === '') {
        delete s.cells[key]
        return
      }
      const prev = s.cells[key]
      if (val.startsWith('=') && !opts?.literal) {
        const cell: SxlCell = { ...(prev ?? {}) }
        delete cell.v
        cell.f = val.slice(1)
        s.cells[key] = cell
        return
      }
      const cell: SxlCell = { ...(prev ?? {}) }
      delete cell.f
      const trimmed = val.trim()
      // 只在"纯数值文本"时转数字：空/空白串不能变成 0
      cell.v = trimmed !== '' && Number.isFinite(Number(trimmed)) && /[0-9]/.test(trimmed)
        ? Number(trimmed)
        : val
      s.cells[key] = cell
    }
    // 标准方案：整块文本一次性还原到选区左上角（不平铺、不写入附加选区）
    const n = ctx.norm(ctx.sel)
    grid.forEach((line, dr) => {
      line.forEach((val, dc) => writeVal(n.r1 + dr, n.c1 + dc, val))
    })
    ctx.markModified()
    ctx.evaluator.invalidate()
    ctx.repaint()
    ctx.refreshPanels()
  }
  /**
   * 粘贴按钮 / Ctrl+V：读系统剪贴板。
   * 原生表格复制会带 text/html（含 <td style>），优先解析它 → 值 + 样式一起落；
   * 无 HTML 或读取被拒时退化为纯文本 TSV（本应用内部复制的格式）。
   */
  /**
   * 读系统剪贴板里的表格 HTML（Excel / 网页复制会带 text/html，含 <td style>）。
   * 没有 HTML 或读取被拒 → null（调用方退化到纯文本）。
   */
  const readHtmlGrid = async (): Promise<HtmlCell[][] | null> => {
    const cb = navigator.clipboard
    if (!cb?.read) return null
    try {
      const items = await cb.read()
      for (const item of items) {
        if (item.types.includes('text/html')) {
          try {
            const html = await (await item.getType('text/html')).text()
            const grid = parseHtmlTable(html)
            if (grid && grid.length) return grid
          } catch {
            /* 落到纯文本 */
          }
        }
      }
    } catch {
      /* 读取被拒 */
    }
    return null
  }

  /** 读系统剪贴板纯文本；被拒 / 不可用时返回 null */
  const readClipText = async (): Promise<string | null> => {
    try {
      return (await navigator.clipboard?.readText()) ?? null
    } catch {
      return null
    }
  }

  const pasteFromClipboard = (): void => {
    if (!ctx.guardWritable()) return
    void (async () => {
      // 先读纯文本，与复制时写入的 TSV 比对：一致 → 系统剪贴板里仍是「应用内最近一次
      // 复制」的内容，直接走内存快照（值 / 公式 / 样式齐全；空白格粘贴 = 清除目标）。
      // readText 被拒（text = null）时同样信任快照 —— 快照只来自应用内复制，是当下
      // 最可信的来源。都不是再走外部链路（表格 HTML 优先，纯文本兜底）。
      const text = await readClipText()
      if (clip && (text === null || normClipText(text) === normClipText(clip.text))) {
        pasteSnapshot()
        return
      }
      const grid = await readHtmlGrid()
      if (grid) {
        pasteHtmlGrid(grid)
        return
      }
      if (text) {
        pasteAt(text)
        return
      }
      toast({ message: t('office.sheetPasteNoSource'), type: 'warning' })
    })()
  }

  /**
   * 选择性粘贴（从内存快照，右上角对齐到当前选区左上）：
   * - all：值 / 公式 + 样式，全部粘贴
   * - values：只粘贴值（公式固化为复制时的结果），目标格式保持不变
   * - formats：只粘贴样式，目标的值 / 公式保持不变
   */
  const pasteSpecial = (mode: PasteMode): void => {
    if (!ctx.guardWritable()) return
    /**
     * 内部快照缺失（从外部程序复制、或焦点不在画布时 Ctrl+C 未生效）→ 回落到系统
     * 剪贴板：文本 / HTML 能给出"值"，"格式"只有表格 HTML 才有。
     * 此前这里是 `if (!clip) return` 静默返回 —— 正是"点了三个选项没反应"的直接来源，
     * 现在一律给出明确结果（要么贴上去，要么提示原因）。
     */
    if (!clip) {
      const cb = navigator.clipboard
      if (mode === 'all') {
        // 全部 = 值 + 格式，与普通粘贴同一条高保真链路（优先解析表格 HTML）
        pasteFromClipboard()
        return
      }
      if (mode === 'values') {
        if (!cb) {
          toast({ message: t('office.sheetPasteDenied'), type: 'error' })
          return
        }
        void cb
          .readText()
          .then((text) => {
            // 只粘贴值：不把 `=` 解析成公式，按字面值落
            if (text) pasteAt(text, { literal: true })
            else toast({ message: t('office.sheetPasteNoSource'), type: 'warning' })
          })
          .catch(() => toast({ message: t('office.sheetPasteDenied'), type: 'error' }))
        return
      }
      // formats：纯文本没有样式信息，只有表格 HTML 才有
      void readHtmlGrid().then((grid) => {
        if (grid) pasteHtmlGrid(grid, { stylesOnly: true })
        else toast({ message: t('office.sheetPasteNoSource'), type: 'warning' })
      })
      return
    }
    if (mode === 'all') {
      // 全部 = 值 / 公式 + 样式：与普通粘贴共用同一条快照链路（左上角单次还原）
      pasteSnapshot()
      return
    }
    const n = ctx.norm(ctx.sel)
    const s = ctx.sheet()
    ctx.pushUndo()
    for (let r = 0; r < clip.rows; r++) {
      for (let c = 0; c < clip.cols; c++) {
        const tr = n.r1 + r
        const tc = n.c1 + c
        if (tr >= s.rows || tc >= s.cols) continue
        if (ctx.coveredBy.has(cellKey(tr, tc))) continue
        const key = cellKey(tr, tc)
        const src = clip.data[r * clip.cols + c]
        const next: SxlCell = { ...(s.cells[key] ?? {}) }
        if (mode === 'formats') {
          // 只粘贴格式：值 / 公式不动，样式覆盖为源样式（源无样式则清除）
          if (src?.s) next.s = cloneStyle(src.s)
          else delete next.s
        } else {
          // 只粘贴值：公式固化为复制时的结果并清除公式；目标格式保留
          delete next.f
          if (src && src.evaluated !== undefined && src.evaluated !== null) next.v = src.evaluated
          else delete next.v
        }
        if (next.v === undefined && next.f === undefined && next.s === undefined) delete s.cells[key]
        else s.cells[key] = next
      }
    }
    ctx.markModified()
    ctx.evaluator.invalidate()
    ctx.repaint()
    ctx.refreshPanels()
  }

  // ---- 原生表格（Excel / 在线表格）复制带 text/html：解析 <table> 的样式 ----
  /** 把 rgb()/rgba()/#hex 规整为 #RRGGBB；无法识别返回 undefined */
  const toHex = (c: string): string | undefined => {
    const raw = (c || '').trim()
    if (/^#[0-9a-fA-F]{6}$/.test(raw)) return raw.toUpperCase()
    const m = raw.match(/rgba?\(([^)]+)\)/i)
    if (m) {
      const [r, g, b] = m[1].split(',').map((x) => parseFloat(x))
      const h = (n: number): string => Math.round(n).toString(16).padStart(2, '0')
      if ([r, g, b].every((n) => Number.isFinite(n))) return ('#' + h(r) + h(g) + h(b)).toUpperCase()
    }
    return undefined
  }
  /** 从单元格内联样式抽取边框（四条边共享线型/颜色） */
  const borderFromHtml = (st: CSSStyleDeclaration): SxlCellBorder | undefined => {
    const b: SxlCellBorder = {}
    let any = false
    for (const side of ['top', 'right', 'bottom', 'left'] as const) {
      const w = parseFloat(st.getPropertyValue(`border-${side}-width`)) || 0
      if (w <= 0) continue
      b[side] = true
      any = true
      const style = st.getPropertyValue(`border-${side}-style`) || 'solid'
      if (style === 'dashed') b.style = 'dashed'
      else if (style === 'dotted') b.style = 'dotted'
      else if (style === 'double') b.style = 'double'
      else if (w >= 3) b.style = 'thick'
      else if (w >= 2) b.style = 'medium'
      else b.style = 'thin'
      const col = st.getPropertyValue(`border-${side}-color`)
      const hex = col && col !== 'transparent' && col !== 'rgba(0, 0, 0, 0)' ? toHex(col) : undefined
      if (hex) b.color = hex
    }
    return any ? b : undefined
  }
  /** 从 td/th 内联样式抽取样式子集（bg / 字色 / 粗斜下划线 / 对齐 / 字号 / 边框） */
  const styleFromHtml = (el: Element): SxlCellStyle | undefined => {
    const st = (el as HTMLElement).style
    if (!st || !st.length) return undefined
    const s: SxlCellStyle = {}
    const fw = st.fontWeight
    if (fw === 'bold' || /^[6-9]00$/.test(fw) || parseInt(fw, 10) >= 600) s.bold = true
    if (st.fontStyle === 'italic' || st.fontStyle === 'oblique') s.italic = true
    if (/underline/.test(st.textDecoration || st.textDecorationLine || '')) s.underline = true
    const align = st.textAlign
    if (align === 'center' || align === 'right' || align === 'left') s.align = align
    // HTML 粘贴：justify 落到两端对齐（分散对齐无法从 DOM 样式还原）
    else if (align === 'justify') s.align = 'justify'
    const va = st.verticalAlign
    if (va === 'top' || va === 'middle' || va === 'bottom') s.valign = va
    const bg = toHex(st.backgroundColor) || toHex(st.background || '')
    if (bg) s.bg = bg
    const fg = toHex(st.color || '')
    if (fg) s.color = fg
    const fs = st.fontSize
    if (fs) {
      const m = fs.match(/([\d.]+)\s*(px|pt|em|rem)?/)
      if (m) {
        let px = parseFloat(m[1])
        if (m[2] === 'pt') px = (px * 4) / 3
        else if (m[2] === 'em' || m[2] === 'rem') px = px * 13
        if (px >= 8 && px <= 200) s.fontSize = Math.round(px)
      }
    }
    const border = borderFromHtml(st)
    if (border) s.border = border
    return Object.keys(s).length ? s : undefined
  }
  /** 解析 HTML 表格为二维网格（展开 colspan / rowspan），每格带文本与样式 */
  interface HtmlCell { text: string; s?: SxlCellStyle }
  const parseHtmlTable = (html: string): HtmlCell[][] | null => {
    const doc = new DOMParser().parseFromString(html, 'text/html')
    const table = doc.querySelector('table')
    if (!table) return null
    const rows = Array.from(table.querySelectorAll('tr'))
    if (!rows.length) return null
    const grid: HtmlCell[][] = []
    const occupied: boolean[][] = []
    const ensure = (r: number, c: number): void => {
      while (grid.length <= r) { grid.push([]); occupied.push([]) }
      while (grid[r].length <= c) { grid[r].push({ text: '' }); occupied[r].push(false) }
    }
    let maxCols = 0
    rows.forEach((tr, r) => {
      const cells = Array.from(tr.querySelectorAll('td,th'))
      let c = 0
      cells.forEach((cell) => {
        while (occupied[r]?.[c]) c++
        const cs = Math.max(1, parseInt(cell.getAttribute('colspan') || '1', 10) || 1)
        const rs = Math.max(1, parseInt(cell.getAttribute('rowspan') || '1', 10) || 1)
        const style = styleFromHtml(cell)
        for (let dr = 0; dr < rs; dr++) {
          for (let dc = 0; dc < cs; dc++) {
            const rr = r + dr
            const cc = c + dc
            ensure(rr, cc)
            occupied[rr][cc] = true
            if (dr === 0 && dc === 0) grid[rr][cc] = { text: (cell.textContent || '').replace(/\u00a0/g, ' '), s: style }
          }
        }
        c += cs
      })
      maxCols = Math.max(maxCols, c)
    })
    for (const row of grid) while (row.length < maxCols) row.push({ text: '' })
    return grid
  }
  /** 把解析出的 HTML 表格粘贴进目标区（值 + 样式一起落；多格目标按表格尺寸平铺） */
  const pasteHtmlGrid = (grid: HtmlCell[][], opts?: { stylesOnly?: boolean }): void => {
    if (!ctx.guardWritable()) return
    const s = ctx.sheet()
    ctx.pushUndo()
    const writeCell = (r: number, c: number, src: HtmlCell): void => {
      if (r >= s.rows || c >= s.cols) return
      if (ctx.coveredBy.has(cellKey(r, c))) return
      const key = cellKey(r, c)
      // 只贴样式：值 / 公式不动，样式覆盖为源样式（源无样式则清除，与内部快照同口径）
      if (opts?.stylesOnly) {
        const only: SxlCell = { ...(s.cells[key] ?? {}) }
        if (src.s) only.s = src.s
        else delete only.s
        if (only.v === undefined && only.f === undefined && only.s === undefined) delete s.cells[key]
        else s.cells[key] = only
        return
      }
      const next: SxlCell = { ...(s.cells[key] ?? {}) }
      const text = (src.text || '').replace(/\u00a0/g, ' ').trim()
      if (text === '') {
        delete next.v
        delete next.f
      } else {
        delete next.f
        const num = Number(text)
        next.v = Number.isFinite(num) && /[0-9]/.test(text) ? num : text
      }
      if (src.s) next.s = src.s
      else delete next.s
      if (next.v === undefined && next.f === undefined && next.s === undefined) delete s.cells[key]
      else s.cells[key] = next
    }
    // 标准方案：整块 HTML 一次性还原到选区左上角（不平铺、不写入附加选区）
    const n = ctx.norm(ctx.sel)
    for (let r = 0; r < grid.length; r++) {
      for (let c = 0; c < grid[r].length; c++) {
        writeCell(n.r1 + r, n.c1 + c, grid[r][c])
      }
    }
    ctx.markModified()
    ctx.evaluator.invalidate()
    ctx.repaint()
    ctx.refreshPanels()
  }

  ctx.copySel = copySel
  ctx.cutSel = cutSel
  ctx.pasteAt = pasteAt
  ctx.pasteFromClipboard = pasteFromClipboard
  ctx.pasteFromEventData = pasteFromEventData
  ctx.pasteSpecial = pasteSpecial
}
