/**
 * 工作表管理子系统：底部 tabs 渲染 + 切表 / 复制 / 删除 / 重命名 / 拖拽调序 / 新增。
 *
 * 这些操作都只围绕 `doc.sheets` 与若干核心服务（重建合并映射、夹取选区、重绘、持久化标记、
 * 撤销栈），整体不依赖公式栏 / 工具栏 DOM，因此是最先可独立抽出的"UI + 数据"子系统。
 * 模块内 `switchSheet / duplicateSheet / deleteSheet / uniqueSheetName / renderTabs` 互为闭包，
 * 共享状态（sheetIdx / renamingIdx / evaluator / 选区）与能力（commitEdit / rebuildMerges /
 * repaint …）统一走 SheetEditorCtx，抽离后由 `installSheetTabs` 挂回 ctx。
 */
import { createCompactIconBtn, createIcon } from '@/components/md'
import { confirmDialog, toast } from '@/components/ui'
import { openColorMenu, openOfficeMenu } from '../office-menu'
import { t } from '@/stores/i18n-store'
import { createSheetEvaluator, type SxlSheet } from '@/lib/office/sheet-model'
import { getContrastColor } from '@/lib/theme'
import type { SheetEditorCtx } from './sheet-editor-ctx'

/** 拖拽调序后当前索引映射（cur 原下标，from → to 为移动；表格/演示共用口径） */
function mapIndexAfterMove(cur: number, from: number, to: number): number {
  if (cur === from) return to
  if (from < cur && cur <= to) return cur - 1
  if (to <= cur && cur < from) return cur + 1
  return cur
}

export function installSheetTabs(ctx: SheetEditorCtx, tabs: HTMLElement): void {
  const uniqueSheetName = (base: string): string => {
    if (!ctx.doc.sheets.some((s) => s.name === base)) return base
    let n = 2
    while (ctx.doc.sheets.some((s) => s.name === `${base}${n}`)) n++
    return `${base}${n}`
  }

  const switchSheet = (i: number): void => {
    if (i === ctx.sheetIdx || i < 0 || i >= ctx.doc.sheets.length) return
    ctx.commitEdit()
    ctx.sheetIdx = i
    ctx.evaluator = createSheetEvaluator(ctx.doc, ctx.doc.sheets[ctx.sheetIdx]!)
    ctx.anchor = { r: 0, c: 0 }
    ctx.sel = { r1: 0, c1: 0, r2: 0, c2: 0 }
    ctx.activeCell = null
    // 滚动位置属于"上一张表"：不重置会让新表停在（被夹取的）旧滚动偏移上
    ctx.scrollEl.scrollTop = 0
    ctx.scrollEl.scrollLeft = 0
    ctx.grid.scrollTo(0, 0)
    ctx.rebuildMerges()
    ctx.clampSel()
    renderTabs()
    ctx.setGridSheet()
    ctx.repaint()
    ctx.refreshPanels()
    ctx.grid.canvas.focus()
  }

  const renderTabs = (): void => {
    tabs.innerHTML = ''
    ctx.doc.sheets.forEach((sh, i) => {
      // 隐藏的表不进标签栏（Excel 口径：须"取消隐藏"才回到这里）
      if (sh.hidden) return
      if (i === ctx.renamingIdx) {
        const input = document.createElement('input')
        input.className = 'scloud-sxl-tab-input'
        input.value = sh.name
        input.title = t('office.sheetNameLabel')
        let done = false
        const finish = (commit: boolean): void => {
          if (done) return
          done = true
          ctx.renamingIdx = null
          const name = input.value.trim()
          if (commit && name && name !== sh.name) {
            // 同名会让 tab 无法区分、也无法按名字引用，直接拒绝
            if (ctx.doc.sheets.some((s) => s !== sh && s.name === name)) {
              toast({ message: t('office.sheetNameTaken', { name }), type: 'error' })
            } else {
              ctx.pushUndo()
              sh.name = name
              ctx.markModified()
            }
          }
          renderTabs()
        }
        input.addEventListener('keydown', (e) => {
          e.stopPropagation()
          // 输入法合成中（中文候选词）的 Enter/Esc 属于 IME，不当作提交/取消
          if (e.isComposing || (e as KeyboardEvent & { keyCode?: number }).keyCode === 229) return
          if (e.key === 'Enter') {
            e.preventDefault()
            finish(true)
          } else if (e.key === 'Escape') {
            e.preventDefault()
            finish(false)
          }
        })
        input.addEventListener('blur', () => finish(true))
        tabs.appendChild(input)
        input.focus()
        input.select()
        return
      }

      const tab = document.createElement('button')
      tab.type = 'button'
      tab.className = 'scloud-sxl-tab' + (i === ctx.sheetIdx ? ' active' : '')
      // 标签颜色：注入 CSS 变量，由样式侧染底色（无颜色不加类，避免覆盖默认态）。
      // --tab-fg = 激活态铺实色底时的文字色：按标签色明度取黑/白，浅色标签也能读
      if (sh.color) {
        tab.classList.add('has-color')
        tab.style.setProperty('--tab-color', sh.color)
        tab.style.setProperty('--tab-fg', getContrastColor(sh.color))
      }
      if (sh.protected) {
        // 受保护的表：名字前挂锁，一眼可辨只读
        const lock = document.createElement('span')
        lock.className = 'scloud-sxl-tab-lock'
        lock.appendChild(createIcon('ri-lock-2-line'))
        tab.append(lock, document.createTextNode(sh.name))
      } else {
        tab.textContent = sh.name
      }
      tab.draggable = true
      tab.addEventListener('click', () => switchSheet(i))
      tab.addEventListener('dblclick', () => {
        ctx.renamingIdx = i
        renderTabs()
      })
      tab.addEventListener('contextmenu', (e) => {
        e.preventDefault()
        e.stopPropagation()
        // 隐藏的表列出来供"取消隐藏"（有一张列一张，点哪张显示哪张）
        const hiddenSheets = ctx.doc.sheets
          .map((s, idx) => ({ s, idx }))
          .filter((x) => x.s.hidden)
        const visibleCount = ctx.doc.sheets.filter((s) => !s.hidden).length
        openOfficeMenu(tab, [
          { label: t('office.sheetRename'), icon: 'ri-edit-line', run: () => { ctx.renamingIdx = i; renderTabs() } },
          { label: t('office.sheetDuplicate'), icon: 'ri-file-copy-line', run: () => duplicateSheet(i) },
          {
            label: t('office.sheetColor'),
            // 只给 icon：ContextMenu 里 prefix(色块) 优先于 icon，两者同时给会把图标挤掉，
            // 菜单项左侧就只剩一个空格子。当前颜色由色板里的选中态体现。
            icon: 'ri-palette-line',
            run: () =>
              openColorMenu(tab, {
                current: sh.color ?? null,
                allowNone: true,
                noneLabel: t('office.sheetColorNone'),
                onPick: (color) => setSheetColor(i, color),
              }),
          },
          {
            label: t('office.sheetProtect'),
            icon: 'ri-lock-2-line',
            checked: !!sh.protected,
            run: () => setSheetProtected(i, !sh.protected),
          },
          {
            label: t('office.sheetHide'),
            icon: 'ri-eye-off-line',
            separatorBefore: true,
            disabled: visibleCount <= 1,
            run: () => setSheetHidden(i, true),
          },
          ...hiddenSheets.map(({ s, idx }) => ({
            label: `${t('office.sheetUnhide')} ${s.name}`,
            icon: 'ri-eye-line',
            run: () => setSheetHidden(idx, false),
          })),
          {
            label: t('office.sheetDelete'),
            icon: 'ri-delete-bin-line',
            separatorBefore: true,
            danger: true,
            disabled: ctx.doc.sheets.length <= 1,
            run: () => deleteSheet(i),
          },
        ])
      })
      // 拖拽调序
      tab.addEventListener('dragstart', (e) => {
        e.dataTransfer?.setData('text/plain', String(i))
        tab.classList.add('dragging')
      })
      tab.addEventListener('dragend', () => tab.classList.remove('dragging'))
      tab.addEventListener('dragover', (e) => {
        e.preventDefault()
        tab.classList.add('drop-target')
      })
      tab.addEventListener('dragleave', () => tab.classList.remove('drop-target'))
      tab.addEventListener('drop', (e) => {
        e.preventDefault()
        tab.classList.remove('drop-target')
        const raw = e.dataTransfer?.getData('text/plain')
        if (!raw) return
        const from = Number(raw)
        if (!Number.isInteger(from) || from < 0 || from >= ctx.doc.sheets.length || from === i) return
        ctx.pushUndo()
        const [moved] = ctx.doc.sheets.splice(from, 1)
        if (!moved) return
        ctx.doc.sheets.splice(i, 0, moved)
        // 当前页跟随"正在编辑的那一页"，而不是跳到放下位置
        ctx.sheetIdx = Math.max(
          0,
          Math.min(ctx.doc.sheets.length - 1, mapIndexAfterMove(ctx.sheetIdx, from, i)),
        )
        ctx.evaluator = createSheetEvaluator(ctx.doc, ctx.doc.sheets[ctx.sheetIdx]!)
        ctx.rebuildMerges()
        ctx.clampSel()
        ctx.markModified()
        ctx.setGridSheet()
        ctx.repaint()
        ctx.refreshPanels()
        renderTabs()
      })
      tabs.appendChild(tab)
    })
    // 与标签同高（24px）：两者并排，差 2px 就会明显不齐
    const add = createCompactIconBtn('ri-add-line', t('office.sheetAddSheet'), 24, 14)
    add.addEventListener('click', () => {
      ctx.pushUndo()
      const name = uniqueSheetName(`${t('office.sheetDefaultName')}${ctx.doc.sheets.length + 1}`)
      ctx.doc.sheets.push({ name, rows: 50, cols: 26, cells: {} })
      switchSheet(ctx.doc.sheets.length - 1)
      ctx.markModified()
    })
    tabs.appendChild(add)
  }

  /** 标签颜色（null = 清除；值没变不入撤销栈） */
  const setSheetColor = (i: number, color: string | null): void => {
    const sh = ctx.doc.sheets[i]
    if (!sh || (sh.color ?? null) === color) return
    ctx.pushUndo()
    if (color) sh.color = color
    else delete sh.color
    ctx.markModified()
    renderTabs()
  }

  /**
   * 隐藏 / 取消隐藏工作表。
   * 隐藏的是当前表时自动切到最近的一张可见表 —— 否则视图留在"看不见的表"上，
   * 编辑 / 保存 / 撤销都作用在一张没有标签可回去的表上。
   */
  const setSheetHidden = (i: number, hidden: boolean): void => {
    const sh = ctx.doc.sheets[i]
    if (!sh || Boolean(sh.hidden) === hidden) return
    // 至少保留一张可见表（Excel 同此约束，也避免标签栏空掉）
    if (hidden && ctx.doc.sheets.filter((s) => !s.hidden).length <= 1) {
      toast({ message: t('office.sheetMinVisible'), type: 'error' })
      return
    }
    ctx.commitEdit() // 先把进行中的编辑落盘，别把输入留在隐藏表上
    ctx.pushUndo()
    if (hidden) sh.hidden = true
    else delete sh.hidden
    ctx.markModified()
    if (hidden && i === ctx.sheetIdx) {
      const next = ctx.doc.sheets.findIndex((s) => !s.hidden)
      if (next >= 0) {
        switchSheet(next) // 内部会重渲染标签栏（隐藏表已被过滤）
        return
      }
    }
    renderTabs()
  }

  /** 保护 / 撤销保护工作表（保护前先提交进行中的编辑，否则会被门禁挡在半途） */
  const setSheetProtected = (i: number, value: boolean): void => {
    const sh = ctx.doc.sheets[i]
    if (!sh || Boolean(sh.protected) === value) return
    if (value && i === ctx.sheetIdx) ctx.commitEdit()
    ctx.pushUndo()
    if (value) sh.protected = true
    else delete sh.protected
    ctx.markModified()
    renderTabs()
    if (i === ctx.sheetIdx) ctx.refreshPanels()
  }

  /** 复制工作表（含内容 / 合并 / 列宽行高 / 冻结），插到源表之后并切过去 */
  const duplicateSheet = (i: number): void => {
    const src = ctx.doc.sheets[i]
    if (!src) return
    ctx.commitEdit() // 先把进行中的编辑落盘，再做快照（否则撤销会连带丢掉这次输入）
    ctx.pushUndo()
    const copy = JSON.parse(JSON.stringify(src)) as SxlSheet
    copy.name = uniqueSheetName(`${src.name} ${t('office.sheetCopySuffix')}`)
    ctx.doc.sheets.splice(i + 1, 0, copy)
    ctx.markModified()
    renderTabs()
    switchSheet(i + 1)
  }

  const deleteSheet = (i: number): void => {
    if (ctx.doc.sheets.length <= 1) {
      toast({ message: t('office.sheetMinOne'), type: 'error' })
      return
    }
    // 删掉后若一张可见表都不剩（剩的全是隐藏表），标签栏会空掉 → 拒绝
    if (!ctx.doc.sheets[i]?.hidden && ctx.doc.sheets.filter((s, idx) => idx !== i && !s.hidden).length === 0) {
      toast({ message: t('office.sheetMinVisible'), type: 'error' })
      return
    }
    void confirmDialog({
      title: t('office.sheetDelete'),
      content: t('office.sheetDeleteConfirm', { name: ctx.doc.sheets[i]!.name }),
    }).then((ok) => {
      if (!ok) return
      ctx.commitEdit()
      ctx.pushUndo()
      ctx.doc.sheets.splice(i, 1)
      // 删掉的是当前表之前的工作表 → 当前索引必须跟着前移，
      // 否则视图会莫名切到另一张表（Math.min 只处理"删的是最后一张"）
      if (i < ctx.sheetIdx) ctx.sheetIdx--
      ctx.sheetIdx = Math.min(ctx.sheetIdx, ctx.doc.sheets.length - 1)
      ctx.evaluator = createSheetEvaluator(ctx.doc, ctx.doc.sheets[ctx.sheetIdx]!)
      ctx.scrollEl.scrollTop = 0
      ctx.scrollEl.scrollLeft = 0
      ctx.grid.scrollTo(0, 0)
      ctx.anchor = { r: 0, c: 0 }
      ctx.sel = { r1: 0, c1: 0, r2: 0, c2: 0 }
      ctx.activeCell = null
      ctx.markModified()
      ctx.rebuildMerges()
      ctx.clampSel()
      ctx.setGridSheet()
      ctx.repaint()
      ctx.refreshPanels()
      renderTabs()
    })
  }

  // 挂回 ctx，供主函数（如撤销重做后重渲染 tabs）及其它子系统调用
  ctx.uniqueSheetName = uniqueSheetName
  ctx.switchSheet = switchSheet
  ctx.duplicateSheet = duplicateSheet
  ctx.deleteSheet = deleteSheet
  ctx.renderTabs = renderTabs
  ctx.setSheetColor = setSheetColor
  ctx.setSheetHidden = setSheetHidden
  ctx.setSheetProtected = setSheetProtected
}
