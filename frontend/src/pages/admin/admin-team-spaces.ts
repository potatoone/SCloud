/**
 * 管理后台 — 团队空间管理
 *
 * 结构：工具栏（创建团队空间）→ 团队空间行列表；成员管理走对话框
 * （成员列表服务端分页 + 关键词搜索，避免 >500 用户时丢失成员）。
 *
 * 与「用户组」的分工：用户组是权限授予载体（组级 ACL），团队空间是管理员
 * 可创建/命名的协作单元。两者成员管理范式一致（分页 + 防抖搜索）。
 */
import { adminButton, adminTextField, adminSelect, adminLoading, adminConfirmDialog, adminDialog } from './admin-widgets'
import { adminApi, type TeamSpace, type TeamSpaceMember, type AdminUser } from '@/lib/api/admin'
import { createIcon } from '@/components/md'
import { createEmptyState, toast } from '@/components/ui'
import { errMessage, formatDate, formatSize } from '@/lib/utils'
import { router } from '@/core/router'
import { PERM_ITEMS, renderPermChip } from '@/components/file/file-permission-dialog'
import { Perm } from '@/types/permission'
import {
  adminPage,
  adminToolbar,
  adminList,
  adminRow,
  adminDialogBody,
  adminDialogFoot,
  createPagination,
  refreshPage,
  adminTextFieldValue,
} from './admin-common'
import { t } from '@/stores/i18n-store'

export async function renderTeamSpaces(container: HTMLElement): Promise<void> {
  container.appendChild(adminLoading())

  const page = adminPage()

  // 工具栏
  const toolbar = adminToolbar()
  const createBtn = adminButton('filled', t('admin.createTeamSpace'), 'add')
  createBtn.addEventListener('click', () => void showTeamSpaceForm())
  toolbar.appendChild(createBtn)
  page.appendChild(toolbar)

  try {
    const spaces = await adminApi.listTeamSpaces()
    container.innerHTML = ''

    if (spaces.length === 0) {
      page.appendChild(createEmptyState(t('admin.noTeamSpaces'), 'folder_shared'))
      container.appendChild(page)
      return
    }

    const list = adminList()
    for (const space of spaces) {
      list.appendChild(createSpaceRow(space))
    }
    page.appendChild(list)

    container.appendChild(page)
  } catch {
    container.innerHTML = ''
    page.appendChild(createEmptyState(t('admin.loadFailed'), 'error_outline'))
    container.appendChild(page)
  }
}

function createSpaceRow(space: TeamSpace): HTMLElement {
  const row = adminRow()

  const main = document.createElement('div')
  main.className = 'admin-row__main'

  const title = document.createElement('div')
  title.className = 'admin-row__title'
  // 图标纯展示：空串或未映射的名字由 createIcon 兜底（留空），不影响列表渲染。
  const spaceIcon = createIcon(space.icon || DEFAULT_TEAM_SPACE_ICON)
  spaceIcon.classList.add('admin-icon-inline')
  title.appendChild(spaceIcon)
  const name = document.createElement('span')
  name.textContent = space.name
  title.appendChild(name)
  main.appendChild(title)

  // 描述：为空时回退到「无描述」，避免出现空白行
  const desc = document.createElement('div')
  desc.className = 'admin-text-meta'
  desc.textContent = space.description || t('admin.noDesc')
  main.appendChild(desc)

  // 根目录:成员访问权的落点。改名不改目录,故必须显示出来 ——
  // 否则管理员改完名会以为目录也跟着变了。
  if (space.rootPath) {
    const pathMeta = document.createElement('div')
    pathMeta.className = 'admin-text-meta'
    pathMeta.textContent = t('admin.teamSpaceRoot', { path: space.rootPath })
    pathMeta.title = space.rootPath
    main.appendChild(pathMeta)
  }

  const meta = document.createElement('div')
  meta.className = 'admin-text-meta'
  meta.textContent = t('admin.teamSpaceStats', {
    count: space.memberCount ?? 0,
    usage: formatSize(space.usageBytes ?? 0),
  })
  main.appendChild(meta)

  const created = document.createElement('div')
  created.className = 'admin-text-meta'
  created.textContent = t('admin.teamSpaceMeta', { createdAt: formatDate(space.createdAt) })
  main.appendChild(created)

  row.appendChild(main)

  const actions = document.createElement('div')
  actions.className = 'admin-row__actions'

  // 有目录才能打开:旧数据(未回填 rootPath)不显示入口。
  if (space.rootPath) {
    const openBtn = adminButton('text', t('admin.teamSpaceOpen'), 'folder_open')
    openBtn.addEventListener('click', () => router.navigate(`/files${space.rootPath}`))
    actions.appendChild(openBtn)
  }

  const memberBtn = adminButton('text', t('admin.memberManagement'), 'people')
  memberBtn.addEventListener('click', () => showSpaceMembersDialog(space))
  actions.appendChild(memberBtn)

  const editBtn = adminButton('text', t('admin.edit'), 'edit')
  editBtn.addEventListener('click', () => void showTeamSpaceForm(space))
  actions.appendChild(editBtn)

  const deleteBtn = adminButton('text', t('admin.delete'), 'delete')
  deleteBtn.classList.add('admin-btn-danger')
  deleteBtn.addEventListener('click', async () => {
    const confirmed = await adminConfirmDialog({
      title: t('admin.deleteTeamSpaceTitle'),
      content: t('admin.confirmDeleteTeamSpace', { name: space.name }),
    })
    if (!confirmed) return
    try {
      await adminApi.deleteTeamSpace(space.id)
      toast({ message: t('admin.deleteSuccess') })
      refreshPage()
    } catch {
      toast({ message: t('admin.deleteFailed'), type: 'error' })
    }
  })
  actions.appendChild(deleteBtn)

  row.appendChild(actions)
  return row
}

/** 默认图标：空串或未知名称时的兜底（folder_shared 在 ICON_MAP 里已映射）。 */
const DEFAULT_TEAM_SPACE_ICON = 'folder_shared'

/**
 * 图标预设。全部取自 `components/md.ts` 的 ICON_MAP —— 未映射的名字 createIcon 会渲染成
 * 空白，所以这里不能随手写 Remix 短名。要加新图标，先在 ICON_MAP 补映射再进这个数组。
 */
const TEAM_SPACE_ICONS = [
  'folder_shared',
  'folder',
  'group_work',
  'people',
  'group',
  'dashboard',
  'storage',
  'cloud',
  'apps',
  'article',
  'table_chart',
  'slideshow',
] as const

type TeamSpaceIcon = (typeof TEAM_SPACE_ICONS)[number]

/** 判断某个字符串是否在预设集合内（用于把历史/脏数据回落到默认图标）。 */
function isTeamSpaceIcon(v: string): v is TeamSpaceIcon {
  return (TEAM_SPACE_ICONS as readonly string[]).includes(v)
}

/**
 * 图标选择器：预设宫格 + 选中态描边。
 *
 * 交互与主题面板的色板宫格同范式（role=radio / aria-checked / .active），但样式独立收在
 * `.admin-icon-*` 下，避免把面板样式耦合进后台页。
 */
function createTeamSpaceIconPicker(initial: string): { el: HTMLElement; value: () => string } {
  let selected: TeamSpaceIcon = isTeamSpaceIcon(initial) ? initial : DEFAULT_TEAM_SPACE_ICON

  const wrap = document.createElement('div')
  wrap.className = 'admin-icon-picker'

  const label = document.createElement('div')
  label.className = 'admin-text-meta'
  label.textContent = t('admin.teamSpaceIconLabel')
  wrap.appendChild(label)

  const grid = document.createElement('div')
  grid.className = 'admin-icon-grid'
  grid.setAttribute('role', 'radiogroup')
  grid.setAttribute('aria-label', t('admin.teamSpaceIconLabel'))
  wrap.appendChild(grid)

  const buttons: HTMLButtonElement[] = []
  const sync = (): void => {
    for (const btn of buttons) {
      const on = btn.dataset.icon === selected
      btn.classList.toggle('active', on)
      btn.setAttribute('aria-checked', String(on))
    }
  }

  for (const name of TEAM_SPACE_ICONS) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'admin-icon-option'
    btn.dataset.icon = name
    btn.setAttribute('role', 'radio')
    btn.title = name
    btn.appendChild(createIcon(name))
    btn.addEventListener('click', () => {
      selected = name
      sync()
    })
    buttons.push(btn)
    grid.appendChild(btn)
  }
  sync()

  return { el: wrap, value: () => selected }
}

/**
 * 创建 / 编辑团队空间对话框。
 * 传 existing 为编辑，否则为创建。名称+描述+图标三字段，故不用单字段的
 * adminInputDialog，改用 adminDialog + adminTextField 自建表单。
 */
async function showTeamSpaceForm(existing?: TeamSpace): Promise<void> {
  const content = adminDialogBody()

  // value 走选项注入（md-outlined-text-field 的 value 属性即初始值），
  // 与 admin-shares 的筛选框回填同一路径；事后赋 .value 在自定义元素上不可靠。
  const nameField = adminTextField({
    label: t('admin.teamSpaceNameLabel'),
    placeholder: t('admin.teamSpaceNamePlaceholder'),
    value: existing?.name ?? '',
  })
  content.appendChild(nameField)

  const descField = adminTextField({
    label: t('admin.teamSpaceDescLabel'),
    placeholder: t('admin.teamSpaceDescPlaceholder'),
    value: existing?.description ?? '',
  })
  content.appendChild(descField)

  // 图标：纯展示字段，预设宫格选择；未选过则默认 folder_shared。
  const iconPicker = createTeamSpaceIconPicker(existing?.icon ?? '')
  content.appendChild(iconPicker.el)

  // 语义提示:创建会在共享空间下落目录、成员自动获权;改名不会移动目录。
  // 这两点是管理员最容易误解的地方(改完名以为目录也变了)。
  const hint = document.createElement('div')
  hint.className = 'admin-text-meta'
  hint.textContent = existing ? t('admin.teamSpaceRenameHint') : t('admin.teamSpaceCreateHint')
  content.appendChild(hint)

  const cancelBtn = adminButton('text', t('admin.close'))
  const confirmBtn = adminButton('filled', existing ? t('admin.save') : t('admin.create'))

  const foot = adminDialogFoot(cancelBtn, confirmBtn)

  const dialog = adminDialog({
    title: existing ? t('admin.editTeamSpaceTitle') : t('admin.createTeamSpaceTitle'),
    content,
    actions: foot,
  })
  cancelBtn.addEventListener('click', () => dialog.close())
  confirmBtn.addEventListener('click', async () => {
    const name = adminTextFieldValue(nameField)
    const description = adminTextFieldValue(descField)
    const icon = iconPicker.value()
    if (!name) {
      toast({ message: t('admin.teamSpaceNameRequired'), type: 'warning' })
      return
    }
    try {
      if (existing) {
        await adminApi.updateTeamSpace(existing.id, { name, description, icon })
        toast({ message: t('admin.saveSuccess') })
      } else {
        await adminApi.createTeamSpace({ name, description, icon })
        toast({ message: t('admin.createSuccess') })
      }
      dialog.close()
      refreshPage()
    } catch (e) {
      toast({ message: errMessage(e, t('admin.createFailed')), type: 'error' })
    }
  })
  dialog.show()
}

/** 成员管理对话框 */
async function showSpaceMembersDialog(space: TeamSpace): Promise<void> {
  // 添加成员用的候选用户列表（下拉选择；成员列表本身走分页接口）
  let userList: AdminUser[] = []
  try {
    const result = await adminApi.listUsers(1, 500)
    userList = result.items
  } catch {
    // 忽略
  }

  const content = adminDialogBody(true)

  // ---- 添加成员 ----
  const addRow = adminToolbar()

  const select = adminSelect({
    label: t('admin.selectUser'),
    options: [
      { value: '', label: t('admin.selectUser') },
      ...userList.map((u) => ({
        value: u.id,
        label: `${u.nickname || u.username} (${u.username})`,
      })),
    ],
  })
  select.classList.add('admin-toolbar__grow')
  addRow.appendChild(select)

  // 成员管理说明:加人=授予空间根目录 ACL(读写上传下载),移除=回收该 ACL。
  // 把这层含义写在界面上,否则"成员"看起来只是一份通讯录。
  const aclHint = document.createElement('div')
  aclHint.className = 'admin-text-meta'
  aclHint.textContent = t('admin.teamSpaceAclHint')
  content.appendChild(aclHint)

  const addBtn = adminButton('filled', t('admin.add'), 'person_add')
  addBtn.addEventListener('click', async () => {
    const userId = select.value || ''
    if (!userId) {
      toast({ message: t('admin.pleaseSelectUser'), type: 'warning' })
      return
    }
    try {
      await adminApi.addUserToTeamSpace(space.id, userId)
      toast({ message: t('admin.addSuccess') })
      select.value = ''
      page = 1
      await loadMembers()
    } catch (e) {
      toast({ message: errMessage(e, t('admin.addFailed')), type: 'error' })
    }
  })
  addRow.appendChild(addBtn)
  content.appendChild(addRow)

  // ---- 成员列表（服务端分页 + 关键词搜索） ----
  const listTitle = document.createElement('div')
  listTitle.className = 'admin-text-title'
  listTitle.textContent = t('admin.currentMembers')
  content.appendChild(listTitle)

  const searchInput = adminTextField({
    label: t('admin.searchMembers'),
    placeholder: t('admin.searchMembers'),
  })
  content.appendChild(searchInput)

  const membersWrap = document.createElement('div')
  membersWrap.className = 'admin-list'
  content.appendChild(membersWrap)

  const paginationWrap = document.createElement('div')
  content.appendChild(paginationWrap)

  const PAGE_SIZE = 50
  let page = 1
  let keyword = ''
  // 请求序号：翻页/搜索期间的新触发让旧响应失效。
  // 不能用「重入锁 + 过期丢弃」的组合 —— 在途期间 paginationWrap 里的旧按钮仍可点，
  // 被锁静默丢弃的那次没有对应请求，page 已前进但界面永久停在 loading。
  let membersSeq = 0

  async function loadMembers(): Promise<void> {
    const seq = ++membersSeq
    membersWrap.innerHTML = ''
    membersWrap.appendChild(adminLoading())
    // 在途期间也清空旧分页，杜绝"点击已发生、请求却没发出"的越界点击
    paginationWrap.innerHTML = ''
    try {
      const result = await adminApi.listTeamSpaceMembers(space.id, page, PAGE_SIZE, keyword)
      // 丢弃过期响应（快速翻页 / 连续搜索）
      if (seq !== membersSeq) return

      membersWrap.innerHTML = ''
      paginationWrap.innerHTML = ''

      if (result.items.length === 0) {
        membersWrap.appendChild(createEmptyState(t('admin.noMembers'), 'person_off'))
      } else {
        for (const member of result.items) {
          membersWrap.appendChild(createMemberRow(member))
        }
      }

      const totalPages = Math.max(1, Math.ceil(result.total / PAGE_SIZE))
      if (totalPages > 1) {
        paginationWrap.appendChild(createPagination(page, totalPages, (p) => {
          page = p
          void loadMembers()
        }))
      }
    } catch {
      if (seq !== membersSeq) return
      membersWrap.innerHTML = ''
      membersWrap.appendChild(createEmptyState(t('admin.loadFailed'), 'error_outline'))
    }
  }

  function createMemberRow(member: TeamSpaceMember): HTMLElement {
    const row = adminRow()

    const name = document.createElement('span')
    name.className = 'admin-rank__name'
    name.textContent = `${member.nickname || member.username} (${member.username})`
    row.appendChild(name)

    // ---- 权限标签（点击即提交，与文件权限对话框同一交互与实现） ----
    const perms = document.createElement('div')
    perms.className = 'perm-row-perms'

    // 行内提交队列：点击只改「期望掩码」，由队列串行提交。权限位是整掩码 upsert，
    // 连续点击若并发提交，后一次会基于旧掩码覆盖前一次（丢改动）。
    let desired = member.perm
    let inFlight = false

    const flush = async (): Promise<void> => {
      if (inFlight) return
      inFlight = true
      try {
        for (;;) {
          const target = desired
          await adminApi.updateTeamSpaceMemberPerm(space.id, member.id, target)
          if (desired === target) break
        }
        toast({ message: t('admin.teamSpacePermUpdated') })
      } catch (e) {
        toast({ message: errMessage(e, t('admin.teamSpacePermUpdateFailed')), type: 'error' })
      } finally {
        inFlight = false
      }
      // 以服务端为准重绘：成功落库；失败恢复真实状态（乐观更新可能已偏离）
      await loadMembers()
    }

    for (const item of PERM_ITEMS) {
      const bit = Perm[item.key]
      perms.appendChild(
        renderPermChip(t(item.labelKey), (desired & bit) !== 0, (nextOn) => {
          const next = nextOn ? desired | bit : desired & ~bit
          // 后端拒绝 0 权限（成员至少留一项；完全收回请移除成员）。
          // 这里先拦一道，避免把 400 当成"权限更新失败"，也顺手恢复标签外观。
          if (next === 0) {
            toast({ message: t('admin.teamSpacePermRequired'), type: 'warning' })
            void loadMembers()
            return
          }
          desired = next
          void flush()
        }),
      )
    }
    row.appendChild(perms)

    const removeBtn = adminButton('text', t('admin.remove'), 'clear')
    removeBtn.classList.add('admin-btn-danger')
    removeBtn.addEventListener('click', async () => {
      try {
        await adminApi.removeUserFromTeamSpace(space.id, member.id)
        toast({ message: t('admin.removed') })
        await loadMembers()
      } catch {
        toast({ message: t('admin.removeFailed'), type: 'error' })
      }
    })
    row.appendChild(removeBtn)

    return row
  }

  // 搜索防抖
  let searchTimer: number | null = null
  searchInput.addEventListener('input', () => {
    if (searchTimer) clearTimeout(searchTimer)
    searchTimer = window.setTimeout(() => {
      keyword = adminTextFieldValue(searchInput)
      page = 1
      void loadMembers()
    }, 300)
  })

  const closeBtn = adminButton('text', t('admin.close'))
  const foot = adminDialogFoot(closeBtn)

  const dialog = adminDialog({
    title: t('admin.memberMgmtTitle', { name: space.name }),
    content,
    actions: foot,
  })
  closeBtn.addEventListener('click', () => dialog.close())
  dialog.show()

  void loadMembers()
}
