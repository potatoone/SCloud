/**
 * 管理后台 — 文件与协作
 *
 * 渲染归属 file 进程组的配置（后端 SettingGroupFile）：
 * 文件体积 / 预览 / 表格导入限制 + 协作席位。与系统设置页共用同一套渲染逻辑。
 */
import { renderSettingGroupPage } from './admin-system'

export function renderFiles(container: HTMLElement): Promise<void> {
  return renderSettingGroupPage(container, {
    group: 'file',
    titleKey: 'admin.fileCollab.title',
    subtitleKey: 'admin.fileCollab.subtitle',
    icon: 'folder_open',
  })
}
