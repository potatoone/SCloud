/**
 * 「保存到…」位置选择弹窗。
 *
 * 早期的「另存为」只能改文件名、固定写回原目录 —— 想存到别处得先去文件管理里挪。
 * 这里补一个轻量位置选择：文件名 + 目录树（懒加载 filesApi.tree）+ 新建文件夹，
 * 确认后返回 { dir, name }，写文件由调用方用 filesApi.putBinary 完成
 * （与「另存为」共用一路保存逻辑）。
 */
import { createIcon } from '@/components/md'
import { inputDialog } from '@/components/ui'
import { filesApi } from '@/lib/api/files'
import { currentHomePath } from '@/lib/home-path'
import { t } from '@/stores/i18n-store'

/** 保存目标：目录 + 文件名（含扩展名） */
export interface SaveTarget {
  /** 目标目录；'/home/xxx' 之类的绝对路径，'' 表示根 */
  dir: string
  name: string
}

/** 树里的一个目录项（只取弹窗需要的三个字段，避免依赖 API 的 NodeType） */
interface DirNode {
  name: string
  path: string
  hasChildren: boolean
}

/**
 * 打开位置选择弹窗。
 * @param opts.title 标题；name 默认文件名；dir 初始目录
 * @returns 目标目录与文件名；取消 / ESC 关闭返回 null
 */
export function openSaveToDialog(opts: {
  title: string
  name: string
  dir: string
}): Promise<SaveTarget | null> {
  return new Promise((resolve) => {
    const rootPath = currentHomePath() ?? '/'

    const dialog = document.createElement('md-dialog')
    dialog.classList.add('scloud-dialog--save')

    const headline = document.createElement('div')
    headline.slot = 'headline'
    headline.textContent = opts.title
    dialog.appendChild(headline)

    const content = document.createElement('div')
    content.slot = 'content'
    content.style.cssText =
      'padding:var(--scloud-space-4);display:flex;flex-direction:column;gap:var(--scloud-space-3);min-width:0'
    dialog.appendChild(content)

    // ---- 文件名 ----
    const nameField = document.createElement('md-outlined-text-field')
    nameField.setAttribute('label', t('office.saveAsName'))
    nameField.setAttribute('value', opts.name)
    nameField.classList.add('w-full')
    content.appendChild(nameField)

    // ---- 位置：当前选中路径 + 目录树 ----
    const locHead = document.createElement('div')
    locHead.style.cssText =
      'display:flex;align-items:baseline;gap:8px;font-size:var(--scloud-text-sm);color:var(--md-sys-color-on-surface-variant)'
    const locTitle = document.createElement('span')
    locTitle.textContent = t('office.saveToLocation')
    const locValue = document.createElement('span')
    locValue.style.cssText =
      'flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--md-sys-color-on-surface)'
    locHead.append(locTitle, locValue)
    content.appendChild(locHead)

    const tree = document.createElement('div')
    tree.className = 'scloud-saveto-tree'
    content.appendChild(tree)

    let selected = opts.dir || rootPath
    let selectedRow: HTMLElement | null = null
    /** 行 → 展开函数（新建文件夹后要按路径重新展开定位） */
    const expanders = new Map<HTMLElement, () => Promise<void>>()

    const select = (row: HTMLElement): void => {
      selected = row.dataset.path ?? selected
      selectedRow?.classList.remove('is-selected')
      row.classList.add('is-selected')
      selectedRow = row
      locValue.textContent = selected || '/'
    }

    const buildRow = (node: DirNode, depth: number): HTMLElement => {
      const row = document.createElement('div')
      row.className = 'scloud-saveto-row'
      row.dataset.path = node.path
      row.dataset.depth = String(depth)
      row.style.paddingLeft = `${6 + depth * 16}px`

      const caret = document.createElement('span')
      caret.className = 'scloud-saveto-caret'
      caret.appendChild(createIcon('ri-arrow-right-s-line'))
      if (!node.hasChildren) caret.style.visibility = 'hidden'

      const label = document.createElement('span')
      label.className = 'scloud-saveto-label'
      label.textContent = node.name
      row.append(caret, createIcon('ri-folder-3-line'), label)

      let expanded = false
      const expand = async (): Promise<void> => {
        if (expanded) return
        expanded = true
        caret.classList.add('is-open')
        let kids: DirNode[]
        try {
          kids = (await filesApi.tree(node.path)).map((n) => ({
            name: n.name,
            path: n.path,
            hasChildren: n.hasChildren,
          }))
        } catch {
          expanded = false
          caret.classList.remove('is-open')
          return
        }
        let anchor: HTMLElement = row
        for (const k of kids) {
          const r = buildRow(k, depth + 1)
          anchor.insertAdjacentElement('afterend', r)
          anchor = r
        }
        if (kids.length === 0) caret.style.visibility = 'hidden'
      }
      expanders.set(row, expand)

      caret.addEventListener('click', (e) => {
        e.stopPropagation()
        if (expanded) {
          // 收起：移除本行之后所有更深层级的行（展开函数随之失效）
          let next = row.nextElementSibling as HTMLElement | null
          while (next && Number(next.dataset.depth) > depth) {
            const after = next.nextElementSibling as HTMLElement | null
            expanders.delete(next)
            next.remove()
            next = after
          }
          expanded = false
          caret.classList.remove('is-open')
        } else {
          void expand()
        }
      })
      row.addEventListener('click', () => select(row))
      return row
    }

    /** 重建树并沿路径逐段展开，定位到 dir（新建文件夹后刷新用） */
    const reveal = async (dir: string): Promise<void> => {
      tree.innerHTML = ''
      expanders.clear()
      selectedRow = null
      const rootRow = buildRow({ name: t('folderTree.personal'), path: rootPath, hasChildren: true }, 0)
      tree.appendChild(rootRow)

      const rel = dir.startsWith(rootPath) ? dir.slice(rootPath.length) : dir
      let cur = rootPath
      let row = rootRow
      for (const seg of rel.split('/').filter(Boolean)) {
        cur = `${cur}/${seg}`.replace(/\/{2,}/g, '/')
        await expanders.get(row)?.()
        const found = Array.from(tree.querySelectorAll<HTMLElement>('.scloud-saveto-row')).find(
          (r) => r.dataset.path === cur,
        )
        if (!found) break
        row = found
      }
      select(row)
    }

    void reveal(selected)

    // ---- 操作按钮 ----
    const actions = document.createElement('div')
    actions.slot = 'actions'

    const newFolderBtn = document.createElement('md-text-button')
    newFolderBtn.textContent = t('file.newFolder')
    newFolderBtn.addEventListener('click', () => {
      void (async () => {
        const name = await inputDialog({
          title: t('file.newFolder'),
          label: t('office.saveAsName'),
        })
        if (!name) return
        try {
          await filesApi.mkdir(selected, name)
          const created = `${selected}/${name}`.replace(/\/{2,}/g, '/')
          await reveal(created)
        } catch {
          /* 建目录失败保持原树，用户可重试 */
        }
      })()
    })

    const cancelBtn = document.createElement('md-text-button')
    cancelBtn.textContent = t('common.cancel')
    cancelBtn.addEventListener('click', () => { dialog.open = false })

    const saveBtn = document.createElement('md-filled-tonal-button')
    saveBtn.textContent = t('editor.save')
    saveBtn.addEventListener('click', () => {
      const name = nameField.value.trim()
      if (!name) return
      dialog.close('save')
      resolve({ dir: selected, name })
    })

    actions.append(newFolderBtn, cancelBtn, saveBtn)
    dialog.appendChild(actions)
    document.body.appendChild(dialog)
    dialog.show()

    dialog.addEventListener('closed', () => {
      dialog.remove()
      if (dialog.returnValue !== 'save') resolve(null)
    })
  })
}
