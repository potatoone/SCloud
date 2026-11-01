/**
 * 共享 / 权限侧栏（右侧滑出 drawer）— 参考在线文档的共享面板：
 * 点击编辑器标题栏的共享控件 / 文件标题，从右侧滑出「共享与权限」，
 * 内联完成邀请成员、调整权限档位、撤销授权，不经过弹窗。
 *
 * 控件全部自绘（原生 input / button / select + 项目 CSS 变量），
 * 不混用 Material 组件，避免尺寸、圆角、字号不一致造成的割裂感。
 *
 * 权限模型沿用 ACL（与 file-permission-dialog 一致，按"就近 ACL 祖先"继承）：
 * - 可浏览：Read + Download（能查看与下载）
 * - 可编辑：Read + Write + Upload + Download（能修改内容）
 * 添加默认「可浏览」（安全侧默认），可在列表行内当场切换为「可编辑」。
 */
import '@/components/md'
import { createIcon } from '@/components/md'
import { filesApi, type AclEntry, type AclPrincipal, type NodeAclResult } from '@/lib/api/files'
import { Perm } from '@/types/permission'
import { t } from '@/stores/i18n-store'
import { toast } from '@/components/ui'

/** 用户搜索防抖（与权限对话框一致，避免逐字符请求） */
const SEARCH_DEBOUNCE_MS = 250
/** 浏览者：只读 + 可下载 */
const VIEW_PERM: number = Perm.Read | Perm.Download
/** 编辑者：可读写 / 上传 / 下载 */
const EDIT_PERM: number = Perm.Read | Perm.Write | Perm.Upload | Perm.Download

export interface SharePanelOptions {
  path: string
  name: string
  /** 复制分享链接（沿用调用方的快捷逻辑） */
  onCopyLink?: () => void
  /** 打开分享设置（密码 / 有效期 / 下载限额） */
  onShareSettings?: () => void
}

let activeClose: (() => void) | null = null

/** 关闭已打开的共享侧栏（切换文件 / 重复打开时替换旧面板） */
export function closeSharePanel(): void {
  activeClose?.()
}

/** 头像文字：中文取首字、西文取首字母 */
function avatarText(name: string): string {
  const trimmed = (name || '').trim()
  return trimmed ? trimmed[0]!.toUpperCase() : '?'
}

/**
 * 打开共享侧栏（右侧滑出，遮罩 / Esc / 关闭按钮关闭）。
 * @returns 侧栏根元素（已挂在 body 上）
 */
export function showSharePanel(opts: SharePanelOptions): HTMLElement {
  closeSharePanel()

  // ============================================================
  // 结构：遮罩 + 右侧面板（头部 / 内容 / 底部）
  // ============================================================
  const root = document.createElement('div')
  root.className = 'scloud-share-drawer-root'

  const mask = document.createElement('div')
  mask.className = 'scloud-share-drawer-mask'

  const drawer = document.createElement('aside')
  drawer.className = 'scloud-share-drawer'
  drawer.setAttribute('role', 'dialog')
  drawer.setAttribute('aria-modal', 'true')
  drawer.setAttribute('aria-label', t('share.manage'))

  // ---- 头部：标题 + 文件名 + 关闭 ----
  const head = document.createElement('header')
  head.className = 'scloud-drawer-head'

  const headText = document.createElement('div')
  headText.className = 'scloud-drawer-head-text'

  const title = document.createElement('div')
  title.className = 'scloud-drawer-title'
  title.textContent = t('share.manage')

  const subtitle = document.createElement('div')
  subtitle.className = 'scloud-drawer-subtitle'
  subtitle.textContent = opts.name || opts.path
  subtitle.title = opts.path

  headText.append(title, subtitle)

  const closeBtn = document.createElement('button')
  closeBtn.type = 'button'
  closeBtn.className = 'scloud-drawer-close'
  closeBtn.title = t('share.close')
  closeBtn.setAttribute('aria-label', t('share.close'))
  closeBtn.appendChild(createIcon('ri-close-line'))

  head.append(headText, closeBtn)

  // ---- 内容 ----
  const body = document.createElement('div')
  body.className = 'scloud-drawer-body'

  // 邀请输入：自绘灰底输入框
  const field = document.createElement('div')
  field.className = 'scloud-drawer-field'
  field.appendChild(createIcon('ri-search-line'))

  const searchInput = document.createElement('input')
  searchInput.type = 'text'
  searchInput.className = 'scloud-drawer-input'
  searchInput.placeholder = t('share.invite')
  searchInput.setAttribute('autocomplete', 'off')
  field.appendChild(searchInput)
  body.appendChild(field)

  // 主体类型：用户（搜索）/ 用户组（直接列出）
  let subjectType: 'user' | 'group' = 'user'
  const tabs = document.createElement('div')
  tabs.className = 'scloud-drawer-tabs'

  const userTab = document.createElement('button')
  userTab.type = 'button'
  userTab.className = 'scloud-drawer-tab is-active'
  userTab.textContent = t('perm.typeUser')

  const groupTab = document.createElement('button')
  groupTab.type = 'button'
  groupTab.className = 'scloud-drawer-tab'
  groupTab.textContent = t('perm.typeGroup')

  tabs.append(userTab, groupTab)
  body.appendChild(tabs)

  const results = document.createElement('div')
  results.className = 'scloud-drawer-results'
  body.appendChild(results)

  // 已授权成员
  const section = document.createElement('div')
  section.className = 'scloud-drawer-section'
  const sectionLabel = document.createElement('span')
  sectionLabel.textContent = t('share.members')
  const countEl = document.createElement('span')
  countEl.className = 'scloud-drawer-count'
  section.append(sectionLabel, countEl)

  const list = document.createElement('div')
  list.className = 'scloud-drawer-list'
  body.append(section, list)

  // ---- 底部快捷操作 ----
  const foot = document.createElement('footer')
  foot.className = 'scloud-drawer-foot'
  const mkFootBtn = (icon: string, label: string, primary: boolean, onClick: () => void): HTMLButtonElement => {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = primary ? 'scloud-drawer-foot-btn is-primary' : 'scloud-drawer-foot-btn'
    const text = document.createElement('span')
    text.textContent = label
    btn.append(createIcon(icon), text)
    btn.addEventListener('click', onClick)
    return btn
  }
  if (opts.onCopyLink) foot.appendChild(mkFootBtn('ri-link', t('share.copyLink'), true, opts.onCopyLink))
  if (opts.onShareSettings) {
    foot.appendChild(mkFootBtn('ri-settings-3-line', t('share.settings'), false, opts.onShareSettings))
  }

  drawer.append(head, body, foot)
  root.append(mask, drawer)

  // ============================================================
  // 数据与渲染
  // ============================================================

  const hint = (text: string, isError = false): HTMLElement => {
    const el = document.createElement('div')
    el.className = isError ? 'scloud-drawer-hint is-error' : 'scloud-drawer-hint'
    el.textContent = text
    return el
  }

  /** 添加主体：默认「可浏览」，行内可再改成「可编辑」 */
  const addPrincipal = async (p: AclPrincipal, isGroup: boolean): Promise<void> => {
    try {
      if (isGroup) await filesApi.acl.setGroup(opts.path, p.id, VIEW_PERM)
      else await filesApi.acl.setUser(opts.path, p.id, VIEW_PERM)
      toast({ message: t('perm.added') })
      searchInput.value = ''
      results.replaceChildren(hint(t('perm.searchHint')))
      await renderEntries()
    } catch (e) {
      toast({ message: (e as { message?: string })?.message || t('perm.addFailed'), type: 'error' })
    }
  }

  const createResultItem = (p: AclPrincipal, isGroup: boolean): HTMLElement => {
    const item = document.createElement('button')
    item.type = 'button'
    item.className = 'scloud-drawer-result'

    const name = document.createElement('span')
    name.className = 'scloud-drawer-result-name'
    name.textContent = p.nickname ? `${p.nickname} (${p.name})` : p.name
    name.title = name.textContent

    const add = document.createElement('span')
    add.className = 'scloud-drawer-result-hint'
    add.textContent = t('perm.add')

    item.append(name, add)
    item.addEventListener('click', () => { void addPrincipal(p, isGroup) })
    return item
  }

  /** 已授权列表行：头像 + 名称/类型 + 权限档位 + 移除 */
  const renderRow = (entry: AclEntry): HTMLElement => {
    const row = document.createElement('div')
    row.className = 'scloud-drawer-row'

    const avatar = document.createElement('div')
    avatar.className = entry.isGroup ? 'scloud-drawer-avatar is-group' : 'scloud-drawer-avatar'
    if (entry.isGroup) avatar.appendChild(createIcon('ri-group-line'))
    else avatar.textContent = avatarText(entry.name)
    row.appendChild(avatar)

    const main = document.createElement('div')
    main.className = 'scloud-drawer-row-main'

    const name = document.createElement('div')
    name.className = 'scloud-drawer-row-name'
    name.textContent = entry.name || `${t('perm.deletedSubject')} #${entry.id}`
    name.title = entry.name || entry.id

    const kind = document.createElement('div')
    kind.className = 'scloud-drawer-row-kind'
    kind.textContent = entry.isGroup ? t('perm.typeGroup') : t('perm.typeUser')

    main.append(name, kind)
    row.appendChild(main)

    // 下拉外观自绘：原生 select + 叠加箭头图标（图标随文字色，明暗主题都清晰）
    const permBox = document.createElement('div')
    permBox.className = 'scloud-drawer-perm-box'

    const select = document.createElement('select')
    select.className = 'scloud-drawer-perm'
    select.title = t('perm.effective')
    for (const [value, label] of [
      ['view', t('share.viewOnly')],
      ['edit', t('share.canEdit')],
    ] as const) {
      const option = document.createElement('option')
      option.value = value
      option.textContent = label
      select.appendChild(option)
    }
    // 含 Write 即视为「可编辑」，其余一律落在「可浏览」档
    select.value = (entry.perm & Perm.Write) !== 0 ? 'edit' : 'view'
    select.addEventListener('change', async () => {
      const next = select.value === 'edit' ? EDIT_PERM : VIEW_PERM
      try {
        if (entry.isGroup) await filesApi.acl.setGroup(opts.path, entry.id, next)
        else await filesApi.acl.setUser(opts.path, entry.id, next)
        toast({ message: t('perm.updated') })
      } catch (e) {
        toast({ message: (e as { message?: string })?.message || t('perm.updateFailed'), type: 'error' })
      }
      await renderEntries()
    })
    permBox.append(select, createIcon('ri-arrow-down-s-line'))
    row.appendChild(permBox)

    const removeBtn = document.createElement('button')
    removeBtn.type = 'button'
    removeBtn.className = 'scloud-drawer-remove'
    removeBtn.title = t('perm.revoke')
    removeBtn.setAttribute('aria-label', t('perm.revoke'))
    removeBtn.appendChild(createIcon('ri-delete-bin-line'))
    removeBtn.addEventListener('click', async () => {
      try {
        if (entry.isGroup) await filesApi.acl.removeGroup(opts.path, entry.id)
        else await filesApi.acl.removeUser(opts.path, entry.id)
        toast({ message: t('perm.revoked') })
      } catch (e) {
        toast({ message: (e as { message?: string })?.message || t('perm.revokeFailed'), type: 'error' })
      }
      await renderEntries()
    })
    row.appendChild(removeBtn)

    return row
  }

  /** 拉取 ACL 并重绘已授权列表 */
  const renderEntries = async (): Promise<void> => {
    list.replaceChildren(hint(t('common.loading')))
    let result: NodeAclResult
    try {
      result = await filesApi.acl.list(opts.path)
    } catch (e) {
      countEl.textContent = ''
      list.replaceChildren(hint((e as { message?: string })?.message || t('perm.loadFailed'), true))
      return
    }
    countEl.textContent = result.entries.length ? String(result.entries.length) : ''
    list.replaceChildren()
    if (result.entries.length === 0) {
      list.appendChild(hint(t('perm.empty')))
      return
    }
    for (const entry of result.entries) list.appendChild(renderRow(entry))
  }

  /** 选择区渲染：用户 = 防抖搜索；用户组 = 直接列出 */
  const renderPicker = (): void => {
    userTab.classList.toggle('is-active', subjectType === 'user')
    groupTab.classList.toggle('is-active', subjectType === 'group')
    field.style.display = subjectType === 'user' ? '' : 'none'
    results.replaceChildren()

    if (subjectType === 'user') {
      // 空输入时不占位提示（保持面板干净），只输入 1 个字符时提示继续输入
      const keyword = searchInput.value.trim()
      if (keyword.length > 0 && keyword.length < 2) results.appendChild(hint(t('perm.searchHint')))
      return
    }

    void (async () => {
      // 不写初始值:try 赋值、catch 直接 return。
      let groups: AclPrincipal[]
      try {
        groups = await filesApi.acl.listGroups()
      } catch {
        results.replaceChildren(hint(t('perm.searchFailed'), true))
        return
      }
      results.replaceChildren()
      if (groups.length === 0) {
        results.appendChild(hint(t('perm.noGroup')))
        return
      }
      for (const g of groups) results.appendChild(createResultItem(g, true))
    })()
  }

  let searchTimer: ReturnType<typeof setTimeout> | null = null
  let searchSeq = 0
  searchInput.addEventListener('input', () => {
    if (subjectType !== 'user') return
    const keyword = searchInput.value.trim()
    if (searchTimer) clearTimeout(searchTimer)
    searchTimer = setTimeout(async () => {
      const mySeq = ++searchSeq
      results.replaceChildren()
      if (keyword.length < 2) {
        if (keyword.length > 0) results.appendChild(hint(t('perm.searchHint')))
        return
      }
      // 不写初始值:try 赋值、catch 直接 return。
      let users: AclPrincipal[]
      try {
        users = await filesApi.acl.searchUsers(keyword)
      } catch {
        results.appendChild(hint(t('perm.searchFailed'), true))
        return
      }
      if (mySeq !== searchSeq) return // 丢弃过期响应
      if (users.length === 0) {
        results.appendChild(hint(t('perm.noResult')))
        return
      }
      for (const u of users) results.appendChild(createResultItem(u, false))
    }, SEARCH_DEBOUNCE_MS)
  })

  userTab.addEventListener('click', () => { subjectType = 'user'; renderPicker() })
  groupTab.addEventListener('click', () => { subjectType = 'group'; renderPicker() })

  // ============================================================
  // 打开 / 关闭
  // ============================================================

  document.body.appendChild(root)
  // 先挂载再加 open：触发 transform 过渡（右侧滑入）
  requestAnimationFrame(() => root.classList.add('open'))

  let closed = false
  const close = (): void => {
    if (closed) return
    closed = true
    document.removeEventListener('keydown', onKey, true)
    root.classList.remove('open')
    const remove = (): void => root.remove()
    drawer.addEventListener('transitionend', remove, { once: true })
    window.setTimeout(remove, 320) // 兜底（动画被禁用 / 未触发时）
    if (activeClose === close) activeClose = null
  }

  /** Esc 关闭：capture 阶段拦截，避免同时触发编辑器 / 窗口的 Esc（如关闭窗口） */
  const onKey = (e: KeyboardEvent): void => {
    if (e.key !== 'Escape') return
    e.stopPropagation()
    close()
  }

  mask.addEventListener('click', close)
  closeBtn.addEventListener('click', close)
  document.addEventListener('keydown', onKey, true)
  activeClose = close

  renderPicker()
  void renderEntries()
  searchInput.focus()

  return root
}
