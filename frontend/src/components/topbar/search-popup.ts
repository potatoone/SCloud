/**
 * Search Popup — 从搜索按钮缩放弹出的搜索面板。
 *
 * 不使用 window-manager 窗口样式，而是一个独立的浮动搜索框，
 * 从触发按钮位置以 scale 动画弹出，支持实时搜索与键盘导航。
 */
import '@/components/md'
import { createIcon } from '@/components/md'
import { filesApi } from '@/lib/api/files'
import { formatSize, formatRelativeTime } from '@/lib/utils'
import { router } from '@/core/router'
import { ROUTES } from '@/lib/constants'
import { encodePath } from '@/lib/path'
import { setNodeForElement, getNodeForElement } from '@/lib/dom-node-map'
import { openFileByType } from '@/lib/file-open'
import { t } from '@/stores/i18n-store'
import type { FileNode } from '@/types/file'

/** 搜索防抖延迟（ms） */
const DEBOUNCE_MS = 300

/** 最大显示结果数 */
const MAX_RESULTS = 50

/** 缓存单例，避免重复创建 */
let currentPopup: SearchPopup | null = null

export class SearchPopup {
  private overlay: HTMLElement
  private panel: HTMLElement
  private input: HTMLElement & { value: string; focus(): void }
  private resultsEl: HTMLElement
  private footerEl: HTMLElement
  private abortCtrl: AbortController | null = null
  private debounceTimer: number | null = null
  private selectedIdx = -1
  private resultItems: HTMLElement[] = []

  constructor(triggerBtn: HTMLElement) {
    // ---- 遮罩层 ----
    this.overlay = document.createElement('div')
    this.overlay.className = 'scloud-search-overlay'

    // ---- 面板 ----
    // 初始为圆形（胶囊）搜索条，出结果后才展开为完整面板
    this.panel = document.createElement('div')
    this.panel.className = 'scloud-search-panel collapsed'

    // 模糊背景层（仅模糊模式显示）：尺寸固定为展开态，避免面板宽度/高度
    // 过渡期间 backdrop-filter 被推迟渲染（观感为"先出现、模糊后附加"）
    const bgLayer = document.createElement('div')
    bgLayer.className = 'scloud-search-panel-bg'
    this.panel.appendChild(bgLayer)

    // 面板展开为「从窄变宽」（宽度过渡，居中向两侧生长），不再依赖触发按钮坐标；
    // triggerBtn 由外部传入用于打开/重聚焦，这里仅保留参数语义
    this.overlay.appendChild(this.panel)
    document.body.appendChild(this.overlay)
    void triggerBtn

    // ---- 搜索输入行 ----
    const inputRow = document.createElement('div')
    inputRow.className = 'scloud-search-input-row'

    const searchIcon = createIcon('search')
    searchIcon.classList.add('scloud-search-input-icon')
    inputRow.appendChild(searchIcon)

    this.input = document.createElement('md-outlined-text-field')
    this.input.className = 'scloud-search-input'
    this.input.setAttribute('placeholder', t('search.placeholder'))
    this.input.setAttribute('aria-label', t('search.placeholder'))
    inputRow.appendChild(this.input)

    const closeBtn = document.createElement('md-icon-button')
    closeBtn.className = 'scloud-search-close'
    closeBtn.setAttribute('aria-label', t('common.close'))
    closeBtn.appendChild(createIcon('close'))
    closeBtn.addEventListener('click', () => this.close())
    inputRow.appendChild(closeBtn)

    this.panel.appendChild(inputRow)

    // ---- 结果区容器（通知式展开：外层 grid-template-rows 控制高度延伸，
    //      内层负责裁剪与排布，避免出结果时面板高度硬跳）----
    const body = document.createElement('div')
    body.className = 'scloud-search-body'
    const bodyInner = document.createElement('div')
    bodyInner.className = 'scloud-search-body-inner'
    body.appendChild(bodyInner)
    this.panel.appendChild(body)

    // ---- 结果列表 ----
    this.resultsEl = document.createElement('div')
    this.resultsEl.className = 'scloud-search-results'
    bodyInner.appendChild(this.resultsEl)

    // ---- 底部提示 ----
    this.footerEl = document.createElement('div')
    this.footerEl.className = 'scloud-search-footer'
    this.footerEl.innerHTML = '<span>' + t('search.placeholder') + '</span>'
    bodyInner.appendChild(this.footerEl)

    // ---- 事件绑定 ----
    this.bindEvents()

    // 强制一次重排后立即加 visible 触发动画
    // （双重 rAF 在页面隐藏/后台时不会执行，弹窗会卡在初始不可见状态）
    void this.overlay.offsetWidth
    this.overlay.classList.add('visible')
    this.input.focus()
  }

  /** 绑定键盘与点击事件 */
  private bindEvents(): void {
    // 输入事件 — 防抖搜索
    this.input.addEventListener('input', () => {
      const q = this.input.value?.trim() || ''
      this.footerEl.querySelector('span')!.textContent = q
        ? t('search.searching')
        : t('search.placeholder')

      if (this.debounceTimer) clearTimeout(this.debounceTimer)
      this.debounceTimer = window.setTimeout(() => {
        this.doSearch(q)
      }, DEBOUNCE_MS)
    })

    // 键盘导航
    this.input.addEventListener('keydown', (e: KeyboardEvent) => {
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        this.moveSelection(1)
      } else if (e.key === 'ArrowUp') {
        e.preventDefault()
        this.moveSelection(-1)
      } else if (e.key === 'Enter') {
        e.preventDefault()
        if (this.selectedIdx >= 0 && this.selectedIdx < this.resultItems.length) {
          this.openResult(this.selectedIdx)
        } else {
          // 直接搜索第一个结果
          const q = this.input.value?.trim()
          if (q) {
            this.close()
            router.navigate(`${ROUTES.search}?q=${encodeURIComponent(q)}`)
          }
        }
      } else if (e.key === 'Escape') {
        e.preventDefault()
        this.close()
      }
    })

    // 点击遮罩关闭
    this.overlay.addEventListener('click', (e) => {
      if (e.target === this.overlay) this.close()
    })
  }

  /** 移动选中项 */
  private moveSelection(delta: number): void {
    if (this.resultItems.length === 0) return
    this.selectedIdx = (this.selectedIdx + delta + this.resultItems.length) % this.resultItems.length
    this.updateSelection()
  }

  /** 更新选中样式并滚动到视图 */
  private updateSelection(): void {
    this.resultItems.forEach((el, i) => {
      el.classList.toggle('selected', i === this.selectedIdx)
    })
    const sel = this.resultItems[this.selectedIdx]
    if (sel) {
      sel.scrollIntoView({ block: 'nearest' })
    }
  }

  /** 执行搜索 */
  private async doSearch(query: string): Promise<void> {
    // 取消上一次请求
    if (this.abortCtrl) this.abortCtrl.abort()
    this.abortCtrl = new AbortController()

    this.selectedIdx = -1
    this.resultItems = []

    if (!query) {
      this.resultsEl.innerHTML = ''
      this.footerEl.querySelector('span')!.textContent = t('search.placeholder')
      this.collapse()
      return
    }

    // 搜索期间保持圆形搜索条，出结果后才展开
    this.resultsEl.innerHTML = ''
    this.collapse()

    try {
      const result = await filesApi.search(query, undefined, this.abortCtrl.signal)
      this.renderResults(result.items.slice(0, MAX_RESULTS), query)
    } catch (err) {
      // 主动取消（新输入触发的 abort）不应显示"无结果"，否则会闪一下错误态
      if (err instanceof DOMException && err.name === 'AbortError') return
      this.resultsEl.innerHTML = ''
      this.renderEmpty(t('search.noResults'))
      this.footerEl.querySelector('span')!.textContent = t('search.noResults')
      this.collapse()
    }
  }

  /** 保持为圆形搜索条（无结果显示时） */
  private collapse(): void {
    this.panel.classList.add('collapsed')
  }

  /** 有结果时展开为完整面板 */
  private expand(): void {
    this.panel.classList.remove('collapsed')
  }

  /** 渲染搜索结果 */
  private renderResults(items: FileNode[], query: string): void {
    this.resultsEl.innerHTML = ''
    this.resultItems = []

    if (items.length === 0) {
      this.renderEmpty(t('search.noResults'))
      this.footerEl.querySelector('span')!.textContent = t('search.noResults')
      this.collapse()
      return
    }

    // 有结果才展开
    this.expand()

    for (let i = 0; i < items.length; i++) {
      const node = items[i]
      const item = this.createResultItem(node, query, i)
      // 逐项错峰浮现（像通知列表依次展开），上限 220ms 避免长列表等待过久
      item.style.animationDelay = `${Math.min(i * 22, 220)}ms`
      this.resultsEl.appendChild(item)
      this.resultItems.push(item)
    }

    // 默认选中第一项
    this.selectedIdx = 0
    this.updateSelection()

    const countText = items.length >= MAX_RESULTS
      ? `${MAX_RESULTS}+`
      : `${items.length}`
    this.footerEl.querySelector('span')!.textContent =
      `${countText} ${t('search.results')}`
  }

  /** 创建单个结果项 */
  private createResultItem(node: FileNode, query: string, idx: number): HTMLElement {
    const item = document.createElement('div')
    item.className = 'scloud-search-item'
    item.dataset.idx = String(idx)
    item.dataset.path = node.path
    item.dataset.type = node.type
    setNodeForElement(item, node)

    // 图标
    const icon = createIcon(node.type === 'dir' ? 'folder' : 'description')
    icon.classList.add('scloud-search-item-icon')
    item.appendChild(icon)

    // 信息
    const info = document.createElement('div')
    info.className = 'scloud-search-item-info'

    const name = document.createElement('div')
    name.className = 'scloud-search-item-name'
    name.innerHTML = this.highlight(node.name, query)
    info.appendChild(name)

    const meta = document.createElement('div')
    meta.className = 'scloud-search-item-meta'
    meta.textContent = `${node.path} · ${formatSize(node.size)} · ${formatRelativeTime(node.updatedAt)}`
    info.appendChild(meta)

    item.appendChild(info)

    // 点击事件
    item.addEventListener('click', () => this.openResult(idx))
    item.addEventListener('mouseenter', () => {
      this.selectedIdx = idx
      this.updateSelection()
    })

    return item
  }

  /** 打开搜索结果 */
  private openResult(idx: number): void {
    const item = this.resultItems[idx]
    if (!item) return

    const node = getNodeForElement(item)
    this.close()

    // 优先用完整节点按资源类型分发（图片/视频走预览，音频播放，文本进编辑器）
    if (node) {
      openFileByType(node)
      return
    }

    // 回退：节点缺失时按 dataset 类型导航
    const path = item.dataset.path || ''
    if (item.dataset.type === 'dir') router.navigate(`${ROUTES.files}${encodePath(path)}`)
    else router.navigate(`${ROUTES.editor}${encodePath(path)}`)
  }

  /** 关键词高亮 */
  private highlight(text: string, query: string): string {
    if (!query) return this.escapeHtml(text)
    const escaped = this.escapeHtml(text)
    const escapedQuery = this.escapeHtml(query)
    const regex = new RegExp(`(${escapedQuery.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`, 'gi')
    return escaped.replace(regex, '<mark>$1</mark>')
  }

  /** HTML 转义 */
  private escapeHtml(str: string): string {
    const div = document.createElement('div')
    div.textContent = str
    return div.innerHTML
  }

  /** 渲染空状态 */
  private renderEmpty(message: string): void {
    const empty = document.createElement('div')
    empty.className = 'scloud-search-empty'
    const icon = createIcon('search')
    empty.appendChild(icon)
    const text = document.createElement('span')
    text.textContent = message
    empty.appendChild(text)
    this.resultsEl.appendChild(empty)
  }

  /** 重新聚焦输入框（已打开时再次点击搜索按钮） */
  focusInput(): void {
    this.input.focus()
  }

  /** 关闭并销毁 */
  /** 关闭并销毁 */
  close(): void {
    if (this.debounceTimer) clearTimeout(this.debounceTimer)
    if (this.abortCtrl) this.abortCtrl.abort()

    this.overlay.classList.remove('visible')

    // 动画结束后移除 DOM（与面板收起过渡 0.6s 对齐，避免收起被截断）
    setTimeout(() => {
      this.overlay.remove()
      if (currentPopup === this) currentPopup = null
    }, 640)
  }
}

/**
 * 打开搜索弹出框。
 * 已打开时再次点击搜索按钮：重新聚焦输入框（而非直接关闭），符合"点搜索应出现搜索"的直觉。
 */
export function openSearchPopup(triggerBtn: HTMLElement): void {
  if (currentPopup) {
    currentPopup.focusInput()
    return
  }
  currentPopup = new SearchPopup(triggerBtn)
}
