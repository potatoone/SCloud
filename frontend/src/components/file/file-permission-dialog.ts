/**
 * 文件权限对话框 — 目录 / 文件的 ACL 授权管理。
 *
 * 背景：后端 sc_acl_users / sc_acl_groups 此前没有任何外部写入口，
 * 除"注册时给自己家目录授权"外无法把目录授予他人，非 owner 的有效权限恒为 0，
 * 共享空间与用户组形同虚设。本对话框是这套权限体系的实际操作面。
 *
 * 权限模型（与后端 permission_service.go 严格一致）：
 * - 按"就近 ACL 祖先"继承：授予一个目录 = 授予其整棵子树；
 * - admin 与节点 owner 绕过校验，恒为全权限（因此 owner 不出现在授权列表中）；
 * - 用户级 ACL 与组级 ACL 取并集；
 * - perm = 0 是"显式无权限"，用于覆盖更深层的授予（新增授权默认给 Read；
 *   对已有条目取消全部授予会提交 0，即显式收回，界面会原样展示此类条目）。
 *
 * 视觉：授权以「主体 + 可点选权限标签」的表格呈现（参考群晖的权限视图）——
 * 点亮/熄灭一个标签即切换一个权限位并立即提交，不再把六个复选框挤在一行；
 * 输入控件全部自绘（标签 / 搜索框 / 下拉），不依赖 md-checkbox / md-outlined-*，
 * 颜色、圆角、字号全部取自设计令牌，与属性弹窗、管理后台表格同一套语言。
 *
 * 可见性：仅 admin 与节点 owner 能读写（后端 manageableNode 判定），
 * 菜单项按同条件显示；若权限在打开后被回收，对话框给出明确提示而非空白。
 */
import { createIcon, createCompactIconBtn } from '@/components/md'
import { filesApi, type AclEntry, type AclPrincipal, type NodeAclResult } from '@/lib/api/files'
import { Perm, type PermKey } from '@/types/permission'
import { createFileIcon } from '@/components/file/file-icon'
import type { FileNode } from '@/types/file'
import { t } from '@/stores/i18n-store'
import { trapFocus } from '@/lib/focus-trap'
import { toast, confirmDialog } from '@/components/ui'

// ============================================================
// 常量
// ============================================================

/**
 * 权限位与 i18n 标签的对应关系（数组顺序即界面显示顺序）。
 * 导出给管理后台的团队空间成员权限编辑器复用 —— 权限位是冻结契约，
 * 两处各维护一份迟早漏掉新位。
 */
export const PERM_ITEMS: { key: PermKey; labelKey: string }[] = [
  { key: 'Read', labelKey: 'perm.read' },
  { key: 'Write', labelKey: 'perm.write' },
  { key: 'Delete', labelKey: 'perm.delete' },
  { key: 'Share', labelKey: 'perm.share' },
  { key: 'Upload', labelKey: 'perm.upload' },
  { key: 'Download', labelKey: 'perm.download' },
]

/** 全部已知权限位的并集（用于识别后端新增而前端未同步的位）。 */
const KNOWN_PERM_MASK: number = PERM_ITEMS.reduce((acc, item) => acc | Perm[item.key], 0)

/**
 * 新增授权时的默认权限：只读。
 *
 * 取最小必要权限而非"全权限"或"读写"：授权动作常在批量挑选主体时连续发生，
 * 默认给大权限会让一次误点直接变成可写/可删；只读是安全侧默认，需要更多时
 * 在列表里点亮对应标签即可（多一次点击换默认安全，值得）。
 */
const DEFAULT_GRANT_PERM: number = Perm.Read

/** 用户搜索防抖间隔（毫秒）——避免每个字符都打一次检索接口。 */
const SEARCH_DEBOUNCE_MS = 250

// ============================================================
// 类型
// ============================================================

export interface PermissionDialogOptions {
  /** 目标节点 */
  node: FileNode
  /** 关闭回调 */
  onClose?: () => void
}

// ============================================================
// 主函数
// ============================================================

/**
 * 显示文件权限对话框。
 * 返回对话框元素（已添加到 DOM），调用方负责移除。
 */
export function showFilePermissionDialog(opts: PermissionDialogOptions): HTMLElement {
  const overlay = document.createElement('div')
  overlay.className = 'props-dialog-overlay'

  const dialog = document.createElement('div')
  dialog.className = 'props-dialog perm-dialog'

  // ---- 标题栏 ----
  const titleBar = document.createElement('div')
  titleBar.className = 'props-dialog-titlebar'

  const titleIcon = createIcon('security')
  titleIcon.style.fontSize = 'var(--scloud-icon-lg)'

  const titleText = document.createElement('span')
  titleText.textContent = t('perm.titleWith', { name: opts.node.name })

  titleBar.appendChild(titleIcon)
  titleBar.appendChild(titleText)

  const closeBtn = createCompactIconBtn('close', t('common.close'), 28, 14)
  closeBtn.addEventListener('click', () => cleanup())
  titleBar.appendChild(closeBtn)
  dialog.appendChild(titleBar)

  // ---- 内容区 ----
  const content = document.createElement('div')
  content.className = 'props-dialog-content'
  dialog.appendChild(content)

  // ---- 底部 ----
  const footer = document.createElement('div')
  footer.className = 'props-dialog-footer'

  const okBtn = document.createElement('button')
  okBtn.className = 'x-btn-primary'
  okBtn.type = 'button'
  okBtn.textContent = t('common.confirm')
  okBtn.addEventListener('click', () => cleanup())
  footer.appendChild(okBtn)
  dialog.appendChild(footer)

  overlay.appendChild(dialog)

  // ---- 交互 ----
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) cleanup()
  })

  const handleEsc = (e: KeyboardEvent) => {
    if (e.key === 'Escape') cleanup()
  }
  document.addEventListener('keydown', handleEsc)

  requestAnimationFrame(() => {
    overlay.classList.add('visible')
    dialog.classList.add('visible')
  })

  let releaseTrap: (() => void) | null = null

  const cleanup = () => {
    // 先收起选择面板（其 window 级监听随 close 一起释放），再走弹窗关闭流程
    closeActivePanel?.()
    closeActivePanel = null
    overlay.classList.remove('visible')
    dialog.classList.remove('visible')
    setTimeout(() => {
      overlay.remove()
      document.removeEventListener('keydown', handleEsc)
      releaseTrap?.()
      releaseTrap = null
      // ACL 变更后让底层文件列表同步有效权限 / 共享态（同 scloud:files-changed 约定）
      document.dispatchEvent(new CustomEvent('scloud:files-changed', { detail: { path: opts.node.path } }))
      opts.onClose?.()
    }, 200)
  }

  // ---- 数据加载 ----

  /** 当前打开的选择面板关闭函数（弹窗整体关闭时统一收起，释放其 window 级监听） */
  let closeActivePanel: (() => void) | null = null

  /** 添加授权区块的上下文：面板挂在 overlay 内（trapFocus 容器子树）、随内容滚动收起 */
  const addSectionCtx: AddSectionCtx = {
    overlay,
    scrollHost: content,
    setPanelCloser: (fn) => {
      closeActivePanel = fn
    },
  }

  /** 重绘代际号：并发重绘时只让最新一轮写 DOM（乱序响应不得覆盖新状态） */
  let reloadSeq = 0

  /**
   * 重新拉取 ACL 并整体重绘（授权/撤销后调用）。
   *
   * 保留滚动位置：每次调整权限都会触发重绘，不保留的话长授权列表
   * 会在操作后跳回顶部，连续调整时几乎无法使用。
   */
  const reload = async (): Promise<void> => {
    const mySeq = ++reloadSeq
    const scrollTop = content.scrollTop

    content.innerHTML = ''
    const loading = document.createElement('div')
    loading.className = 'perm-hint'
    loading.textContent = t('common.loading')
    content.appendChild(loading)

    let result: NodeAclResult
    try {
      result = await filesApi.acl.list(opts.node.path)
    } catch (e) {
      if (mySeq !== reloadSeq) return
      content.innerHTML = ''
      const err = document.createElement('div')
      err.className = 'perm-hint perm-hint-error'
      err.textContent = (e as { message?: string })?.message || t('perm.loadFailed')
      content.appendChild(err)
      return
    }
    if (mySeq !== reloadSeq) return

    content.innerHTML = ''
    content.appendChild(renderHeader(opts.node, result))
    // 添加入口在上、授权列表在下：先授予再核对，避免"看列表 → 往上找添加"的折返
    content.appendChild(renderAddSection(opts.node, reload, addSectionCtx))
    content.appendChild(renderGrantedSection(result, reload))
    content.scrollTop = scrollTop
  }

  void reload()

  document.body.appendChild(overlay)
  releaseTrap = trapFocus(overlay, { initialFocus: closeBtn })
  return overlay
}

// ============================================================
// 区块渲染
// ============================================================

/** 文件信息头：图标 + 名称 / 路径 / 我的有效权限（标签摘要）。 */
function renderHeader(node: FileNode, result: NodeAclResult): HTMLElement {
  const header = document.createElement('div')
  header.className = 'perm-head'

  const iconBox = document.createElement('div')
  iconBox.className = 'perm-head-icon'
  iconBox.appendChild(createFileIcon(node, 40))
  header.appendChild(iconBox)

  const info = document.createElement('div')
  info.className = 'perm-head-info'

  const name = document.createElement('div')
  name.className = 'perm-head-name'
  name.textContent = node.name
  name.title = node.name
  info.appendChild(name)

  const path = document.createElement('div')
  path.className = 'perm-head-path'
  path.textContent = result.path || node.path
  path.title = result.path || node.path
  info.appendChild(path)

  const effective = document.createElement('div')
  effective.className = 'perm-head-effective'
  const effectiveLabel = document.createElement('span')
  effectiveLabel.className = 'perm-head-effective-label'
  effectiveLabel.textContent = t('perm.effective')
  effective.appendChild(effectiveLabel)
  appendPermTags(effective, result.effective)
  info.appendChild(effective)

  header.appendChild(info)
  return header
}

/**
 * 已授权列表（表格：主体 | 可点选权限标签 | 撤销）。
 *
 * 每一行即时生效：点亮/熄灭标签直接 upsert，删除直接撤销。
 * 不做"批量保存"是因为权限位是单一 upsert 接口，逐项提交的语义更直观，
 * 也避免用户改了却忘记点保存。
 */
function renderGrantedSection(result: NodeAclResult, reload: () => Promise<void>): HTMLElement {
  const section = document.createElement('section')
  section.className = 'perm-block'

  const head = document.createElement('div')
  head.className = 'perm-block-head'

  const title = document.createElement('span')
  title.className = 'perm-block-title'
  title.textContent = t('perm.grantedTitle')
  head.appendChild(title)

  if (result.entries.length > 0) {
    const count = document.createElement('span')
    count.className = 'perm-block-count'
    count.textContent = String(result.entries.length)
    head.appendChild(count)
  }

  section.appendChild(head)

  if (result.entries.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'perm-empty'
    empty.appendChild(createIcon('group'))
    const text = document.createElement('div')
    text.textContent = t('perm.empty')
    empty.appendChild(text)
    section.appendChild(empty)
    return section
  }

  const table = document.createElement('div')
  table.className = 'perm-table'

  // 列头与数据行共用同一列模板（--perm-cols，见 _menu.css）
  const colhead = document.createElement('div')
  colhead.className = 'perm-colhead'
  const colSubject = document.createElement('span')
  colSubject.textContent = t('perm.colSubject')
  const colPermission = document.createElement('span')
  colPermission.textContent = t('perm.colPermission')
  colhead.append(colSubject, colPermission, document.createElement('span'))
  table.appendChild(colhead)

  for (const entry of result.entries) {
    table.appendChild(renderEntryRow(result.path, entry, reload))
  }

  section.appendChild(table)
  return section
}

/** 单条 ACL 条目行 */
function renderEntryRow(path: string, entry: AclEntry, reload: () => Promise<void>): HTMLElement {
  const row = document.createElement('div')
  row.className = 'perm-row'

  // ---- 主体标识 ----
  const subject = document.createElement('div')
  subject.className = 'perm-row-subject'

  const subjectIcon = createIcon(entry.isGroup ? 'group' : 'person')
  subjectIcon.classList.add('perm-row-icon')
  subject.appendChild(subjectIcon)

  const displayName = entry.name || `${t('perm.deletedSubject')} #${entry.id}`
  const subjectText = document.createElement('span')
  subjectText.className = 'perm-row-name'
  subjectText.textContent = displayName
  subjectText.title = displayName
  subject.appendChild(subjectText)

  const kind = document.createElement('span')
  kind.className = 'perm-tag'
  kind.textContent = entry.isGroup ? t('perm.typeGroup') : t('perm.typeUser')
  subject.appendChild(kind)

  if (!entry.exists) {
    const stale = document.createElement('span')
    stale.className = 'perm-row-stale'
    stale.textContent = t('perm.stale')
    subject.appendChild(stale)
  }

  row.appendChild(subject)

  // ---- 权限标签（点击即提交） ----
  const perms = document.createElement('div')
  perms.className = 'perm-row-perms'

  // 行内提交队列：点击只更新「期望掩码」，由队列串行提交。
  // 权限位是整掩码 upsert，若每次点击都并发提交，后一次会基于旧掩码覆盖
  // 前一次（丢改动）；队列把连续点击合并为最终状态，最多多提交一轮。
  let desired = entry.perm
  let inFlight = false

  const flush = async (): Promise<void> => {
    if (inFlight) return
    inFlight = true
    try {
      for (;;) {
        const target = desired
        if (entry.isGroup) await filesApi.acl.setGroup(path, entry.id, target)
        else await filesApi.acl.setUser(path, entry.id, target)
        if (desired === target) break
      }
      toast({ message: t('perm.updated') })
    } catch (e) {
      toast({ message: (e as { message?: string })?.message || t('perm.updateFailed'), type: 'error' })
    } finally {
      inFlight = false
    }
    // 以服务端为准重绘：成功落库；失败恢复真实状态（乐观更新可能已偏离）
    await reload()
  }

  for (const item of PERM_ITEMS) {
    const bit = Perm[item.key]
    perms.appendChild(
      renderPermChip(t(item.labelKey), (desired & bit) !== 0, (nextOn) => {
        desired = nextOn ? desired | bit : desired & ~bit
        void flush()
      }),
    )
  }
  row.appendChild(perms)

  // ---- 撤销 ----
  const removeBtn = createCompactIconBtn('delete', t('perm.revoke'), 26, 14)
  removeBtn.classList.add('perm-row-remove')
  removeBtn.addEventListener('click', async () => {
    const ok = await confirmDialog({
      title: t('perm.revoke'),
      content: t('perm.revokeConfirm', { name: displayName }),
    })
    if (!ok) return
    try {
      if (entry.isGroup) await filesApi.acl.removeGroup(path, entry.id)
      else await filesApi.acl.removeUser(path, entry.id)
      toast({ message: t('perm.revoked') })
      await reload()
    } catch (e) {
      toast({ message: (e as { message?: string })?.message || t('perm.revokeFailed'), type: 'error' })
    }
  })
  row.appendChild(removeBtn)

  return row
}

/**
 * 单个权限标签（可点选）。
 *
 * 点亮 = 已授予：点击立即翻转外观（乐观更新）并进入提交队列；
 * 服务端拒绝时由 reload 恢复真实状态，因此本地不做"提交成功才变"的等待态。
 */
export function renderPermChip(label: string, on: boolean, onToggle: (nextOn: boolean) => void): HTMLElement {
  const chip = document.createElement('button')
  chip.type = 'button'
  chip.className = 'perm-chip'
  chip.classList.toggle('is-on', on)
  chip.setAttribute('aria-pressed', on ? 'true' : 'false')
  chip.textContent = label

  chip.addEventListener('click', () => {
    const nextOn = !chip.classList.contains('is-on')
    chip.classList.toggle('is-on', nextOn)
    chip.setAttribute('aria-pressed', nextOn ? 'true' : 'false')
    onToggle(nextOn)
  })

  return chip
}

/** 添加授权区块的上下文：面板挂载点 / 滚动宿主 / 关闭函数登记 */
interface AddSectionCtx {
  /** 面板挂载点（必须落在 overlay 内 —— trapFocus 容器子树，Tab 循环才覆盖面板） */
  overlay: HTMLElement
  /** 滚动宿主：内容滚动时收起面板，避免锚点漂移后面板悬空 */
  scrollHost: HTMLElement
  /** 登记当前打开的面板关闭函数（弹窗整体关闭时统一清理其 window 级监听） */
  setPanelCloser: (fn: (() => void) | null) => void
}

/**
 * 添加授权区块：一个入口按钮，点击在其下方浮出「用户 / 用户组」选择面板。
 *
 * 选择面板与授权列表分离（参考群晖的添加入口，避免把搜索区常驻在弹窗里）：
 * - 用户走关键字检索（后端要求至少 2 个字符，作为用户枚举门槛）；
 * - 用户组直接列出全部（组数量有限且非敏感）；
 * - 点击主体即授予默认权限（只读）并收起面板 —— 与行内标签"点击即提交"
 *   同一交互哲学，不再另设"添加"确认按钮。
 */
function renderAddSection(node: FileNode, reload: () => Promise<void>, ctx: AddSectionCtx): HTMLElement {
  const section = document.createElement('section')
  section.className = 'perm-block perm-block-add'

  const head = document.createElement('div')
  head.className = 'perm-block-head'
  const title = document.createElement('span')
  title.className = 'perm-block-title'
  title.textContent = t('perm.addTitle')
  head.appendChild(title)
  section.appendChild(head)

  const addBtn = document.createElement('button')
  addBtn.type = 'button'
  addBtn.className = 'perm-add-btn'
  addBtn.appendChild(createIcon('person_add'))
  const addBtnLabel = document.createElement('span')
  addBtnLabel.textContent = t('perm.addSubject')
  addBtn.appendChild(addBtnLabel)
  section.appendChild(addBtn)

  /** 当前打开的面板关闭函数（null = 未打开）；按钮本身即开关 */
  let closePanel: (() => void) | null = null

  addBtn.addEventListener('click', () => {
    if (closePanel) {
      closePanel()
      return
    }
    addBtn.classList.add('is-open')
    closePanel = openPickerPanel({
      anchor: addBtn,
      node,
      ctx,
      onGranted: reload,
      onClosed: () => {
        closePanel = null
        addBtn.classList.remove('is-open')
        ctx.setPanelCloser(null)
      },
    })
    ctx.setPanelCloser(closePanel)
  })

  return section
}

/**
 * 「选择用户或用户组」浮层面板 — 锚定入口按钮展开，点主体即授予默认权限。
 *
 * 挂载在 overlay 内（trapFocus 容器的子树），Tab 循环覆盖面板、不会把焦点拉回；
 * 定位用 fixed（overlay 无 overflow 裁剪），下方空间不足时翻到按钮上方。
 * 关闭时机：再次点击入口 / 点击面板外 / Esc / 弹窗内容滚动 / 窗口尺寸变化。
 * Esc 在捕获阶段拦截并 stopPropagation —— 弹窗自身的 Esc 关闭在冒泡阶段，
 * 面板打开时按 Esc 只应收起面板。
 */
function openPickerPanel(opts: {
  anchor: HTMLElement
  node: FileNode
  ctx: AddSectionCtx
  onGranted: () => Promise<void>
  onClosed: () => void
}): () => void {
  const { anchor, node, ctx, onGranted, onClosed } = opts

  const panel = document.createElement('div')
  panel.className = 'perm-picker-panel'
  panel.setAttribute('role', 'dialog')
  panel.setAttribute('aria-label', t('perm.addSubject'))

  // ---- 主体类型切换 ----
  // 用 as 断言维持联合类型：TS 会把初始化字面量收窄为 'user'，而 grant / renderBody
  // 在定义点读到收窄类型后，`subjectType === 'group'` 会被判为"两侧类型无重叠"。
  let subjectType = 'user' as 'user' | 'group'

  const toggle = document.createElement('div')
  toggle.className = 'perm-type-toggle'

  const userTab = document.createElement('button')
  userTab.type = 'button'
  userTab.className = 'perm-type-btn is-active'
  userTab.textContent = t('perm.typeUser')

  const groupTab = document.createElement('button')
  groupTab.type = 'button'
  groupTab.className = 'perm-type-btn'
  groupTab.textContent = t('perm.typeGroup')

  toggle.append(userTab, groupTab)
  panel.appendChild(toggle)

  // ---- 选择区 ----
  const body = document.createElement('div')
  body.className = 'perm-picker-body'
  panel.appendChild(body)

  // ---- 底部提示 ----
  const hint = document.createElement('div')
  hint.className = 'perm-hint perm-hint-panel'
  hint.textContent = t('perm.addHint')
  panel.appendChild(hint)

  // ============================================================
  // 授予：点击主体即提交（默认只读）
  // ============================================================

  let granting = false

  const grant = async (p: AclPrincipal): Promise<void> => {
    if (granting) return
    granting = true
    panel.classList.add('is-busy')
    try {
      if (subjectType === 'group') await filesApi.acl.setGroup(node.path, p.id, DEFAULT_GRANT_PERM)
      else await filesApi.acl.setUser(node.path, p.id, DEFAULT_GRANT_PERM)
      toast({ message: t('perm.added') })
      close()
      await onGranted()
    } catch (e) {
      toast({ message: (e as { message?: string })?.message || t('perm.addFailed'), type: 'error' })
      granting = false
      panel.classList.remove('is-busy')
    }
  }

  // ============================================================
  // 选择区渲染
  // ============================================================

  /** 代际号：切换主体类型后，迟到的异步结果不得写入新的选择区 */
  let pickerSeq = 0

  const renderBody = async (): Promise<void> => {
    const mySeq = ++pickerSeq
    body.replaceChildren()
    userTab.classList.toggle('is-active', subjectType === 'user')
    groupTab.classList.toggle('is-active', subjectType === 'group')

    const results = document.createElement('div')
    results.className = 'perm-search-results'

    if (subjectType === 'user') {
      // 自绘搜索框：图标 + 原生 input
      const field = document.createElement('div')
      field.className = 'perm-input'
      field.appendChild(createIcon('search'))

      const input = document.createElement('input')
      input.type = 'text'
      input.className = 'perm-input-el'
      input.placeholder = t('perm.searchUserPlaceholder')
      input.setAttribute('autocomplete', 'off')
      input.spellcheck = false
      field.appendChild(input)

      const hintRow = document.createElement('div')
      hintRow.className = 'perm-hint'
      hintRow.textContent = t('perm.searchHint')
      results.appendChild(hintRow)

      body.append(field, results)
      requestAnimationFrame(() => input.focus())

      let timer: ReturnType<typeof setTimeout> | null = null
      let seq = 0

      input.addEventListener('input', () => {
        const keyword = input.value.trim()
        if (timer) clearTimeout(timer)
        timer = setTimeout(async () => {
          // 面板可能在防抖窗口内被关闭：容器已脱离文档时放弃这次检索
          if (!results.isConnected) return
          const mySearchSeq = ++seq
          results.replaceChildren()

          if (keyword.length < 2) {
            const row = document.createElement('div')
            row.className = 'perm-hint'
            row.textContent = t('perm.searchHint')
            results.appendChild(row)
            return
          }

          // 不写初始值:try 赋值、catch 直接 return,初始化永远读不到。
          let users: AclPrincipal[]
          try {
            users = await filesApi.acl.searchUsers(keyword)
          } catch {
            const row = document.createElement('div')
            row.className = 'perm-hint perm-hint-error'
            row.textContent = t('perm.searchFailed')
            results.appendChild(row)
            return
          }
          // 丢弃过期响应（输入快于响应的场景）
          if (mySearchSeq !== seq || !results.isConnected) return

          if (users.length === 0) {
            const row = document.createElement('div')
            row.className = 'perm-hint'
            row.textContent = t('perm.noResult')
            results.appendChild(row)
            return
          }

          for (const u of users) {
            results.appendChild(renderPrincipalItem(u, results, (p) => void grant(p)))
          }
        }, SEARCH_DEBOUNCE_MS)
      })
      return
    }

    // 用户组：直接列出全部（数量有限），点击即授权
    body.appendChild(results)
    // 不写初始值:try 赋值、catch 直接 return(下方分支)。
    let groups: AclPrincipal[]
    try {
      groups = await filesApi.acl.listGroups()
    } catch {
      if (mySeq !== pickerSeq) return
      const row = document.createElement('div')
      row.className = 'perm-hint perm-hint-error'
      row.textContent = t('perm.searchFailed')
      results.appendChild(row)
      return
    }
    if (mySeq !== pickerSeq) return

    if (groups.length === 0) {
      const row = document.createElement('div')
      row.className = 'perm-hint'
      row.textContent = t('perm.noGroup')
      results.appendChild(row)
      return
    }

    for (const g of groups) {
      results.appendChild(renderPrincipalItem(g, results, (p) => void grant(p)))
    }
  }

  // ---- 类型切换 ----
  userTab.addEventListener('click', () => {
    if (subjectType === 'user') return
    subjectType = 'user'
    void renderBody()
  })
  groupTab.addEventListener('click', () => {
    if (subjectType === 'group') return
    subjectType = 'group'
    void renderBody()
  })

  // ============================================================
  // 定位与关闭
  // ============================================================

  ctx.overlay.appendChild(panel)

  const rect = anchor.getBoundingClientRect()
  const width = panel.offsetWidth
  let left = rect.left
  if (left + width > window.innerWidth - 8) left = Math.max(8, window.innerWidth - width - 8)
  panel.style.left = `${left}px`
  panel.style.top = `${rect.bottom + 6}px`
  const height = panel.offsetHeight
  if (rect.bottom + 6 + height > window.innerHeight - 8) {
    panel.style.top = `${Math.max(8, rect.top - height - 6)}px`
  }

  let closed = false

  const close = (): void => {
    if (closed) return
    closed = true
    document.removeEventListener('mousedown', onDocDown, true)
    document.removeEventListener('keydown', onKey, true)
    ctx.scrollHost.removeEventListener('scroll', close)
    window.removeEventListener('resize', close)
    panel.remove()
    onClosed()
  }

  const onDocDown = (e: MouseEvent): void => {
    const target = e.target as Node
    // 点在面板内或入口按钮上不关闭（点按钮交给按钮自身的 toggle 语义处理）
    if (!panel.contains(target) && !anchor.contains(target)) close()
  }

  const onKey = (e: KeyboardEvent): void => {
    if (e.key !== 'Escape') return
    // 捕获阶段先于弹窗自身的 Esc（冒泡阶段）：只收起面板，不关闭整个弹窗
    e.stopPropagation()
    close()
  }

  document.addEventListener('mousedown', onDocDown, true)
  document.addEventListener('keydown', onKey, true)
  ctx.scrollHost.addEventListener('scroll', close, { passive: true })
  window.addEventListener('resize', close)

  void renderBody()
  return close
}



// ============================================================
// 辅助函数
// ============================================================

/**
 * 选择区里的单个主体项（用户搜索命中 / 用户组列表共用）。
 * 点击选中：同一容器内单选（is-picked），并把主体交给调用方。
 */
function renderPrincipalItem(
  p: AclPrincipal,
  container: HTMLElement,
  onPick: (p: AclPrincipal) => void,
): HTMLElement {
  const label = p.nickname ? `${p.nickname} (${p.name})` : p.name
  const item = document.createElement('button')
  item.type = 'button'
  item.className = 'perm-search-item'
  item.textContent = label
  item.title = label
  item.addEventListener('click', () => {
    for (const el of Array.from(container.querySelectorAll('.perm-search-item'))) {
      el.classList.remove('is-picked')
    }
    item.classList.add('is-picked')
    onPick(p)
  })
  return item
}

/**
 * 把权限掩码渲染为一组只读标签（有效权限摘要）。
 * 0 → "无"；出现 PERM_ITEMS 之外的位（后端新增权限位而前端未同步）时
 * 以 `?N` 标注，避免"看着像全权限其实还有隐藏位"的误判。
 */
function appendPermTags(container: HTMLElement, perm: number): void {
  let any = false

  for (const item of PERM_ITEMS) {
    if ((perm & Perm[item.key]) === 0) continue
    any = true
    const tag = document.createElement('span')
    tag.className = 'perm-tag is-on'
    tag.textContent = t(item.labelKey)
    container.appendChild(tag)
  }

  const unknownBits = perm & ~KNOWN_PERM_MASK
  if (unknownBits !== 0) {
    any = true
    const unknown = document.createElement('span')
    unknown.className = 'perm-tag is-unknown'
    unknown.textContent = `?${unknownBits}`
    container.appendChild(unknown)
  }

  if (!any) {
    const none = document.createElement('span')
    none.className = 'perm-tag'
    none.textContent = t('perm.none')
    container.appendChild(none)
  }
}
