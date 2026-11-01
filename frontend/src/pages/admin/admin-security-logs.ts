/**
 * 管理后台 — 安全日志
 *
 * 结构：筛选工具栏两行（第一行：动作 / 用户名 / 结果；第二行：时间区间 +
 *      查询 / 重置，右端贴总数 / 分页）→ 列头 + 日志数据表。
 *
 * 行是八列对齐的单行数据行（adminDataRow）：
 *   状态点 | 时间 | 用户 | 动作 | 结果 | 资源 | 详情 | 来源 IP
 *
 * 为什么改成单行表格：日志的用法就是"扫一列、找异常"。此前每行是"标签 +
 * 用户名 + 标签 + 资源"加第二行"时间 · IP · 详情"，50 行要占两屏，且同一字段
 * 在不同行里水平位置不同，竖着扫不下来。压成单行后行高由内容决定（约 40px），
 * 一屏能看的信息量翻倍。
 *
 * 日志正文一律 textContent 渲染；上一版用 innerHTML + escapeHtml 拼第二行，
 * 少转义一处就是一个注入点，且时间/IP/详情全部来自服务端可控字段。
 */
import { adminButton, adminTextField, adminSelect, adminLoading } from './admin-widgets'
import { createDateField } from '@/components/date-picker'
import { adminApi, type SecurityLogItem, type SecurityLogListFilter } from '@/lib/api/admin'
import { createEmptyState, toast } from '@/components/ui'
import { formatDate } from '@/lib/utils'
import {
  adminPage,
  adminToolbar,
  adminToolbarMeta,
  adminDataTable,
  adminColHead,
  adminDataRow,
  adminCell,
  adminChip,
  adminDot,
  narrowSelectValue,
  createPagination,
} from './admin-common'
import { t, i18n } from '@/stores/i18n-store'

/** 列模板：列头与数据行必须挂同一个，改这里即同时改两处 */
const LOG_COLS = 'admin-cols--log'

const secLogPageSize = 50

// 筛选条件放模块级：在筛选结果里翻页、切到别的页面再回来，条件不丢。
let secLogPage = 1
let secLogActionFilter = ''
let secLogUsernameFilter = ''
let secLogStatusFilter: '' | 'success' | 'failed' = ''
let secLogFromFilter = ''
let secLogToFilter = ''

/**
 * 动作值 → 文案键。筛选下拉与表格标签共用这一份映射。
 *
 * 此前筛选里的选项是翻译过的、而表格里直接显示后端原始值（"file_op"），
 * 同一个动作在同一个页面上有两种写法。共用映射后不可能再漂移。
 */
const LOG_ACTION_KEYS: Record<string, string> = {
  login: 'admin.seclogs.login',
  logout: 'admin.seclogs.logout',
  register: 'admin.seclogs.register',
  oauth: 'admin.seclogs.oauth',
  admin: 'admin.seclogs.adminOp',
  file_op: 'admin.seclogs.fileOp',
  // 授权变更:ACL 与分享是"谁能访问什么"的两条授予路径,必须能在日志页按动作筛出。
  acl_grant: 'admin.seclogs.aclGrant',
  acl_revoke: 'admin.seclogs.aclRevoke',
  share_create: 'admin.seclogs.shareCreate',
  share_update: 'admin.seclogs.shareUpdate',
  share_revoke: 'admin.seclogs.shareRevoke',
  share_admin_revoke: 'admin.seclogs.shareAdminRevoke',
}

/** 动作展示名。未知动作原样显示 —— 后端新增动作时看到英文值，好过看到空白 */
function logActionLabel(action: string): string {
  const key = LOG_ACTION_KEYS[action]
  return key ? t(key) : action
}

export async function renderSecurityLogs(container: HTMLElement): Promise<void> {
  container.appendChild(adminLoading())
  await loadSecurityLogs(container)
}

async function loadSecurityLogs(container: HTMLElement): Promise<void> {
  try {
    // 空串表示"不筛选"，转成 undefined 让请求层丢弃该参数
    const filter: SecurityLogListFilter = {
      action: secLogActionFilter || undefined,
      username: secLogUsernameFilter || undefined,
      status: secLogStatusFilter || undefined,
      from: secLogFromFilter || undefined,
      to: secLogToFilter || undefined,
    }
    const result = await adminApi.listSecurityLogs(secLogPage, secLogPageSize, filter)
    container.innerHTML = ''

    const page = adminPage()

    // ---- 筛选工具栏：两行 ----
    // 第一行 = 内容筛选（动作 / 用户名 / 结果），第二行 = 时间区间 + 操作 +
    // 右端元信息（总数 / 分页）。固定两行取代单行 flex-wrap：此前换行点由
    // 控件宽度决定，窗口稍窄就把"查询"挤到第三行、分页悬在半空，视觉分组
    // 全乱；显式两行后筛选维度（谁/做了什么 vs 什么时候）与换行点一致。
    // 两行都是 .admin-page 的直接子节点，行距由页面 gap 提供。
    const filterRow = adminToolbar()
    const timeRow = adminToolbar()

    const actionSelect = adminSelect({
      label: t('admin.seclogs.actionType'),
      value: secLogActionFilter,
      options: [
        { value: '', label: t('admin.filterAll') },
        ...Object.entries(LOG_ACTION_KEYS).map(([value, key]) => ({ value, label: t(key) })),
      ],
    })
    actionSelect.classList.add('admin-toolbar__narrow')

    const statusSelect = adminSelect({
      label: t('admin.seclogs.colResult'),
      value: secLogStatusFilter,
      options: [
        { value: '', label: t('admin.filterAll') },
        { value: 'success', label: t('admin.seclogs.success') },
        { value: 'failed', label: t('admin.seclogs.failed') },
      ],
    })
    statusSelect.classList.add('admin-toolbar__narrow')

    const userField = adminTextField({
      label: t('admin.seclogs.userFilter'),
      value: secLogUsernameFilter,
      placeholder: t('admin.seclogs.userPlaceholder'),
    })

    // 日期用自绘的日历浮层（见 components/date-picker.ts），不是原生
    // <input type="date"> —— 后者外观由浏览器决定，与 MD3 主题无关。
    // onChange 里引用后文定义的 applyFilter 是安全的：回调在用户交互时才执行。
    const fromField = createDateField({
      label: t('admin.filterTimeFrom'),
      value: secLogFromFilter,
      onChange: () => applyFilter(),
    })
    fromField.el.classList.add('admin-toolbar__narrow')

    const toField = createDateField({
      label: t('admin.filterTimeTo'),
      value: secLogToFilter,
      onChange: () => applyFilter(),
    })
    toField.el.classList.add('admin-toolbar__narrow')

    /** 读取筛选栏当前值并重新查询（回到第 1 页 —— 筛选变了页码必须重置） */
    const applyFilter = (): void => {
      const from = fromField.getValue()
      const to = toField.getValue()
      // 前端先拦一道：区间反了后端返回空集，看起来像"这段时间没有日志"，
      // 而审计场景下"查不到"本身就是结论，绝不能被一个写错的条件伪造。
      if (from && to && from > to) {
        toast({ message: t('admin.filterRangeInvalid'), type: 'error' })
        return
      }
      secLogActionFilter = actionSelect.value || ''
      secLogStatusFilter = narrowSelectValue(statusSelect.value, ['success', 'failed'] as const)
      secLogUsernameFilter = userField.value || ''
      secLogFromFilter = from
      secLogToFilter = to
      secLogPage = 1
      void loadSecurityLogs(container)
    }

    // 下拉与日期都是"选完即生效"：要求再点一次查询才生效会让人以为筛选坏了
    actionSelect.addEventListener('change', applyFilter)
    statusSelect.addEventListener('change', applyFilter)

    // 关键字需要显式提交：输入过程中逐字符查询既浪费请求，也会让列表抖动。
    // 日期字段自带键盘入口（Enter / 空格 / ↓ 打开日历），不在此列。
    userField.addEventListener('keydown', (e: KeyboardEvent) => {
      if (e.key === 'Enter') applyFilter()
    })

    const searchBtn = adminButton('filled', t('admin.seclogs.search'), 'search')
    searchBtn.addEventListener('click', applyFilter)

    const hasFilter = Boolean(
      secLogActionFilter || secLogUsernameFilter || secLogStatusFilter || secLogFromFilter || secLogToFilter,
    )
    const resetBtn = adminButton('text', t('admin.reset'), 'clear')
    resetBtn.addEventListener('click', () => {
      secLogActionFilter = ''
      secLogUsernameFilter = ''
      secLogStatusFilter = ''
      secLogFromFilter = ''
      secLogToFilter = ''
      secLogPage = 1
      void loadSecurityLogs(container)
    })

    filterRow.append(actionSelect, userField, statusSelect)
    timeRow.append(fromField.el, toField.el, searchBtn, resetBtn)
    page.append(filterRow, timeRow)

    if (result.items.length === 0) {
      // 有筛选条件时空结果不是"没有日志"——是"没有匹配的日志"，两者提示不同
      page.appendChild(hasFilter
        ? createEmptyState(t('admin.seclogs.emptyFiltered'), 'search_off')
        : createEmptyState(t('admin.seclogs.empty'), 'shield'))
      container.appendChild(page)
      return
    }

    // ---- 数据表 ----
    const table = adminDataTable()
    table.appendChild(adminColHead(LOG_COLS, [
      '', // 状态点列不需要标题
      t('admin.seclogs.colTime'),
      t('admin.seclogs.colUser'),
      t('admin.seclogs.colAction'),
      t('admin.seclogs.colResult'),
      t('admin.seclogs.colResource'),
      t('admin.seclogs.colDetail'),
      t('admin.seclogs.colIp'),
    ]))
    for (const log of result.items) {
      table.appendChild(createSecurityLogRow(log))
    }
    page.appendChild(table)

    // ---- 总数 / 分页：贴第二行右端，列表下方不再单占一行 ----
    const meta = adminToolbarMeta(timeRow)

    const totalPages = Math.ceil(result.total / secLogPageSize)
    if (totalPages > 1) {
      meta.appendChild(createPagination(secLogPage, totalPages, (p) => {
        secLogPage = p
        void loadSecurityLogs(container)
      }))
    }

    const total = document.createElement('div')
    total.className = 'admin-text-meta'
    // 有界计数触顶时 total 只是下界,显示成 "50000+" —— 审计场景下
    // "共 5 万条" 与 "5 万条以上" 是两种结论,不能含糊。
    const shownTotal = result.totalCapped ? `${result.total}+` : String(result.total)
    total.textContent = hasFilter
      ? t('admin.seclogs.totalFiltered', { n: shownTotal })
      : t('admin.seclogs.totalRecords', { n: shownTotal })
    meta.appendChild(total)

    container.appendChild(page)
  } catch {
    container.innerHTML = ''
    container.appendChild(createEmptyState(t('admin.loadFailed'), 'error_outline'))
  }
}

function createSecurityLogRow(log: SecurityLogItem): HTMLElement {
  const success = log.status === 'success'

  // 状态点单独占一列，整列对齐后才能一眼扫出失败集中在哪
  const dotCell = adminCell({})
  dotCell.appendChild(adminDot(success ? 'success' : 'danger'))

  const time = adminCell({
    text: formatDate(log.createdAt, i18n.locale),
    tone: 'muted',
  })

  const user = adminCell({
    text: log.username || t('admin.seclogs.userPrefix', { id: log.userId }),
    title: log.username || `#${log.userId}`,
  })

  const action = adminCell({ nodes: [adminChip(logActionLabel(log.action))] })

  const result = adminCell({
    nodes: [adminChip(
      success ? t('admin.seclogs.success') : t('admin.seclogs.failed'),
      success ? 'primary' : 'danger',
    )],
  })

  const resource = adminCell({
    text: log.resource,
    tone: 'muted',
    title: log.resource,
  })

  const detail = adminCell({
    text: log.detail,
    tone: 'muted',
    title: log.detail,
  })

  // IP 右对齐 + 等宽数字：变化的是末段，对齐后一眼能看出网段聚集。
  // UA 放在 title 上 —— 它长达上百字符，进列会把整张表撑开，
  // 但排查"同一账号从多个客户端登录"时又必须看得到。
  const ip = adminCell({
    text: log.ip,
    tone: 'muted',
    num: true,
    title: log.ua || log.ip,
  })

  return adminDataRow(LOG_COLS, [dotCell, time, user, action, result, resource, detail, ip])
}
