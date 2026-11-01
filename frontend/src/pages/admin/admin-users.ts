/**
 * 管理后台 — 用户管理
 *
 * 结构：筛选工具栏（关键字 / 状态 / 角色 / 注册日期区间 + 总数 / 分页）
 *      → 列头 + 用户数据表。
 *
 * 行是七列对齐的数据行（adminDataRow），不是卡片行：
 *   用户 | 邮箱 | 角色 | 状态 | 配额用量 | 最近登录 | 操作
 *
 * 为什么改成列对齐：此前每行的元信息是一串拼接文本
 * （"用户名: x · 邮箱: y · 配额: 1.2GB/10GB · 创建: ..."），同一字段在不同行里
 * 落在不同水平位置，纵向没法比较；而"配额用量"这个管理员最需要被扫到的数字
 * 被埋进散文里。列对齐后同一字段恒在同一列，扫一列即得一项分布。
 */
import { createCompactIconBtn } from '@/components/md'
import { adminButton, adminTextField, adminSelect, adminLoading, adminConfirmDialog, adminInputDialog } from './admin-widgets'
import { createDateField } from '@/components/date-picker'
import { adminApi, type AdminUser, type AdminUserListFilter } from '@/lib/api/admin'
import { createEmptyState, toast } from '@/components/ui'
import { formatSize, formatDate, formatRelativeTime } from '@/lib/utils'
import {
  adminPage,
  adminToolbar,
  adminToolbarMeta,
  adminDataTable,
  adminColHead,
  adminDataRow,
  adminCell,
  adminCellPair,
  adminChip,
  adminProgress,
  narrowSelectValue,
  createPagination,
  refreshPage,
  type AdminTone,
} from './admin-common'
import { t, i18n } from '@/stores/i18n-store'
import { authStore } from '@/stores/auth-store'

/** 列模板：列头与数据行必须挂同一个，改这里即同时改两处 */
const USER_COLS = 'admin-cols--user'

// 筛选条件放模块级：在筛选结果里翻页、切到别的页面再回来，条件不丢。
let userSearchKeyword = ''
let userStatusFilter: '' | 'active' | 'disabled' = ''
let userRoleFilter: '' | 'admin' | 'user' = ''
let userFrozenFilter: '' | 'all' | 'frozen' = ''
let userCreatedFrom = ''
let userCreatedTo = ''
let userPage = 1
const userPageSize = 20

export async function renderUsers(container: HTMLElement): Promise<void> {
  container.appendChild(adminLoading())

  // ---- 筛选工具栏 ----
  const toolbar = adminToolbar()

  const keywordField = adminTextField({
    label: t('admin.searchUserLabel'),
    value: userSearchKeyword,
    placeholder: t('admin.searchUserPlaceholder'),
  })

  // 下拉与日期一律定宽：让工具栏在窗口宽度变化时保持一种稳定的换行方式，
  // 而不是每次都以不同比例伸缩（.admin-toolbar__narrow）。
  const statusSelect = adminSelect({
    label: t('admin.colStatus'),
    value: userStatusFilter,
    options: [
      { value: '', label: t('admin.filterAll') },
      { value: 'active', label: t('admin.statusActive') },
      { value: 'disabled', label: t('admin.disabledBadge') },
    ],
  })
  statusSelect.classList.add('admin-toolbar__narrow')

  const roleSelect = adminSelect({
    label: t('admin.colRole'),
    value: userRoleFilter,
    options: [
      { value: '', label: t('admin.filterAll') },
      { value: 'admin', label: t('admin.adminBadge') },
      { value: 'user', label: t('admin.roleUser') },
    ],
  })
  roleSelect.classList.add('admin-toolbar__narrow')

  // 冻结(软删除)筛选:默认仅正常(隐藏冻结),可切换为含冻结 / 仅冻结。
  const frozenSelect = adminSelect({
    label: t('admin.colStatus'),
    value: userFrozenFilter,
    options: [
      { value: '', label: t('admin.frozenFilterActive') },
      { value: 'all', label: t('admin.frozenFilterAll') },
      { value: 'frozen', label: t('admin.frozenFilterOnly') },
    ],
  })
  frozenSelect.classList.add('admin-toolbar__narrow')

  // 日期用自绘的日历浮层（见 components/date-picker.ts），不是原生
  // <input type="date"> —— 后者外观由浏览器决定，与 MD3 主题无关。
  // onChange 里引用后文定义的 applyFilter 是安全的：回调在用户交互时才执行，
  // 此时 applyFilter 已初始化（字段本身要参与构造，二者天然互相引用）。
  const createdFrom = createDateField({
    label: t('admin.filterCreatedFrom'),
    value: userCreatedFrom,
    onChange: () => applyFilter(),
  })
  createdFrom.el.classList.add('admin-toolbar__narrow')

  const createdTo = createDateField({
    label: t('admin.filterCreatedTo'),
    value: userCreatedTo,
    onChange: () => applyFilter(),
  })
  createdTo.el.classList.add('admin-toolbar__narrow')

  /** 读取筛选栏当前值并重新查询（回到第 1 页 —— 筛选变了页码必须重置） */
  const applyFilter = (): void => {
    const from = createdFrom.getValue()
    const to = createdTo.getValue()
    // 前端先拦一道：区间反了后端会返回空集，看起来像"这个时间段没有用户"，
    // 而实际是条件写错了。日历是两次独立选择，不会替我们校验跨字段关系。
    if (from && to && from > to) {
      toast({ message: t('admin.filterRangeInvalid'), type: 'error' })
      return
    }
    userSearchKeyword = keywordField.value || ''
    userStatusFilter = narrowSelectValue(statusSelect.value, ['active', 'disabled'] as const)
    userRoleFilter = narrowSelectValue(roleSelect.value, ['admin', 'user'] as const)
    userFrozenFilter = narrowSelectValue(frozenSelect.value, ['all', 'frozen'] as const)
    userCreatedFrom = from
    userCreatedTo = to
    userPage = 1
    refreshPage()
  }

  // 下拉与日期都是"选完即生效"：要求再点一次查询才生效会让人以为筛选坏了
  statusSelect.addEventListener('change', applyFilter)
  roleSelect.addEventListener('change', applyFilter)
  frozenSelect.addEventListener('change', applyFilter)

  // 关键字需要显式提交：输入过程中逐字符查询既浪费请求，也会让列表抖动。
  // 日期字段自带键盘入口（Enter / 空格 / ↓ 打开日历），不在此列。
  keywordField.addEventListener('keydown', (e: KeyboardEvent) => {
    if (e.key === 'Enter') applyFilter()
  })

  const searchBtn = adminButton('filled', t('common.search'), 'search')
  searchBtn.addEventListener('click', applyFilter)

  const hasFilter = Boolean(
    userSearchKeyword || userStatusFilter || userRoleFilter || userCreatedFrom || userCreatedTo,
  )
  const resetBtn = adminButton('text', t('admin.reset'), 'clear')
  resetBtn.addEventListener('click', () => {
    userSearchKeyword = ''
    userStatusFilter = ''
    userRoleFilter = ''
    userFrozenFilter = ''
    userCreatedFrom = ''
    userCreatedTo = ''
    userPage = 1
    refreshPage()
  })

  toolbar.append(keywordField, statusSelect, roleSelect, createdFrom.el, createdTo.el, searchBtn, resetBtn)

  const page = adminPage()
  page.appendChild(toolbar)

  try {
    // 空串表示"不筛选"，转成 undefined 让请求层丢弃该参数
    const filter: AdminUserListFilter = {
      q: userSearchKeyword || undefined,
      status: userStatusFilter || undefined,
      role: userRoleFilter || undefined,
      frozen: userFrozenFilter || undefined,
      createdFrom: userCreatedFrom || undefined,
      createdTo: userCreatedTo || undefined,
    }
    const result = await adminApi.listUsers(userPage, userPageSize, filter)
    container.innerHTML = ''

    if (result.items.length === 0) {
      // 有筛选条件时空结果不是"没有用户"——是"没有匹配的用户"，两者提示不同
      page.appendChild(hasFilter
        ? createEmptyState(t('admin.noMatchUsers'), 'search_off')
        : createEmptyState(t('admin.noUsers'), 'person_off'))
      container.appendChild(page)
      return
    }

    // ---- 数据表 ----
    const table = adminDataTable()
    table.appendChild(adminColHead(USER_COLS, [
      t('admin.colUser'),
      t('admin.colEmail'),
      t('admin.colRole'),
      t('admin.colStatus'),
      t('admin.colQuota'),
      t('admin.colLastLogin'),
      '', // 操作列不需要标题
    ]))
    for (const user of result.items) {
      table.appendChild(createUserRow(user))
    }
    page.appendChild(table)

    // ---- 总数 / 分页：并入顶部工具栏，列表下方不再单占一行 ----
    const meta = adminToolbarMeta(toolbar)

    const totalPages = Math.ceil(result.total / userPageSize)
    if (totalPages > 1) {
      meta.appendChild(createPagination(userPage, totalPages, (p) => {
        userPage = p
        refreshPage()
      }))
    }

    const total = document.createElement('div')
    total.className = 'admin-text-meta'
    total.textContent = hasFilter
      ? t('admin.userTotalFiltered', { n: result.total })
      : t('admin.userTotal', { n: result.total })
    meta.appendChild(total)

    container.appendChild(page)
  } catch {
    container.innerHTML = ''
    page.appendChild(createEmptyState(t('admin.loadFailed'), 'error_outline'))
    container.appendChild(page)
  }
}

/**
 * 用户数据行。
 *
 * 注册时间不进列 —— 它是三个时间信息里最不常看的，放进用户单元格的 title，
 * 需要时悬浮即见，不占用列宽。
 */
function createUserRow(user: AdminUser): HTMLElement {
  const identity = adminCellPair(
    user.nickname || user.username,
    `@${user.username}`,
    `${t('admin.metaCreatedAt')} ${formatDate(user.createdAt, i18n.locale)}`,
  )

  const email = adminCell({
    text: user.email || t('common.none'),
    tone: 'muted',
    // 邮箱容易被省略号截断，title 给出完整值
    title: user.email || '',
  })

  const role = adminCell({
    nodes: [adminChip(
      user.role === 'admin' ? t('admin.adminBadge') : t('admin.roleUser'),
      user.role === 'admin' ? 'primary' : 'neutral',
    )],
  })

  const statusNodes: HTMLElement[] = []
  if (user.frozen) {
    // 冻结(软删除)优先显示:它比禁用更严重,且可恢复
    statusNodes.push(adminChip(t('admin.frozenBadge'), 'accent'))
  }
  statusNodes.push(user.status === 'disabled'
    ? adminChip(t('admin.disabledBadge'), 'danger')
    : adminChip(t('admin.statusActive'), 'primary'))
  const status = adminCell({ nodes: statusNodes })

  const quota = adminCell({ nodes: [createQuotaMeter(user)] })

  // 相对时间更短（"3 天前"），精确时间放 title —— 审计场景下两者都要。
  // 显式传 i18n.locale：formatRelativeTime 走 Intl.RelativeTimeFormat，
  // 用默认的 'zh-CN' 会让英文界面出现"3天前"这类混排。
  // lastLoginAt 字段缺失表示从未登录（后端 omitempty 不会下发 null）。
  const lastLogin = adminCell({
    text: user.lastLoginAt
      ? formatRelativeTime(user.lastLoginAt, i18n.locale)
      : t('admin.neverLoggedIn'),
    tone: 'muted',
    title: user.lastLoginAt
      ? formatDate(user.lastLoginAt, i18n.locale)
      : t('admin.neverLoggedIn'),
  })

  const actions = adminCell({
    end: true,
    nodes: [
      createFreezeBtn(user),
      createToggleStatusBtn(user),
      createQuotaBtn(user),
      createToggleRoleBtn(user),
    ],
  })

  return adminDataRow(USER_COLS, [identity, email, role, status, quota, lastLogin, actions])
}

/**
 * 配额计量单元。
 *
 * 两种形态由 CSS 容器查询自动切换（见 _admin.css 的 .admin-quota）：
 *   宽度够 → 条形 + 完整用量（"1.2 GB / 10 GB"）
 *   宽度不够 → 环形 + 紧凑值（"42%"）
 *
 * 两种形态的 DOM **都**渲染，显示哪个交给 CSS —— 宽度判断如果放到 JS，
 * 就得用 ResizeObserver 盯着每一次列宽变化再重渲染，而列宽本身还受表格栅格
 * 分配影响，容易与 CSS 的布局结果对不上。
 *
 * 条色随占用率升级（≥70% 强调、≥90% 危险），让"快满的人"在一列里自己浮出来 ——
 * 这是把数字变成信息的关键，纯文本用量做不到。
 *
 * 不限配额（quotaBytes === 0）没有分母，条形/环形都表达不了"占用率"，只显示用量。
 */
function createQuotaMeter(user: AdminUser): HTMLElement {
  const wrap = document.createElement('div')
  wrap.className = 'admin-quota'

  const unlimited = user.quotaBytes === 0
  const pct = unlimited ? 0 : Math.min(100, (user.usedBytes / user.quotaBytes) * 100)
  const tone: AdminTone = unlimited
    ? 'primary'
    : pct >= 90 ? 'danger' : pct >= 70 ? 'accent' : 'primary'

  // 色调挂在容器上：条形与环形都从它继承 --admin-tone-color，两态必然同色。
  // 同时也传给 adminProgress，让条形自带同一色调（其他调用方不经过本容器）。
  wrap.classList.add(`admin-tone--${tone}`)
  if (unlimited) wrap.classList.add('admin-quota--unlimited')
  // 环形用 conic-gradient 画，角度由这个变量换算（CSS 侧 calc(... * 1%)）
  wrap.style.setProperty('--admin-quota-pct', String(Math.round(pct * 10) / 10))

  wrap.appendChild(adminProgress(pct, tone))

  // 环形是纯装饰：数值由旁边的文本给出，避免读屏重复播报
  const ring = document.createElement('span')
  ring.className = 'admin-quota__ring'
  ring.setAttribute('aria-hidden', 'true')
  wrap.appendChild(ring)

  const used = formatSize(user.usedBytes)

  const full = document.createElement('span')
  full.className = 'admin-quota__full'
  full.textContent = unlimited
    ? `${used} / ${t('admin.unlimited')}`
    : `${used} / ${formatSize(user.quotaBytes)}`
  wrap.appendChild(full)

  const compact = document.createElement('span')
  compact.className = 'admin-quota__compact'
  // 四舍五入会把 0.4% 显示成 "0%"，看起来像"没用过"；有用量时下限写 "<1%"
  compact.textContent = unlimited
    ? used
    : Math.round(pct) === 0 && user.usedBytes > 0 ? '<1%' : `${Math.round(pct)}%`
  wrap.appendChild(compact)

  wrap.title = unlimited
    ? t('admin.quotaUnlimitedTip', { used })
    : t('admin.quotaPctTip', { pct: pct.toFixed(1) })
  return wrap
}

/**
 * 禁用 / 启用。
 *
 * 自我保护：管理员禁用自己会立即登出且无法自行恢复，需显式确认。
 */
function createToggleStatusBtn(user: AdminUser): HTMLElement {
  const disabling = user.status === 'active'
  const btn = createCompactIconBtn(
    disabling ? 'block' : 'check_circle',
    disabling ? t('admin.disable') : t('admin.enable'),
  )
  btn.addEventListener('click', async () => {
    const self = authStore.get().user?.id === user.id
    if (self && disabling) {
      const confirmed = await adminConfirmDialog({
        title: t('admin.confirm'),
        content: t('admin.selfActionConfirm', { username: user.username }),
      })
      if (!confirmed) return
    }
    try {
      await adminApi.updateUser(user.id, { status: disabling ? 'disabled' : 'active' })
      toast({ message: t('admin.operationSuccess') })
      refreshPage()
    } catch {
      toast({ message: t('admin.operationFailed'), type: 'error' })
    }
  })
  return btn
}

/** 修改配额（输入 GB，0=不限） */
function createQuotaBtn(user: AdminUser): HTMLElement {
  const btn = createCompactIconBtn('storage', t('admin.modifyQuota'))
  btn.addEventListener('click', async () => {
    const currentGb = user.quotaBytes === 0 ? 0 : +(user.quotaBytes / (1024 ** 3)).toFixed(2)
    const current = user.quotaBytes === 0 ? t('admin.unlimited') : `${currentGb} GB`
    const val = await adminInputDialog({
      title: t('admin.modifyQuota'),
      label: t('admin.quotaLabel'),
      value: String(currentGb),
      placeholder: t('admin.quotaPlaceholder', { current }),
      confirmText: t('admin.save'),
    })
    if (val === null) return
    const gb = parseFloat(val)
    if (isNaN(gb) || gb < 0) {
      toast({ message: t('admin.enterValidNumber'), type: 'error' })
      return
    }
    // GB → 字节，0 = 不限
    const bytes = gb === 0 ? 0 : Math.round(gb * 1024 ** 3)
    try {
      await adminApi.updateUser(user.id, { quotaBytes: bytes })
      toast({ message: t('admin.quotaUpdated') })
      refreshPage()
    } catch {
      toast({ message: t('admin.operationFailed'), type: 'error' })
    }
  })
  return btn
}

/** 切换角色。自我降权使用强警示文案（后端会拒绝最后一个 admin 降级，前端先明确警告） */
function createToggleRoleBtn(user: AdminUser): HTMLElement {
  const newRole = user.role === 'admin' ? 'user' : 'admin'
  const btn = createCompactIconBtn(
    newRole === 'admin' ? 'person_add' : 'remove',
    newRole === 'admin' ? t('admin.promoteAdmin') : t('admin.demoteUser'),
  )
  btn.addEventListener('click', async () => {
    const self = authStore.get().user?.id === user.id && newRole === 'user'
    const content = self
      ? t('admin.selfActionConfirm', { username: user.username })
      : t('admin.confirmRoleChange', {
        username: user.username,
        role: newRole === 'admin' ? t('admin.adminBadge') : t('admin.roleUser'),
      })
    const confirmed = await adminConfirmDialog({ title: t('admin.confirm'), content })
    if (!confirmed) return
    try {
      await adminApi.updateUser(user.id, { role: newRole })
      toast({ message: t('admin.roleUpdated') })
      refreshPage()
    } catch {
      toast({ message: t('admin.operationFailed'), type: 'error' })
    }
  })
  return btn
}

/**
 * 冻结 / 恢复(软删除,可恢复)。
 *
 * 冻结仅打时间戳,个人空间与分享原样保留,可随时恢复;恢复后立即可重新登录。
 * 自我保护:对自己操作后端会拒绝,前端直接不显示该按钮(操作列仍对齐)。
 */
function createFreezeBtn(user: AdminUser): HTMLElement {
  const self = authStore.get().user?.id === user.id
  if (self) {
    const hidden = document.createElement('span')
    hidden.style.display = 'none'
    return hidden
  }
  const frozen = user.frozen
  const btn = createCompactIconBtn(
    frozen ? 'lock_open' : 'lock',
    frozen ? t('admin.restore') : t('admin.freeze'),
  )
  btn.addEventListener('click', async () => {
    const confirmed = await adminConfirmDialog({
      title: t('admin.confirm'),
      content: frozen
        ? t('admin.restoreConfirm', { username: user.username })
        : t('admin.freezeConfirm', { username: user.username }),
    })
    if (!confirmed) return
    try {
      if (frozen) {
        await adminApi.restoreUser(user.id)
      } else {
        await adminApi.freezeUser(user.id)
      }
      toast({ message: t('admin.operationSuccess') })
      refreshPage()
    } catch {
      toast({ message: t('admin.operationFailed'), type: 'error' })
    }
  })
  return btn
}
