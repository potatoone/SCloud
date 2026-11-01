import { t } from '@/stores/i18n-store'
import { cellKey } from '@/lib/office/sheet-model'
import type { SheetEditorCtx } from './sheet-editor-ctx'

/**
 * 状态栏选区统计（计数 / 数值求和·均值·最值·非空计数）。
 *
 * 依赖 ctx 上的选区与求值状态：norm(sel) + extra 重建全部选区（等价于主函数的 allRanges），
 * evaluator 取单元格值、coveredBy 跳过被合并覆盖的格子。statsEl 由主函数创建并挂入状态栏，
 * 这里只负责渲染其结果。挂载时把 refreshStats 挂回 ctx，供刷新面板与选区变化调用。
 */
export function installSheetStats(ctx: SheetEditorCtx, statsEl: HTMLElement): void {
  /** 统计数值显示（与单元格一致的显示口径，避免长小数） */
  const fmtStat = (v: number): string => {
    const r = Math.round(v * 100) / 100
    return Number.isInteger(r) ? String(r) : String(r)
  }
  const refreshStats = (): void => {
    const ranges = [ctx.norm(ctx.sel), ...ctx.extra]
    statsEl.innerHTML = ''
    // 整表选中（Ctrl+A）时逐格求值会卡住界面 → 超大选区不统计
    let cells = 0
    for (const n of ranges) cells += (n.r2 - n.r1 + 1) * (n.c2 - n.c1 + 1)
    if (cells > 20_000) return
    const nums: number[] = []
    let counta = 0
    for (const n of ranges) {
      for (let r = n.r1; r <= n.r2; r++) {
        for (let c = n.c1; c <= n.c2; c++) {
          if (ctx.coveredBy.has(cellKey(r, c))) continue
          const v = ctx.evaluator.value(r, c)
          if (v === null || v === undefined || v === '') continue
          counta++
          if (typeof v === 'number') nums.push(v)
        }
      }
    }
    if (counta === 0) return
    const item = (label: string, value: string): void => {
      const span = document.createElement('span')
      span.className = 'scloud-sxl-stat'
      const b = document.createElement('b')
      b.textContent = value
      span.append(`${label} `, b)
      statsEl.appendChild(span)
    }
    if (nums.length > 0) {
      const sum = nums.reduce((a, b) => a + b, 0)
      item(t('office.sheetStatSum'), fmtStat(sum))
      item(t('office.sheetStatAvg'), fmtStat(sum / nums.length))
      item(t('office.sheetStatMax'), fmtStat(Math.max(...nums)))
      item(t('office.sheetStatMin'), fmtStat(Math.min(...nums)))
    }
    item(t('office.sheetStatCount'), String(nums.length))
    item(t('office.sheetStatCounta'), String(counta))
  }

  ctx.refreshStats = refreshStats
}
