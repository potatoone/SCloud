/**
 * 新建文件 / 文件夹的默认命名。
 *
 * 交互约定：不再用弹窗预先询问名字 —— 先以默认名（重名自动加 "(n)"）落盘，
 * 随后在列表 / 桌面原位置进入内联重命名（见 file-list-rename.ts 与
 * desktop-icons.showRenameInput），用户可原地改名或直接沿用默认名。
 */
import { filesApi } from '@/lib/api/files'

/** 拼接目录与文件名 */
export function joinPath(dir: string, name: string): string {
  return dir.endsWith('/') ? `${dir}${name}` : `${dir}/${name}`
}

/**
 * 目录内可用的默认名：`base.ext`，已存在则依次尝试 `base (2).ext`、`base (3).ext`…
 */
export async function availableFileName(dir: string, base: string, ext = ''): Promise<string> {
  const suffix = ext ? `.${ext}` : ''
  for (let n = 1; ; n++) {
    const name = n === 1 ? `${base}${suffix}` : `${base} (${n})${suffix}`
    try {
      await filesApi.properties(joinPath(dir, name))
    } catch {
      return name
    }
  }
}
