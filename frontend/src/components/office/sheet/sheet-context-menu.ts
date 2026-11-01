/**
 * 工作表右键菜单（单元格 / 行头 / 列头三态）。
 *
 * 菜单项直接驱动选区、剪贴板、合并、数字格式、排序、行列增删移、隐藏、筛选、冻结等
 * 核心能力 —— 这些能力都通过共享上下文 SheetEditorCtx 调用，本模块只负责"菜单呈现"
 * 与"把点击落到对应能力"。列头还会直接调出筛选面板 / 清除某列条件。
 *
 * 本模块不持有状态：选区 / 活动单元格等写回 ctx（setter 透传到主函数 let）。
 */
import { ContextMenu } from '@/components/file/context-menu'
import { createIcon } from '@/components/md'
import { t } from '@/stores/i18n-store'
import { NUM_FMTS, NUM_FMT_LABEL, NUM_FMT_SAMPLE, norm } from './sheet-format'
import type { SheetEditorCtx } from './sheet-editor-ctx'

export function installSheetContextMenu(ctx: SheetEditorCtx): void {
  /** 普通文本按钮（与 commandRow text 模式同款样式：带边框的文字按钮） */
  const mkTextBtn = (
    menu: ContextMenu,
    label: string,
    run: () => void,
    opts?: { danger?: boolean; disabled?: boolean },
  ): HTMLButtonElement => {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'ctx-menu-cmd text'
    btn.textContent = label
    if (opts?.danger) btn.classList.add('danger')
    if (opts?.disabled) {
      btn.classList.add('disabled')
      btn.setAttribute('aria-disabled', 'true')
    } else {
      btn.addEventListener('click', (e) => {
        e.stopPropagation()
        menu.close('programmatic')
        run()
      })
    }
    return btn
  }

  /** 一行文本按钮容器（同类操作横排；混排自定义按钮时用，commandRow 装不下自定义 DOM） */
  const mkRow = (...btns: HTMLElement[]): HTMLElement => {
    const row = document.createElement('div')
    row.className = 'ctx-menu-command-row text'
    row.append(...btns)
    return row
  }

  /**
   * "动词 + N + 单位"按钮（形如 [插入 1 行] / [上移 1 行]）：保持文本按钮样式，
   * 数字嵌在按钮文字里，点一下直接改数字、回车生效 —— 不是独立输入框。
   */
  const mkNumberBtn = (
    menu: ContextMenu,
    prefix: string,
    unit: string,
    onCommit: (count: number) => void,
    defaultValue = 1,
  ): HTMLButtonElement => {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'ctx-menu-cmd text'
    const pre = document.createElement('span')
    pre.textContent = prefix
    const num = document.createElement('input')
    num.type = 'text'
    num.inputMode = 'numeric'
    num.className = 'ctx-menu-cmd-num'
    num.value = String(defaultValue)
    num.title = `${prefix} N ${unit}`
    const post = document.createElement('span')
    post.textContent = unit
    btn.append(pre, num, post)

    const commit = (): void => {
      const count = Math.max(1, Math.floor(Number(num.value) || 1))
      menu.close('programmatic')
      onCommit(count)
    }
    // 点数字 → 聚焦并选中（方便直接改，回车提交）；点按钮其他位置 →
    // 直接用当前数字执行（默认 1，不用非得回车）
    btn.addEventListener('click', (e) => {
      e.stopPropagation()
      commit()
    })
    num.addEventListener('pointerdown', (e) => e.stopPropagation())
    num.addEventListener('click', (e) => {
      e.stopPropagation()
      num.focus()
      num.select()
    })
    // 只留数字（最多 4 位）
    num.addEventListener('input', () => {
      num.value = num.value.replace(/\D/g, '').slice(0, 4)
    })
    num.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault()
        e.stopPropagation()
        commit()
      }
    })
    return btn
  }

  const openSheetContextMenu = (e: MouseEvent): void => {
    const hit = ctx.grid.hitTest(e.clientX, e.clientY)
    e.preventDefault()
    if (!hit) return
    // 右键落在「已有选区内」时保持选区不动（菜单作用于整个选区，Excel 同此行为）；
    // 落在选区外才把选区收到右键处 —— 否则多选右键会被清成单格，菜单操作范围随之缩水。
    const cur = norm(ctx.sel)
    const cols = ctx.sheet().cols
    const rows = ctx.sheet().rows
    if (hit.zone === 'cell') {
      const inside = hit.r >= cur.r1 && hit.r <= cur.r2 && hit.c >= cur.c1 && hit.c <= cur.c2
      if (!inside) ctx.setSelection(hit.r, hit.c)
    } else if (hit.zone === 'rowhead') {
      // 当前是整行选区且右键行落在其中 → 保持；否则选中该整行
      const wholeRows = cur.c1 === 0 && cur.c2 === cols - 1
      const inside = wholeRows && hit.r >= cur.r1 && hit.r <= cur.r2
      if (!inside) {
        ctx.extra = []
        ctx.anchor = { r: hit.r, c: 0 }
        ctx.sel = { r1: hit.r, c1: 0, r2: hit.r, c2: cols - 1 }
        ctx.activeCell = { r: hit.r, c: 0 }
        ctx.refreshPanels()
        ctx.repaint()
      }
    } else if (hit.zone === 'colhead') {
      // 当前是整列选区且右键列落在其中 → 保持；否则选中该整列
      const wholeCols = cur.r1 === 0 && cur.r2 === rows - 1
      const inside = wholeCols && hit.c >= cur.c1 && hit.c <= cur.c2
      if (!inside) {
        ctx.extra = []
        ctx.anchor = { r: 0, c: hit.c }
        ctx.sel = { r1: 0, c1: hit.c, r2: rows - 1, c2: hit.c }
        ctx.activeCell = { r: 0, c: hit.c }
        ctx.refreshPanels()
        ctx.repaint()
      }
    } else {
      // 列宽 / 行高拖拽区、填充柄：不弹菜单（避免与拖拽冲突）
      return
    }

    const n = norm(ctx.sel)
    const single = n.r1 === n.r2 && n.c1 === n.c2
    const merged = ctx.rangeTouchesMerge(n)
    const onRowHead = hit.zone === 'rowhead'
    const onColHead = hit.zone === 'colhead'
    const menu = new ContextMenu()
    // 第一行：剪贴板图标按钮平铺（复制 / 剪切 / 粘贴 / 粘贴全部 / 只粘贴值 / 只粘贴格式）
    // —— 全部平铺，不用二级菜单
    const clipRow = document.createElement('div')
    clipRow.className = 'ctx-menu-command-row'
    const mkClipBtn = (icon: string, label: string, run: () => void): HTMLButtonElement => {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'ctx-menu-cmd'
      btn.title = label
      btn.setAttribute('aria-label', label)
      btn.appendChild(createIcon(icon))
      btn.addEventListener('click', (e) => {
        e.stopPropagation()
        menu.close('programmatic')
        run()
      })
      return btn
    }
    clipRow.append(
      mkClipBtn('ri-file-copy-line', `${t('office.sheetCopy')} (Ctrl+C)`, () => ctx.copySel()),
      mkClipBtn('ri-scissors-2-line', `${t('office.sheetCut')} (Ctrl+X)`, () => ctx.cutSel()),
      mkClipBtn('ri-clipboard-line', `${t('office.sheetPaste')} (Ctrl+V)`, () => void ctx.pasteFromClipboard()),
      mkClipBtn('ri-clipboard-fill', t('office.sheetPasteAll'), () => ctx.pasteSpecial('all')),
      mkClipBtn('ri-file-text-line', t('office.sheetPasteValues'), () => ctx.pasteSpecial('values')),
      mkClipBtn('ri-paint-line', t('office.sheetPasteFormats'), () => ctx.pasteSpecial('formats')),
    )
    menu.custom(clipRow)
    // 清除：同类操作一行文本
    menu.commandRow([
      { icon: 'ri-eraser-fill', label: t('office.sheetClearContents'), shortcut: 'Delete', onClick: () => ctx.clearSelection() },
      { icon: 'ri-eraser-line', label: t('office.sheetClearFmt'), onClick: () => ctx.applyStyle(null) },
    ], { text: true })
    menu.separator()
    // 合并 / 取消合并：同类操作一行文本
    menu.commandRow([
      { icon: 'ri-merge-cells-horizontal', label: t('office.sheetMerge'), disabled: single, onClick: () => ctx.mergeSelection() },
      { icon: 'ri-split-cells-horizontal', label: t('office.sheetUnmerge'), disabled: !merged, onClick: () => ctx.unmergeSelection() },
    ], { text: true })
    menu.separator()
    // 按区域裁剪：行头只给行操作、列头只给列操作（Excel 同样划分）。
    // 成对操作（上/下、左/右、隐藏/取消隐藏）用 commandRow 图标平铺合并成一行，
    // 避免菜单逐项堆叠过高。
    if (!onColHead) {
      // 插入 / 删除（一行）
      menu.custom(mkRow(
        mkNumberBtn(menu, t('office.sheetInsertPrefix'), t('office.sheetInsertRowUnit'), (count) => ctx.insertRow(true, count)),
        mkTextBtn(menu, t('office.sheetDeleteRow'), () => ctx.removeRow(), { danger: true }),
      ))
      // 移动（另起一行，不挤）
      menu.custom(mkRow(
        mkNumberBtn(menu, t('office.sheetMoveUpPrefix'), t('office.sheetInsertRowUnit'), (count) => ctx.shiftRow(-count)),
        mkNumberBtn(menu, t('office.sheetMoveDownPrefix'), t('office.sheetInsertRowUnit'), (count) => ctx.shiftRow(count)),
      ))
      menu.custom(mkRow(
        mkTextBtn(menu, t('office.sheetFitRow'), () => ctx.autofitRows(n.r1, n.r2)),
        mkTextBtn(menu, t('office.sheetHideRow'), () => ctx.setRowHidden(n.r1, n.r2, true)),
        // 隐藏行点不到（高度 0）→ 必须"选中含它的区间"才能取消隐藏
        mkTextBtn(menu, t('office.sheetShowRow'), () => ctx.setRowHidden(n.r1, n.r2, false), {
          disabled: !ctx.rangeHasHiddenRow(n),
        }),
      ))
      // 设置指定行高（默认填当前高度，可直接改）
      menu.custom(mkRow(
        mkNumberBtn(menu, t('office.sheetSetRowHeight'), 'px', (h) => ctx.setRowHeight(n.r1, n.r2, h), Math.round(ctx.rowHeightOf(n.r1))),
      ))
    }
    if (!onRowHead) {
      if (!onColHead) menu.separator()
      // 插入 / 删除（一行）
      menu.custom(mkRow(
        mkNumberBtn(menu, t('office.sheetInsertPrefix'), t('office.sheetInsertColUnit'), (count) => ctx.insertCol(true, count)),
        mkTextBtn(menu, t('office.sheetDeleteCol'), () => ctx.removeCol(), { danger: true }),
      ))
      // 移动（另起一行，不挤）
      menu.custom(mkRow(
        mkNumberBtn(menu, t('office.sheetMoveLeftPrefix'), t('office.sheetInsertColUnit'), (count) => ctx.shiftCol(-count)),
        mkNumberBtn(menu, t('office.sheetMoveRightPrefix'), t('office.sheetInsertColUnit'), (count) => ctx.shiftCol(count)),
      ))
      menu.custom(mkRow(
        mkTextBtn(menu, t('office.sheetFitCol'), () => ctx.autofitCols(n.c1, n.c2)),
        mkTextBtn(menu, t('office.sheetHideCol'), () => ctx.setColHidden(n.c1, n.c2, true)),
        mkTextBtn(menu, t('office.sheetShowCol'), () => ctx.setColHidden(n.c1, n.c2, false), {
          disabled: !ctx.rangeHasHiddenCol(n),
        }),
      ))
      // 设置指定列宽（默认填当前宽度，可直接改）
      menu.custom(mkRow(
        mkNumberBtn(menu, t('office.sheetSetColWidth'), 'px', (w) => ctx.setColWidth(n.c1, n.c2, w), Math.round(ctx.colWidthOf(n.c1))),
      ))
      if (onColHead) {
        menu.separator()
        menu.item({
          label: t('office.filterColumn'),
          icon: 'ri-filter-3-line',
          onClick: () => {
            ctx.activeCell = { r: hit.r, c: hit.c }
            ctx.openFilterPanel(ctx.grid.canvas, hit.c)
          },
        })
        menu.item({
          label: t('office.filterClearCol'),
          icon: 'ri-filter-off-line',
          disabled: !ctx.sheet().autoFilter?.criteria?.[String(hit.c)],
          onClick: () => ctx.applyFilterCriteria(hit.c, null),
        })
        menu.item({
          label: t('office.filterClearAll'),
          icon: 'ri-filter-off-line',
          disabled: !ctx.hasFilterCriteria(),
          onClick: () => ctx.clearAllCriteria(),
        })
        menu.item({
          label: t('office.filterRemove'),
          icon: 'ri-close-circle-line',
          disabled: !ctx.sheet().autoFilter,
          onClick: () => ctx.removeFilter(),
        })
      }
    }
    menu.separator()
    // 三个"二级菜单"聚在一起：数字格式 / 排序 / 冻结
    menu.submenu({
      label: t('office.sheetNumFmt'),
      icon: 'ri-hashtag',
      items: (m) => {
        const cur = ctx.anchorStyle()?.numFmt ?? 'general'
        for (const f of NUM_FMTS) {
          m.item({
            label: t(NUM_FMT_LABEL[f]!),
            // 与工具栏同一份示例：右侧显示该格式应用后的样子
            shortcut: NUM_FMT_SAMPLE[f],
            checked: cur === f,
            onClick: () => ctx.applyStyle({ numFmt: f === 'general' ? undefined : f }),
          })
        }
        return m
      },
    })
    menu.submenu({
      label: t('office.sheetSort'),
      icon: 'ri-sort-asc',
      items: (m) => {
        const blocked = merged
        const disabled = n.r2 === n.r1 || blocked
        m.item({ label: t('office.sheetSortAsc'), icon: 'ri-sort-asc', disabled, onClick: () => ctx.sortSelection('asc') })
        m.item({ label: t('office.sheetSortDesc'), icon: 'ri-sort-desc', disabled, onClick: () => ctx.sortSelection('desc') })
        // 置灰原因写清楚，不然用户只会觉得"菜单点不动"
        if (blocked) m.item({ label: t('office.sheetSortMergeBlocked'), disabled: true, onClick: () => {} })
        return m
      },
    })
    // 冻结窗格：以右键所在单元格为界（与工具栏的"冻结至当前…"同一组动作）
    menu.submenu({
      label: t('office.sheetFreeze'),
      icon: 'ri-pushpin-line',
      items: (m) => {
        const a = ctx.activeCell ?? { r: ctx.sel.r1, c: ctx.sel.c1 }
        const f = ctx.sheet().freeze ?? null
        const on = (rows: number, cols: number): boolean => !!f && f.rows === rows && f.cols === cols
        m.item({ label: t('office.sheetFreezeToRow'), checked: on(a.r + 1, 0), onClick: () => ctx.setFreeze({ rows: a.r + 1, cols: 0 }) })
        m.item({ label: t('office.sheetFreezeToCol'), checked: on(0, a.c + 1), onClick: () => ctx.setFreeze({ rows: 0, cols: a.c + 1 }) })
        m.item({ label: t('office.sheetFreezeToCell'), checked: on(a.r + 1, a.c + 1), onClick: () => ctx.setFreeze({ rows: a.r + 1, cols: a.c + 1 }) })
        m.item({ label: t('office.sheetUnfreeze'), disabled: !f, onClick: () => ctx.setFreeze(null) })
        return m
      },
    })
    // 锚点用画布：它钉在视口上（滚动不动），既能跟随窗口移动，
    // 又不会因为面板滚动/重绘被当成"锚点已移除"
    menu.show(e, { anchor: ctx.grid.canvas })
  }

  ctx.openSheetContextMenu = openSheetContextMenu
}
