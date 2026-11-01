/**
 * 地址栏面包屑 — 路径样式
 *
 * 每个路径段是一个按钮，点击导航到该目录；段之间用斜杠分隔，拼出完整路径。
 * 根段为「个人空间」，不可越过。
 *
 * 边界约定：
 * - 段按钮只做导航，不再挂「同级目录」下拉。此前中间段右侧的箭头列的是
 *   **同级**目录（Windows Explorer 的行为）：点 `desktop` 的箭头看到的是
 *   `desktop` 的邻居而不是它的子目录，与"点这一段"的直觉相反；浮层还会盖住
 *   地址栏下方的工具栏，且原生 tooltip 会挡住刚打开的面板，已按产品决定移除。
 * - 用户态未就绪（auth.user 为 null）时不拼出 `/home/`，否则归一化后就是
 *   `/home`（所有用户个人空间的父目录）。
 * - 不在本人个人空间内的路径（共享/他人空间）从根逐段展示，同样只做导航。
 * - 导航 URL 逐段编码：中文 / 空格 / `?` / `#` 不再被截断或二次编码。
 */
import { router } from '@/core/router'
import { currentHomePath } from '@/lib/home-path'
import { normalizePath, pathToSegments, isSubPath, encodePath } from '@/lib/path'
import { ROUTES } from '@/lib/constants'
import { t } from '@/stores/i18n-store'

interface Segment {
  /** 显示名（目录名或「个人空间」） */
  label: string
  /** 规范路径 */
  path: string
}

/** 创建地址栏面包屑导航 */
export function createBreadcrumb(path: string): HTMLElement {
  const nav = document.createElement('div')
  nav.className = 'explorer-addressbar'

  const normalized = normalizePath(path)
  const home = currentHomePath()

  // 「当前路径位于本人个人空间内」——用户态未就绪或路径在外时均为 false
  const inHome = home !== null && isSubPath(home, normalized)

  let segments: Segment[]
  if (!inHome) {
    // 不在（或尚无法确定）个人空间：从根逐段展示
    let currentPath = ''
    segments = pathToSegments(normalized).map((s) => {
      currentPath = `${currentPath}/${s}`
      return { label: s, path: currentPath }
    })
  } else {
    // 根段是「个人空间」的可点击入口，其余段是 home 下的相对目录
    const root: Segment = { label: t('breadcrumb.personalSpace'), path: home! }
    if (normalized === home) {
      segments = [root]
    } else {
      let currentPath = home!
      segments = [root, ...pathToSegments(normalized.slice(home!.length)).map((s) => {
        currentPath = `${currentPath}/${s}`
        return { label: s, path: currentPath }
      })]
    }
  }

  // 兜底：用户态未就绪且路径为根时上面会算出空段，地址栏不能是空白
  if (segments.length === 0) {
    segments = [{ label: t('breadcrumb.personalSpace'), path: '/' }]
  }

  segments.forEach((seg, i) => {
    const isLast = i === segments.length - 1

    // 段按钮容器
    const segEl = document.createElement('div')
    segEl.className = 'addr-segment'

    // 主体按钮（点击导航）
    const btn = document.createElement('button')
    btn.className = 'addr-seg-btn'
    btn.textContent = seg.label
    btn.title = seg.label // 长中文名被省略号截断时可悬浮查看全名
    if (isLast) btn.classList.add('current')
    btn.addEventListener('click', () => {
      router.navigate(`${ROUTES.files}${encodePath(seg.path)}`)
    })
    segEl.appendChild(btn)
    nav.appendChild(segEl)

    // 段间斜杠（最后一段后面不加）
    if (!isLast) {
      const sep = document.createElement('span')
      sep.className = 'addr-separator'
      sep.textContent = '/'
      nav.appendChild(sep)
    }
  })

  return nav
}