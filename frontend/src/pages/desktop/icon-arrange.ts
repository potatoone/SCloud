/**
 * Icon Arrange — 桌面图标网格排列（Windows 逻辑）。
 *
 * 图标始终吸附在网格上（列优先：自上而下、从左到右），两种模式：
 * - 手动网格（默认）：图标可拖到任意网格位，允许空洞；位置持久化。
 *   拖到已占用的格子时，后续图标顺次后移一格（插入语义）。
 * - 自动排列：无空洞、按排序规则铺满；拖拽只改变顺序（插入到目标格）。
 *
 * 网格度量严格基于图标区 client 尺寸减去 padding，确保图标不会溢出到
 * 可视区域之外。所有格子序号 → 坐标转换都做 clamp，超出容量的格子
 * 自动折叠到最后一格，避免溢出。
 *
 * 图标身份：文件用 data-path，快捷方式用 data-app。
 */
import { ui } from '@/stores/ui-store'
import { filesApi } from '@/lib/api/files'
import { toast } from '@/components/ui'
import { t } from '@/stores/i18n-store'
import { refreshIconBackgrounds } from '@/lib/wallpaper'

/** 手动模式的格子持久化在 ui-store（随用户配置保存）：图标 key → 列优先格子序号 */

/** 网格度量（由当前布局实测） */
interface GridMetrics {
  cellW: number    // 单格宽度 = 图标宽度 + gap
  cellH: number    // 单格高度 = 图标高度 + gap
  iconW: number    // 图标实际宽度
  iconH: number    // 图标实际高度
  gap: number      // 图标间距
  originX: number   // 网格起点 X（= padding-left）
  originY: number   // 网格起点 Y（= padding-top）
  availW: number   // 可用内容宽度（clientWidth - padL - padR）
  availH: number   // 可用内容高度（clientHeight - padT - padB）
  rows: number     // 可容纳行数
  cols: number     // 可容纳列数
  maxCells: number  // rows * cols
}

const grid: GridMetrics = {
  cellW: 96, cellH: 100, iconW: 80, iconH: 96, gap: 4,
  originX: 8, originY: 8, availW: 0, availH: 0,
  rows: 10, cols: 10, maxCells: 100,
}

function loadCells(): Record<string, number> {
  return ui.iconCells || {}
}

function saveCells(c: Record<string, number>): void {
  ui.setIconCells(c)
}

function iconKey(icon: HTMLElement): string {
  return icon.dataset.app || icon.dataset.path || ''
}

/**
 * 精确测量网格参数。
 *
 * 可用宽度 = clientWidth - paddingLeft - paddingRight
 * 可用高度 = clientHeight - paddingTop - paddingBottom
 *
 * 列数 = floor((可用宽度 + gap) / (iconW + gap))
 *   原理：N 个图标需要 N*iconW + (N-1)*gap ≤ 可用宽度
 *         → N ≤ (可用宽度 + gap) / (iconW + gap)
 * 行数同理。
 *
 * 这样保证最后一列/行的图标右边缘/下边缘不会超过 padding 边界。
 */
function measureGrid(area: HTMLElement): void {
  const first = area.querySelector<HTMLElement>('.desktop-icon')
  const cs = getComputedStyle(area)

  const padL = parseFloat(cs.paddingLeft) || 0
  const padR = parseFloat(cs.paddingRight) || 0
  const padT = parseFloat(cs.paddingTop) || 0
  const padB = parseFloat(cs.paddingBottom) || 0

  // clientWidth/clientHeight 已包含 padding 但不含滚动条和边框
  const clientW = area.clientWidth
  const clientH = area.clientHeight

  grid.iconW = first?.offsetWidth || 80
  grid.iconH = first?.offsetHeight || 96
  grid.gap = parseFloat(cs.rowGap) || parseFloat(cs.gap) || 4
  grid.cellW = grid.iconW + grid.gap
  grid.cellH = grid.iconH + grid.gap
  grid.originX = padL
  grid.originY = padT
  grid.availW = Math.max(0, clientW - padL - padR)
  grid.availH = Math.max(0, clientH - padT - padB)

  // N 个图标占 N*iconW + (N-1)*gap ≤ avail
  // → N ≤ (avail + gap) / (iconW + gap) = (avail + gap) / cellW
  grid.cols = Math.max(1, Math.floor((grid.availW + grid.gap) / grid.cellW))
  grid.rows = Math.max(1, Math.floor((grid.availH + grid.gap) / grid.cellH))
  grid.maxCells = grid.cols * grid.rows
}

/**
 * 格子序号 → 图标区内的像素坐标。
 *
 * 列优先排列：序号 0 在左上角，先填满第一列（自上而下），
 * 然后第二列，依此类推。
 *
 * 对序号做 clamp 到 [0, maxCells-1]，确保不会产生越界坐标。
 * 多个图标映射到同一格时会重叠，但这只发生在屏幕缩小导致容量不足时，
 * 比"溢出到不可见区域"要好得多。
 */
function cellOffset(idx: number): { x: number; y: number } {
  const clamped = Math.max(0, Math.min(idx, grid.maxCells - 1))
  const col = Math.floor(clamped / grid.rows)
  const row = clamped % grid.rows
  return {
    x: grid.originX + col * grid.cellW,
    y: grid.originY + row * grid.cellH,
  }
}

/**
 * 图标中心 → 最近的格子序号（拖拽高亮与松手落格共用，保证所见即所得）。
 *
 * 列号和行号都 clamp 到 [0, cols-1] / [0, rows-1]，
 * 即使图标被拖到图标区外面，也能映射到边界内最近的格子。
 */
function nearestCell(icon: HTMLElement): number {
  // 以图标左上角对齐格子原点判定：格子原点对应的就是图标左上角（见 cellOffset），
  // 此前用"中心 - 原点"计算，等于少减了半个图标宽高，会带来约 0.4 格的系统性偏移，
  // round 后经常吸附到下一个格子。
  const x = parseFloat(icon.style.left) || 0
  const y = parseFloat(icon.style.top) || 0
  const col = Math.max(0, Math.min(grid.cols - 1, Math.round((x - grid.originX) / grid.cellW)))
  const row = Math.max(0, Math.min(grid.rows - 1, Math.round((y - grid.originY) / grid.cellH)))
  return col * grid.rows + row
}

function place(icon: HTMLElement, idx: number): void {
  const { x, y } = cellOffset(idx)
  icon.style.left = `${x}px`
  icon.style.top = `${y}px`
}

/** 按当前 DOM 顺序铺满（无空洞）——自动排列模式的布局 */
function layoutAuto(area: HTMLElement): void {
  measureGrid(area)
  const icons = Array.from(area.querySelectorAll<HTMLElement>('.desktop-icon'))
  icons.forEach((icon, i) => place(icon, i))
}

/**
 * 按持久化的格子布局（允许空洞）；新图标放进最小的空闲格子并保存。
 *
 * 持久化的格子序号可能超出当前屏幕容量（窗口缩小后），
 * 此时通过 clamp 折叠到最后一格，同格的图标会重叠。
 * 优先处理格子序号在有效范围内的图标（先到先得），
 * 超出范围的图标延后分配到剩余空闲格子。
 */
function layoutManual(area: HTMLElement): void {
  measureGrid(area)
  const cells = loadCells()
  const icons = Array.from(area.querySelectorAll<HTMLElement>('.desktop-icon'))
  const used = new Set<number>()
  const pending: HTMLElement[] = []

  // 第一轮：有效格子序号（0..maxCells-1）的图标优先占位
  for (const icon of icons) {
    const key = iconKey(icon)
    const idx = key ? cells[key] : undefined
    if (idx !== undefined && idx >= 0 && idx < grid.maxCells && !used.has(idx)) {
      used.add(idx)
      place(icon, idx)
    } else {
      pending.push(icon)
    }
  }

  // 第二轮：剩余图标分配到最小空闲格（从 0 开始递增找空位）
  let next = 0
  for (const icon of pending) {
    while (used.has(next) && next < grid.maxCells) next++
    if (next >= grid.maxCells) {
      // 容量不足：放到最后一格（会重叠，但不溢出边界）
      place(icon, grid.maxCells - 1)
    } else {
      used.add(next)
      place(icon, next)
    }
  }

  // 新落位的图标（新建文件/快捷方式）立即持久化，避免下次加载时重复找位
  if (pending.length > 0) persistCells(area)
}

/** 重排图标（模式切换 / 排序 / 窗口尺寸变化后调用） */
export function relayoutIcons(area: HTMLElement): void {
  if (ui.iconAutoArrange) layoutAuto(area)
  else layoutManual(area)
  refreshIconBackgrounds()
}

/** 手动模式下保存全部图标当前格子 */
function persistCells(area: HTMLElement): void {
  measureGrid(area)
  const cells: Record<string, number> = {}
  for (const icon of Array.from(area.querySelectorAll<HTMLElement>('.desktop-icon'))) {
    const key = iconKey(icon)
    if (!key) continue
    const x = parseFloat(icon.style.left) - grid.originX
    const y = parseFloat(icon.style.top) - grid.originY
    const col = Math.max(0, Math.min(grid.cols - 1, Math.round(x / grid.cellW)))
    const row = Math.max(0, Math.min(grid.rows - 1, Math.round(y / grid.cellH)))
    cells[key] = col * grid.rows + row
  }
  saveCells(cells)
}

/**
 * 图标拖拽：图标半透明抬起跟手移动，目标格子实时高亮，松手吸附到网格。
 * 手动模式：目标格被占用时后续图标顺次后移（插入语义），位置持久化。
 * 自动模式：按目标格把图标插入到序列对应位置，其余图标收拢。
 */
export function enableIconDragging(area: HTMLElement): void {
  let dragging = false
  let moved = false
  /** 鼠标按下的图标（决定目标格） */
  let dragIcon: HTMLElement | null = null
  /** 实际跟随移动的图标集合：单图标时为 [dragIcon]，多选时为整组选中图标 */
  let dragGroup: HTMLElement[] = []
  /** 拖拽开始时各图标的布局位置（用于整组按同一位移跟随） */
  let startPos = new Map<HTMLElement, { left: number; top: number }>()
  let startX = 0
  let startY = 0
  let hint: HTMLDivElement | null = null
  let lastCell = -1

  /** 显示/更新目标格子高亮框 */
  const showHint = (cell: number) => {
    if (cell === lastCell) return
    lastCell = cell
    if (!hint) {
      hint = document.createElement('div')
      hint.className = 'desktop-cell-hint'
      area.appendChild(hint)
    }
    const { x, y } = cellOffset(cell)
    hint.style.left = `${x}px`
    hint.style.top = `${y}px`
    hint.style.width = `${grid.iconW}px`
    hint.style.height = `${grid.iconH}px`
    hint.style.display = 'block'
  }

  const hideHint = () => {
    lastCell = -1
    if (hint) { hint.style.display = 'none' }
  }

  // ---- 投放目标：桌面上的回收站快捷方式（拖到它上面 = 移入回收站）----
  /** 当前高亮的投放目标 */
  let dropTarget: HTMLElement | null = null
  /** 回收站元素与其矩形：mousedown 时缓存一次，拖拽期间只做几何比较 */
  let trashEl: HTMLElement | null = null
  let trashRect: DOMRect | null = null

  /** 指针是否落在回收站图标上（未缓存 / 拖的就是回收站自己时不算目标） */
  const hitTrash = (x: number, y: number): HTMLElement | null => {
    const r = trashRect
    if (!trashEl || !r) return null
    return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom ? trashEl : null
  }

  const setDropTarget = (el: HTMLElement | null): void => {
    if (dropTarget === el) return
    dropTarget?.classList.remove('drop-target')
    dropTarget = el
    dropTarget?.classList.add('drop-target')
  }

  area.addEventListener('mousedown', (e: MouseEvent) => {
    if (e.button !== 0) return
    const target = e.target as HTMLElement
    const icon = target.closest<HTMLElement>('.desktop-icon')
    // 改名输入框上按下鼠标是选词/移动光标，不启动图标拖拽
    if (!icon || target.closest('.desktop-icon-rename')) return

    dragging = true
    moved = false
    dragIcon = icon
    startX = e.clientX
    startY = e.clientY

    // 多选拖拽：按下的图标若已处于选中态，则整组选中图标一起移动。
    // 组内顺序：按下的图标在前（它决定目标格并优先落位），其余保持 DOM 顺序。
    const selected = icon.classList.contains('selected')
      ? Array.from(area.querySelectorAll<HTMLElement>('.desktop-icon.selected'))
      : []
    dragGroup = selected.length > 1
      ? [icon, ...selected.filter((el) => el !== icon)]
      : [icon]
    startPos = new Map()
    for (const el of dragGroup) {
      startPos.set(el, { left: parseFloat(el.style.left) || 0, top: parseFloat(el.style.top) || 0 })
    }

    // 缓存回收站位置：mousedown 时布局是干净的，之后 mousemove 只做几何比较，
    // 避免 getBoundingClientRect 在移动图标后强制同步 reflow。拖的就是它本身时不算目标。
    trashEl = area.querySelector<HTMLElement>('.desktop-icon[data-app="trash"]')
    trashRect = trashEl && !dragGroup.includes(trashEl) ? trashEl.getBoundingClientRect() : null

    const onMove = (ev: MouseEvent) => {
      if (!dragging || !dragIcon) return
      const dx = ev.clientX - startX
      const dy = ev.clientY - startY
      if (!moved && Math.abs(dx) < 5 && Math.abs(dy) < 5) return
      if (!moved) {
        moved = true
        // 整组抬起（半透明 + 阴影由 .dragging 提供）
        for (const el of dragGroup) el.classList.add('dragging')
      }
      // 整组按同一位移跟手（保持组内相对位置）
      for (const el of dragGroup) {
        const p = startPos.get(el)
        if (!p) continue
        el.style.left = `${p.left + dx}px`
        el.style.top = `${p.top + dy}px`
      }
      // 落在回收站上就高亮它并收起落格提示；否则按按下图标显示目标格
      setDropTarget(hitTrash(ev.clientX, ev.clientY))
      if (dropTarget) hideHint()
      else showHint(nearestCell(dragIcon))
    }

    const onUp = (_ev: MouseEvent) => {
      document.removeEventListener('mousemove', onMove)
      document.removeEventListener('mouseup', onUp)
      hideHint()
      if (!dragging) return
      dragging = false
      const icon = dragIcon as HTMLElement
      const group = dragGroup
      dragIcon = null
      if (!moved || !icon) return
      for (const el of group) el.classList.remove('dragging')

      // 吞掉拖拽产生的 click，避免误触发选中切换
      const swallow = (c: MouseEvent) => { c.stopPropagation(); c.preventDefault() }
      area.addEventListener('click', swallow, { capture: true, once: true })
      setTimeout(() => area.removeEventListener('click', swallow, { capture: true }), 0)

      // 松手在回收站上：把组内的文件/文件夹移入回收站（快捷方式没有 data-path，不参与）
      const trash = dropTarget
      setDropTarget(null)
      if (trash) {
        const paths = group.map((el) => el.dataset.path).filter((p): p is string => !!p)
        if (paths.length === 0) {
          // 组里全是快捷方式（例如拖回收站自己）：投放到回收站无意义，吸回原格
          relayoutIcons(area)
          return
        }
        filesApi.delete(paths)
          .then(() => {
            toast({ message: t('file.deletedToTrash') })
            for (const el of group) if (el.dataset.path) el.remove()
            relayoutIcons(area)
          })
          .catch(() => {
            toast({ message: t('file.deleteFailed'), type: 'error' })
            relayoutIcons(area) // 失败：图标吸回原格，不留在半路
          })
        return
      }

      const targetCell = nearestCell(icon)
      if (ui.iconAutoArrange) {
        // 自动排列：整组（保持组内顺序）插入到目标格对应的序列位置
        const icons = Array.from(area.querySelectorAll<HTMLElement>('.desktop-icon'))
        const groupSet = new Set(group)
        const rest = icons.filter((el) => !groupSet.has(el))
        const to = Math.min(Math.max(0, targetCell), rest.length)
        rest.splice(to, 0, ...group)
        rest.forEach((el) => area.appendChild(el))
        layoutAuto(area)
      } else if (group.length > 1) {
        // 多选手动落位：以按下图标的目标格为基准，按组内相对格子偏移分配；
        // 目标格被占用时按列优先顺序找最近空位
        measureGrid(area)
        const cells = loadCells()
        const all = Array.from(area.querySelectorAll<HTMLElement>('.desktop-icon'))
        const groupSet = new Set(group)
        const occupied = new Set<number>()
        for (const el of all) {
          if (groupSet.has(el)) continue
          const k = iconKey(el)
          const idx = k ? cells[k] : undefined
          if (idx !== undefined && idx >= 0 && idx < grid.maxCells) occupied.add(idx)
        }
        const base = startPos.get(icon) ?? { left: 0, top: 0 }
        const baseCol = Math.floor(targetCell / grid.rows)
        const baseRow = targetCell % grid.rows
        const newCells: Record<string, number> = {}
        for (const el of group) {
          const p = startPos.get(el)
          const dcol = p ? Math.round((p.left - base.left) / grid.cellW) : 0
          const drow = p ? Math.round((p.top - base.top) / grid.cellH) : 0
          let want = (baseCol + dcol) * grid.rows + (baseRow + drow)
          want = Math.max(0, Math.min(grid.maxCells - 1, want))
          let cellIdx = want
          while (occupied.has(cellIdx) && cellIdx < grid.maxCells - 1) cellIdx++
          occupied.add(cellIdx)
          const k = iconKey(el)
          if (k) newCells[k] = cellIdx
        }
        // 未参与拖拽的图标保留原格子
        for (const el of all) {
          if (groupSet.has(el)) continue
          const k = iconKey(el)
          if (!k || newCells[k] !== undefined) continue
          const idx = cells[k]
          if (idx !== undefined && idx >= 0 && idx < grid.maxCells) newCells[k] = idx
        }
        saveCells(newCells)
        layoutManual(area)
      } else {
        // 手动网格：目标格被占用时，从目标格起后续图标顺次后移一格。
        // 后移时若超出容量上限，丢弃该图标原格子并重新分配空闲格。
        measureGrid(area)
        const cells = loadCells()
        const others = Array.from(area.querySelectorAll<HTMLElement>('.desktop-icon'))
          .filter((el) => el !== icon)
        const occupied = new Map<number, HTMLElement>()
        for (const el of others) {
          const key = iconKey(el)
          const idx = key ? cells[key] : undefined
          if (idx !== undefined && idx >= 0 && idx < grid.maxCells) {
            occupied.set(idx, el)
          }
        }

        const newCells: Record<string, number> = {}
        const key = iconKey(icon)

        if (occupied.has(targetCell)) {
          // 从目标格起按列优先顺序后移，直到遇到空位或容量上限
          const shifted = [...occupied.entries()].sort((a, b) => a[0] - b[0])
          let insertAt = targetCell
          const toShift: Array<[number, HTMLElement]> = []
          for (const [idx, el] of shifted) {
            if (idx < insertAt) continue
            // 检查后移后是否超出容量
            if (idx + 1 >= grid.maxCells) break
            toShift.push([idx, el])
            insertAt = idx + 1
          }
          // 执行后移：从后往前移，避免覆盖
          for (let i = toShift.length - 1; i >= 0; i--) {
            const [idx, el] = toShift[i]
            const k = iconKey(el)
            if (k) newCells[k] = idx + 1
          }
        }

        if (key) newCells[key] = targetCell

        // 未被波及的图标保留原格子
        for (const el of others) {
          const k = iconKey(el)
          if (!k || newCells[k] !== undefined) continue
          const idx = cells[k]
          if (idx !== undefined && idx >= 0 && idx < grid.maxCells) {
            newCells[k] = idx
          }
        }
        saveCells(newCells)
        layoutManual(area)
      }
      refreshIconBackgrounds()
    }
    document.addEventListener('mousemove', onMove)
    document.addEventListener('mouseup', onUp)
  })
}
