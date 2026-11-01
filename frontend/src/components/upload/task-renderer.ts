/**
 * 上传任务渲染 — upload-ball 与 upload-panel 共用的渲染逻辑。
 *
 * 两个组件此前各自复制了一份 getSignature / getStatusText 以及任务操作按钮
 * 的构建代码。此处抽取公共实现；任务项的 DOM 结构因两处视觉样式不同
 * （upload-ball 用 CSS class，upload-panel 用内联样式）而各自保留。
 */
import { createIconButton } from '@/components/md'
import { upload, type UploadTask } from '@/stores/upload-store'
import { reopenConflictDialog } from '@/lib/upload/conflict'
import { formatSize } from '@/lib/utils'
import { t } from '@/stores/i18n-store'

/** 计算任务列表的结构签名（id:status 组合），用于判断是否需要重建列表 */
export function getSignature(tasks: UploadTask[]): string {
  return tasks.map((task) => `${task.id}:${task.status}`).join('|')
}

/** 获取任务的状态文本 */
export function getStatusText(task: UploadTask): string {
  if (task.status === 'uploading' || task.status === 'hashing' || task.status === 'merging') {
    return `${task.percent}% · ${formatSize(task.speed)}/s${task.eta > 0 ? ` · ${task.eta}s` : ''}`
  } else if (task.status === 'done') {
    return task.instant ? t('upload.instantDone') : t('upload.done')
  } else if (task.status === 'failed') {
    return task.error || t('upload.failed')
  } else if (task.status === 'paused') {
    return t('upload.paused')
  } else if (task.status === 'restored') {
    return task.error || t('upload.restored')
  } else if (task.status === 'conflict') {
    return t('upload.conflict')
  } else {
    return t('upload.queuing')
  }
}

/** 操作按钮的可选 aria-label（两处文案略有差异） */
export interface TaskActionLabels {
  resume?: string
  retry?: string
  pause?: string
  resolve?: string
  remove?: string
}

/** 根据任务状态构建操作按钮（继续 / 重试 / 暂停 / 删除） */
export function createTaskActions(task: UploadTask, labels: TaskActionLabels = {}): HTMLElement[] {
  const buttons: HTMLElement[] = []

  if (task.status === 'paused') {
    const resumeBtn = createIconButton('play_arrow', labels.resume)
    resumeBtn.addEventListener('click', (e) => { e.stopPropagation(); upload.resumeTask(task.id) })
    buttons.push(resumeBtn)
  } else if (task.status === 'failed') {
    const retryBtn = createIconButton('refresh', labels.retry)
    retryBtn.addEventListener('click', (e) => { e.stopPropagation(); upload.retryTask(task.id) })
    buttons.push(retryBtn)
  } else if (task.status === 'uploading' || task.status === 'hashing') {
    const pauseBtn = createIconButton('pause', labels.pause)
    pauseBtn.addEventListener('click', (e) => { e.stopPropagation(); upload.pauseTask(task.id) })
    buttons.push(pauseBtn)
  } else if (task.status === 'conflict') {
    // 同名冲突：重新弹出「跳过 / 覆盖」选择框
    const resolveBtn = createIconButton('rule', labels.resolve)
    resolveBtn.addEventListener('click', (e) => { e.stopPropagation(); reopenConflictDialog(task.id) })
    buttons.push(resolveBtn)
  }

  const removeBtn = createIconButton('close', labels.remove)
  removeBtn.addEventListener('click', (e) => { e.stopPropagation(); upload.removeTask(task.id) })
  buttons.push(removeBtn)

  return buttons
}
