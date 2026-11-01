/**
 * 我的团队空间页 — /my-team-spaces
 *
 * 成员视角:列出"我作为成员加入的"团队空间(后端 GET /me/team-spaces),
 * 与 /admin/team-spaces(管理员全局视图)互补。每个空间展示名称 / 描述 / 成员数 /
 * 占用 / 我的权限位(只读),并提供"打开"入口跳转到该空间根目录(/files<rootPath>)。
 *
 * 与 /shared-by-me(实为"我的分享")区分开:本页是真实团队空间,且只显示本人所属者。
 */
import { createPage, createEmptyState, createLoading } from '@/components/ui'
import { createIcon } from '@/components/md'
import { adminApi, type MyTeamSpace } from '@/lib/api/admin'
import { formatSize } from '@/lib/utils'
import { router } from '@/core/router'
import { encodePath } from '@/lib/path'
import { PERM_ITEMS } from '@/components/file/file-permission-dialog'
import { Perm } from '@/types/permission'
import {
  adminPage,
  adminList,
  adminRow,
  adminButton,
} from '@/pages/admin/admin-common'
import { t } from '@/stores/i18n-store'

export function createMyTeamSpacesPage(): HTMLElement {
  const { container, content } = createPage(t('mySpaces.title'), t('mySpaces.subtitle'))
  content.appendChild(createLoading())
  void loadMyTeamSpaces(content)
  return container
}

async function loadMyTeamSpaces(container: HTMLElement): Promise<void> {
  try {
    const spaces = await adminApi.listMyTeamSpaces()
    container.innerHTML = ''

    if (spaces.length === 0) {
      container.appendChild(createEmptyState(t('mySpaces.empty'), 'folder_shared'))
      return
    }

    const page = adminPage()
    const list = adminList()
    for (const space of spaces) {
      list.appendChild(createSpaceRow(space))
    }
    page.appendChild(list)
    container.appendChild(page)
  } catch (err) {
    container.innerHTML = ''
    const msg = err instanceof Error ? err.message : t('common.failed')
    container.appendChild(createEmptyState(msg, 'error_outline'))
  }
}

function createSpaceRow(space: MyTeamSpace): HTMLElement {
  const row = adminRow()

  const main = document.createElement('div')
  main.className = 'admin-row__main'

  const title = document.createElement('div')
  title.className = 'admin-row__title'
  // 图标由管理员在后台配置；空串或未映射的名字由 createIcon 兜底（留空）。
  const spaceIcon = createIcon(space.icon || 'folder_shared')
  spaceIcon.classList.add('admin-icon-inline')
  title.appendChild(spaceIcon)
  const name = document.createElement('span')
  name.textContent = space.name
  title.appendChild(name)
  main.appendChild(title)

  // 描述:为空时回退到"无描述"
  const desc = document.createElement('div')
  desc.className = 'admin-text-meta'
  desc.textContent = space.description || t('admin.noDesc')
  main.appendChild(desc)

  // 根目录:成员访问权的落点
  if (space.rootPath) {
    const pathMeta = document.createElement('div')
    pathMeta.className = 'admin-text-meta'
    pathMeta.textContent = t('admin.teamSpaceRoot', { path: space.rootPath })
    pathMeta.title = space.rootPath
    main.appendChild(pathMeta)
  }

  // 成员数 + 占用
  const stats = document.createElement('div')
  stats.className = 'admin-text-meta'
  stats.textContent = t('mySpaces.stats', {
    count: space.memberCount ?? 0,
    usage: formatSize(space.usageBytes ?? 0),
  })
  main.appendChild(stats)

  // 我的权限(只读标签)
  const permWrap = document.createElement('div')
  permWrap.className = 'perm-row-perms'
  const permLabel = document.createElement('span')
  permLabel.className = 'admin-text-meta'
  permLabel.textContent = `${t('mySpaces.myPerm')}: `
  permWrap.appendChild(permLabel)
  for (const item of PERM_ITEMS) {
    const on = (space.myPerm & Perm[item.key]) !== 0
    const chip = document.createElement('span')
    chip.className = on ? 'perm-chip is-on' : 'perm-chip'
    chip.textContent = t(item.labelKey)
    permWrap.appendChild(chip)
  }
  main.appendChild(permWrap)

  row.appendChild(main)

  const actions = document.createElement('div')
  actions.className = 'admin-row__actions'

  // 有目录才能打开
  if (space.rootPath) {
    const openBtn = adminButton('text', t('mySpaces.open'), 'folder_open')
    openBtn.addEventListener('click', () => {
      router.navigate(`/files${encodePath(space.rootPath)}`)
    })
    actions.appendChild(openBtn)
  }

  row.appendChild(actions)
  return row
}
