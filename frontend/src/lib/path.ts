/**
 * 路径处理工具。
 *
 * 前端路径约定：
 * - 规范路径以 `/` 开头，不以 `/` 结尾（根目录为 `/`）。
 * - 不含 `..`、`.` 等相对段。
 * - 路径分段用 `/` 分隔。
 */

/** 路径分隔符 */
const SEP = '/'

/**
 * 规范化路径：
 * - 去除多余斜杠
 * - 解析 `.` 和 `..`
 * - 确保以 `/` 开头
 * - 去除尾部 `/`（根目录除外）
 */
export function normalizePath(p: string): string {
  if (!p || p === '/') return '/'

  // 确保以 / 开头
  const path = p.startsWith('/') ? p : `/${p}`

  // 分段处理
  const parts = path.split(SEP)
  const result: string[] = []

  for (const part of parts) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      result.pop()
      continue
    }
    result.push(part)
  }

  return result.length === 0 ? '/' : `/${result.join('/')}`
}

/**
 * 拼接路径（类似 path.join，但始终返回规范路径）。
 */
export function joinPath(...segments: string[]): string {
  return normalizePath(segments.join(SEP))
}

/**
 * 获取父目录路径。
 * 根目录的父目录为根目录自身。
 */
export function dirname(p: string): string {
  const normalized = normalizePath(p)
  if (normalized === '/') return '/'
  const parts = normalized.split(SEP)
  parts.pop()
  return parts.length <= 1 ? '/' : parts.join(SEP)
}

/**
 * 获取路径末尾的文件/目录名。
 */
export function basename(p: string): string {
  const normalized = normalizePath(p)
  if (normalized === '/') return ''
  const parts = normalized.split(SEP)
  return parts[parts.length - 1] ?? ''
}

/**
 * 获取文件扩展名（不含点，小写）。
 * 目录或无扩展名返回空字符串。
 */
export function extname(p: string): string {
  const name = basename(p)
  const idx = name.lastIndexOf('.')
  if (idx <= 0 || idx === name.length - 1) return ''
  return name.slice(idx + 1).toLowerCase()
}

/**
 * 将路由参数中的通配路径转换为规范路径。
 * ctx.params.path = 'docs/report.pdf' → '/docs/report.pdf'
 * ctx.params.path = undefined → '/'
 */
export function paramsToPath(segments?: string[]): string {
  if (!segments || segments.length === 0) return '/'
  return normalizePath(segments.join(SEP))
}

/**
 * 将规范路径转换为 URL 路径段数组。
 * '/docs/report.pdf' → ['docs', 'report.pdf']
 */
export function pathToSegments(p: string): string[] {
  const normalized = normalizePath(p)
  if (normalized === '/') return []
  return normalized.slice(1).split(SEP)
}

/**
 * 判断 child 是否为 parent 的子路径（或相等）。
 */
export function isSubPath(parent: string, child: string): boolean {
  const np = normalizePath(parent)
  const nc = normalizePath(child)
  if (np === '/') return true
  if (np === nc) return true
  return nc.startsWith(np + SEP)
}

/**
 * 逐段百分号编码路径（保留 `/` 分隔符）。
 *
 * 文件页 URL 由「路由前缀 + 原始路径」拼接而成，而路径段可能含中文、空格、
 * `?`、`#`、`%`：直接拼接会让 `?` 被当作 query 起点、`#` 被当作 hash，
 * 路径被静默截断到错误的上级目录。逐段编码后 `new URL()` / `pushState`
 * 不会再改变语义，回程解码也能还原原名。
 */
export function encodePath(p: string): string {
  return normalizePath(p)
    .split(SEP)
    .map((seg) => encodeURIComponent(seg))
    .join(SEP)
}

/**
 * 安全解码百分号编码串。
 *
 * `decodeURIComponent` 遇到孤立 `%`（如文件名 `100%.txt`）会抛 `URIError`，
 * 在路由解析路径上会直接打断渲染（白屏）。解码失败时回退原串，宁可显示
 * 不完美也不要整页失效。
 */
export function decodePath(p: string): string {
  if (!p.includes('%')) return p
  try {
    return decodeURIComponent(p)
  } catch {
    return p
  }
}
