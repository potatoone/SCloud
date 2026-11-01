/**
 * 管理后台 — 用户组管理
 *
 * 结构：工具栏（新建组）→ 用户组行列表；成员管理走对话框
 * （成员列表服务端分页 + 关键词搜索，避免 >500 用户时丢失成员）。
 */
import { adminButton, adminTextField, adminSelect, adminLoading, adminConfirmDialog, adminInputDialog, adminDialog } from './admin-widgets'
import { adminApi, type Group, type AdminUser } from '@/lib/api/admin'
import { createEmptyState, toast } from '@/components/ui'
import { errMessage, formatDate } from '@/lib/utils'
import {
  adminPage,
  adminToolbar,
  adminList,
  adminRow,
  adminDialogBody,
  adminDialogFoot,
  createPagination,
  refreshPage,
} from './admin-common'
import { t } from '@/stores/i18n-store'

export async function renderGroups(container: HTMLElement): Promise<void> {
  container.appendChild(adminLoading())

  const page = adminPage()

  // 工具栏
  const toolbar = adminToolbar()
  const createBtn = adminButton('filled', t('admin.createGroup'), 'add')
  createBtn.addEventListener('click', async () => {
    const name = await adminInputDialog({
      title: t('admin.createGroupTitle'),
      label: t('admin.groupNameLabel'),
      placeholder: t('admin.groupNamePlaceholder'),
      confirmText: t('admin.create'),
    })
    if (!name) return
    try {
      await adminApi.createGroup({ name })
      toast({ message: t('admin.createSuccess') })
      refreshPage()
    } catch (e) {
      toast({ message: errMessage(e, t('admin.createFailed')), type: 'error' })
    }
  })
  toolbar.appendChild(createBtn)
  page.appendChild(toolbar)

  try {
    const groups = await adminApi.listGroups()
    container.innerHTML = ''

    if (groups.length === 0) {
      page.appendChild(createEmptyState(t('admin.noGroups'), 'group'))
      container.appendChild(page)
      return
    }

    const list = adminList()
    for (const group of groups) {
      list.appendChild(createGroupRow(group))
    }
    page.appendChild(list)

    container.appendChild(page)
  } catch {
    container.innerHTML = ''
    page.appendChild(createEmptyState(t('admin.loadFailed'), 'error_outline'))
    container.appendChild(page)
  }
}

function createGroupRow(group: Group): HTMLElement {
  const row = adminRow()

  const main = document.createElement('div')
  main.className = 'admin-row__main'

  const title = document.createElement('div')
  title.className = 'admin-row__title'
  const name = document.createElement('span')
  name.textContent = group.name
  title.appendChild(name)
  main.appendChild(title)

  const meta = document.createElement('div')
  meta.className = 'admin-text-meta'
  meta.textContent = t('admin.groupMeta', { createdAt: formatDate(group.createdAt) })
  main.appendChild(meta)

  row.appendChild(main)

  const actions = document.createElement('div')
  actions.className = 'admin-row__actions'

  const memberBtn = adminButton('text', t('admin.memberManagement'), 'people')
  memberBtn.addEventListener('click', () => showGroupMembersDialog(group))
  actions.appendChild(memberBtn)

  const deleteBtn = adminButton('text', t('admin.delete'), 'delete')
  deleteBtn.classList.add('admin-btn-danger')
  deleteBtn.addEventListener('click', async () => {
    const confirmed = await adminConfirmDialog({
      title: t('admin.deleteGroupTitle'),
      content: t('admin.confirmDeleteGroup', { name: group.name }),
    })
    if (!confirmed) return
    try {
      await adminApi.deleteGroup(group.id)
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

/** 成员管理对话框 */
async function showGroupMembersDialog(group: Group): Promise<void> {
  // 添加成员用的候选用户列表（下拉选择；成员列表本身走分页接口）
  let userList: AdminUser[] = []
  try {
    const result = await adminApi.listUsers(1, 500)
    userList = result.items
  } catch {
    // 忽略
  }

  // 内容区滚动由 admin-dialog__body--scroll 统一提供
  const content = adminDialogBody(true)

  // ---- 添加成员 ----
  const addRow = adminToolbar()

  const select = adminSelect({
    label: t('admin.selectUser'),
    options: [
      // 空值占位项：未选择时字段显示提示语而不是第一个用户
      { value: '', label: t('admin.selectUser') },
      ...userList.map((u) => ({
        value: u.id,
        label: `${u.nickname || u.username} (${u.username})`,
      })),
    ],
  })
  select.classList.add('admin-toolbar__grow')

  addRow.appendChild(select)

  const addBtn = adminButton('filled', t('admin.add'), 'person_add')
  addBtn.addEventListener('click', async () => {
    const userId = select.value || ''
    if (!userId) {
      toast({ message: t('admin.pleaseSelectUser'), type: 'warning' })
      return
    }
    try {
      await adminApi.addUserToGroup(group.id, userId)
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
      const result = await adminApi.listGroupMembers(group.id, page, PAGE_SIZE, keyword)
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

  function createMemberRow(member: AdminUser): HTMLElement {
    const row = adminRow()

    const name = document.createElement('span')
    name.className = 'admin-rank__name'
    name.textContent = `${member.nickname || member.username} (${member.username})`
    row.appendChild(name)

    const removeBtn = adminButton('text', t('admin.remove'), 'clear')
    removeBtn.classList.add('admin-btn-danger')
    removeBtn.addEventListener('click', async () => {
      try {
        await adminApi.removeUserFromGroup(group.id, member.id)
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
      keyword = searchInput.value?.trim() || ''
      page = 1
      void loadMembers()
    }, 300)
  })

  const closeBtn = adminButton('text', t('admin.close'))
  const foot = adminDialogFoot(closeBtn)

  const dialog = adminDialog({
    title: t('admin.memberMgmtTitle', { name: group.name }),
    content,
    actions: foot,
  })
  closeBtn.addEventListener('click', () => dialog.close())
  dialog.show()

  void loadMembers()
}
