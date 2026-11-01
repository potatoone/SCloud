/**
 * File Path Utils — 文件页路径判断与转换工具。
 */
import { normalizePath, decodePath } from '@/lib/path'

/**
 * 从 URL pathname 提取文件路径。
 *
 * `location.pathname` 始终是百分号编码形式（`/files/home/alice/%E6%96%87%E6%A1%A3`），
 * 而后端返回的 `node.path` 与 router 的 `ctx.params.path` 都是解码后的真实路径。
 * 这里必须解码，否则中文/空格目录在点击面包屑导航后会退化成 `%E6%96%87...`，
 * 地址栏显示乱码且列表按错误路径请求。
 */
export function pathnameToFilePath(pathname: string): string {
  if (pathname === '/files' || pathname === '/files/') return '/'
  return normalizePath(decodePath(pathname.slice('/files'.length)))
}

/** 判断 URL pathname 是否属于文件页 */
export function isFilesPath(pathname: string): boolean {
  return pathname === '/files' || pathname.startsWith('/files/')
}

/** 文件管理路径前缀列表 */
const FILE_MGMT_PREFIXES = ['/files', '/trash', '/favorites', '/recent', '/shared', '/shared-by-me', '/granted']

/** 判断 URL pathname 是否属于文件管理范畴（应在同一窗口内切换，不开新窗口） */
export function isFileManagementPath(pathname: string): boolean {
  return FILE_MGMT_PREFIXES.some(p => pathname === p || pathname.startsWith(p + '/'))
}
