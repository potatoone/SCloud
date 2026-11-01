/**
 * swd 图片资产：PMJSON 遍历、image nodeView（'assets/<名>' → objectURL）、插入图片。
 *
 * objectURL 生命周期由 office-save 的 AssetURLResolver 统一持有（doc / slide 共用）：
 * nodeView 只按 src 解析 URL、登记「资产未到」的补渲染回调，不在单个 nodeView 里
 * revoke（同一 objectURL 可能在多处引用）。
 */
import type { EditorView, NodeView } from 'prosemirror-view'
import type { Node as PMNode } from 'prosemirror-model'
import { t } from '@/stores/i18n-store'
import { swdSchema, type PMJSON } from '@/lib/office/schema'

/** 文档 JSON 中 image 节点遍历（保存时收集资产引用） */
export function forEachImageSrc(node: PMJSON, cb: (src: string) => void): void {
  if (node.type === 'image' && typeof node.attrs?.src === 'string') cb(node.attrs.src)
  for (const child of node.content ?? []) forEachImageSrc(child, cb)
}

export interface ImageNodeViewDeps {
  /** 'assets/<名>' → objectURL（外部 URL / data URI 原样返回） */
  assetURL(src: string): string | null
  /**
   * 资产尚未就绪的图片 nodeView 同步回调。
   * 协作下 image 节点常先于资产（Y.Map）到达，需要资产到位后补渲染。
   */
  pending: Set<() => void>
}

/** image 节点 nodeView 工厂：把 'assets/<名>' 解析为 objectURL（带缺资产占位态） */
export function createImageNodeView(deps: ImageNodeViewDeps): (node: PMNode) => NodeView {
  const { assetURL, pending } = deps
  return (node: PMNode): NodeView => {
    const dom = document.createElement('img')
    dom.className = 'scloud-swd-img'
    let cur = node
    const assetName = (): string | null => {
      const src = String(cur.attrs.src ?? '')
      return src.startsWith('assets/') ? src.slice('assets/'.length) : null
    }
    const sync = (): void => {
      const src = String(cur.attrs.src ?? '')
      const url = assetURL(src)
      const isAsset = assetName() !== null
      if (url) {
        dom.src = url
        pending.delete(sync)
      } else {
        dom.removeAttribute('src')
        // 资产未到（协作同步中）：登记，资产到达后补渲染
        if (isAsset) pending.add(sync)
      }
      // 资产缺失（同步未完成 / 资源丢失）→ 占位框 + 说明，避免整块空白
      dom.classList.toggle('is-missing', isAsset && !url)
      if (cur.attrs.alt) dom.alt = String(cur.attrs.alt)
      else if (isAsset && !url) dom.alt = t('office.imageMissing')
      else dom.removeAttribute('alt')
      if (cur.attrs.width != null) dom.style.width = `${Number(cur.attrs.width)}px`
      if (cur.attrs.height != null) dom.style.height = `${Number(cur.attrs.height)}px`
    }
    sync()
    return {
      dom,
      update: (n: PMNode) => {
        if (n.type.name !== 'image') return false
        cur = n
        sync()
        return true
      },
      destroy: () => {
        // 解除登记（objectURL 由 assetResolver 统一持有，可能在多处引用，
        // 不在单个 nodeView 里 revoke，编辑器销毁时统一释放）
        pending.delete(sync)
      },
    }
  }
}

/**
 * 选择本地图片 → 写入资产表 → 插入 image 节点（src=assets/<名>，显示由 nodeView 解析）。
 * 资产写入目标（协作 Y.Map / 单机本地 Map）由 writeAsset 决定；
 * writeAsset 完成后才插入节点，保证协作下资产先于 image 节点到达。
 */
export function pickAndInsertImage(
  target: EditorView,
  writeAsset: (name: string, file: File) => Promise<void> | void,
): void {
  const input = document.createElement('input')
  input.type = 'file'
  input.accept = 'image/*'
  input.style.display = 'none'
  input.addEventListener('change', () => {
    const file = input.files?.[0]
    input.remove()
    if (!file || !file.type.startsWith('image/')) return
    const ext = (file.name.split('.').pop() || 'png').toLowerCase()
    const name = `image-${Date.now()}-${Math.floor(Math.random() * 1e4)}.${ext}`
    void (async () => {
      await writeAsset(name, file)
      const node = swdSchema.nodes.image.create({ src: `assets/${name}` })
      target.dispatch(target.state.tr.replaceSelectionWith(node).scrollIntoView())
      target.focus()
    })()
  })
  // 用户在系统对话框点"取消"不触发 change → 监听 cancel 清理，避免残留
  input.addEventListener('cancel', () => input.remove())
  document.body.appendChild(input)
  input.click()
}
