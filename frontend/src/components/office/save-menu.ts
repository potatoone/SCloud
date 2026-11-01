/**
 * 三合一导出菜单（三横按钮）：导出下载 / 另存为 / 保存到…
 *
 * swd / sxl / spt 三套工具栏都要这一组动作，差异只在"导出成什么格式"，
 * 所以把菜单骨架与保存逻辑收在这里，各工具栏只提供 buildBlob 与文案。
 * 菜单按钮插在保存按钮左侧（由调用方摆放），打印 / 打印预览另立按钮。
 */
import { createCompactIconBtn } from '@/components/md'
import { inputDialog, toast } from '@/components/ui'
import { filesApi } from '@/lib/api/files'
import { basename } from '@/lib/path'
import { t } from '@/stores/i18n-store'
import { openOfficeMenu, type OfficeMenuItem } from './office-menu'
import { openSaveToDialog } from './save-to-dialog'

export interface ExportMenuOptions {
  /** 当前文件路径：取默认文件名与所在目录 */
  path: string
  /** 菜单按钮的 tooltip */
  title: string
  /** 导出格式扩展名（xlsx / docx / pptx） */
  ext: string
  /** 菜单项图标 */
  icon: string
  /** 「导出 xxx」文案 */
  exportLabel: string
  /** 「另存为 xxx」文案 */
  saveAsLabel: string
  /** 生成导出内容（动态 import 由调用方内部处理） */
  buildBlob: () => Promise<Blob>
  /** 只读会话：只保留「导出」，另存为 / 保存到 需要写权限 */
  readOnly?: boolean
}

/** 文件所在目录（无目录时为空串，表示根） */
function dirOf(path: string): string {
  return path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''
}

/** 去扩展名的文件名 + 目标扩展名 */
function targetName(path: string, ext: string): string {
  return `${basename(path).replace(/\.[^.]+$/, '')}.${ext}`
}

/** 拼目标路径并去掉重复斜杠 */
function joinPath(dir: string, name: string): string {
  return `${dir}/${name}`.replace(/\/{2,}/g, '/').replace(/^\//, (m) => (dir ? m : ''))
}

/** 触发浏览器下载 */
function download(blob: Blob, name: string): void {
  const a = document.createElement('a')
  a.href = URL.createObjectURL(blob)
  a.download = name
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 5000)
}

/**
 * 创建三横导出菜单按钮。
 * 点击展开：导出（下载到本地）/ 另存为（改名存回原目录）/ 保存到…（弹窗选位置）。
 */
export function createExportMenuButton(opts: ExportMenuOptions): HTMLElement {
  const btn = createCompactIconBtn('ri-menu-line', opts.title, 28, 16)

  /** 写到目标路径并提示；失败统一提示另存为失败 */
  const writeTo = async (target: string): Promise<void> => {
    try {
      const blob = await opts.buildBlob()
      await filesApi.putBinary(target, blob)
      toast(t('office.saveAsSuccess', { path: target }))
    } catch {
      toast({ message: t('office.saveAsFailed'), type: 'error' })
    }
  }

  /** 另存为：改名写回原目录 */
  const saveAsItem: OfficeMenuItem = {
    icon: 'ri-save-3-line',
    label: opts.saveAsLabel,
    run: () => {
      void (async () => {
        const name = await inputDialog({
          title: opts.saveAsLabel,
          label: t('office.saveAsName'),
          value: targetName(opts.path, opts.ext),
        })
        if (name == null) return
        const fileName = name.toLowerCase().endsWith(`.${opts.ext}`) ? name : `${name}.${opts.ext}`
        await writeTo(joinPath(dirOf(opts.path), fileName))
      })()
    },
  }

  /** 保存到…：弹窗选目录后写入 */
  const saveToItem: OfficeMenuItem = {
    icon: 'ri-folder-transfer-line',
    label: t('office.saveTo'),
    run: () => {
      void (async () => {
        const target = await openSaveToDialog({
          title: t('office.saveTo'),
          name: targetName(opts.path, opts.ext),
          dir: dirOf(opts.path),
        })
        if (!target) return
        const fileName = target.name.toLowerCase().endsWith(`.${opts.ext}`)
          ? target.name
          : `${target.name}.${opts.ext}`
        await writeTo(joinPath(target.dir, fileName))
      })()
    },
  }

  btn.addEventListener('click', () => {
    openOfficeMenu(btn, [
      {
        icon: opts.icon,
        label: opts.exportLabel,
        run: () => {
          void (async () => {
            const blob = await opts.buildBlob()
            download(blob, targetName(opts.path, opts.ext))
            toast({ message: t('office.exported') })
          })()
        },
      },
      // 只读会话没有写权限：只给「导出」，另存为 / 保存到 必然失败
      ...(opts.readOnly ? [] : [saveAsItem, saveToItem]),
    ])
  })

  return btn
}
