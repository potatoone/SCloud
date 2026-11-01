/**
 * 个人空间路径 — 单一来源。
 *
 * 历史问题：`/home/<username>` 曾在 breadcrumb、files 页、folder-tree、
 * desktop 四处各自拼 `` `/home/${auth.user?.username || ''}` ``。用户态未就绪
 * （未加载 / 已登出）时统一产出 `/home/`，归一化后即 `/home` —— 那是**所有
 * 用户个人空间的父目录**。后果包括：地址栏根段的下拉去请求 `/home` 的目录
 * 树（枚举他人家目录）、桌面把文件建到共享的 `/home/desktop`。
 *
 * 收敛约定：用户态未就绪一律返回 `null`，调用方必须显式处理，禁止降级成
 * `/home`。
 */
import { auth } from '@/stores/auth-store'
import { joinPath } from './path'

/** 当前用户个人空间根路径 `/home/<username>`；用户态未就绪时为 null */
export function currentHomePath(): string | null {
  const username = auth.user?.username
  return username ? `/home/${username}` : null
}

/** 当前用户桌面路径 `/home/<username>/desktop`；用户态未就绪时为 null */
export function currentDesktopPath(): string | null {
  const home = currentHomePath()
  return home ? joinPath(home, 'desktop') : null
}
