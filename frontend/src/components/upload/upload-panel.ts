/**
 * 上传面板 — 浮动面板显示上传队列。
 *
 * 渲染策略：
 * - 头部（含关闭/清除按钮）只创建一次，不参与重建，保证按钮始终可点击。
 * - 任务列表在签名变化（任务增减/状态变更）时重建。
 * - 纯进度更新（percent / speed / eta）→ 原地更新文本和进度条。
 */
import '@/components/md'
import { createIconButton, createCircularProgress, iconHTML } from '@/components/md'

import { uploadStore, upload, selectOverallPercent, selectPendingCount, type UploadTask } from '@/stores/upload-store'
import { getSignature, getStatusText, createTaskActions } from './task-renderer'
import { t } from '@/stores/i18n-store'

/** 上次渲染的任务签名（id:status 组合），用于判断是否需要重建任务列表 */
let renderedSignature = ''

/** 创建上传面板 */
export function createUploadPanel(): HTMLElement {
  const panel = document.createElement('div')
  panel.className = 'upload-panel hidden'

  // ---- 头部（只创建一次，不参与重建）----
  const header = document.createElement('div')
  header.className = 'upload-panel-header'

  const title = document.createElement('span')
  title.style.fontWeight = '600'
  title.dataset.role = 'panel-title'
  header.appendChild(title)

  const actions = document.createElement('div')
  actions.style.display = 'flex'
  actions.style.gap = 'var(--scloud-space-1)'

  // 清除已完成
  const clearBtn = createIconButton('cleaning_services')
  clearBtn.setAttribute('aria-label', t('upload.clearCompleted'))
  clearBtn.addEventListener('click', (e) => {
    e.stopPropagation()
    upload.clearCompleted()
  })
  actions.appendChild(clearBtn)

  // 关闭
  const closeBtn = createIconButton('close')
  closeBtn.setAttribute('aria-label', t('common.close'))
  closeBtn.addEventListener('click', (e) => {
    e.stopPropagation()
    upload.setPanelOpen(false)
  })
  actions.appendChild(closeBtn)

  header.appendChild(actions)
  panel.appendChild(header)

  // ---- 总进度条 ----
  const overallProgress = document.createElement('md-linear-progress')
  overallProgress.setAttribute('value', '0')
  overallProgress.dataset.role = 'overall-progress'
  panel.appendChild(overallProgress)

  // ---- 任务列表容器 ----
  const listContainer = document.createElement('div')
  listContainer.className = 'upload-panel-list'
  panel.appendChild(listContainer)

  // 初始渲染
  renderPanel(panel, header, overallProgress, listContainer)

  // 监听 store 变化
  uploadStore.subscribe(() => {
    renderPanel(panel, header, overallProgress, listContainer)
  })

  return panel
}

function renderPanel(
  panel: HTMLElement,
  header: HTMLElement,
  overallProgress: HTMLElement,
  listContainer: HTMLElement,
): void {
  const state = uploadStore.get()
  const tasks = state.tasks

  if (!state.panelOpen || tasks.length === 0) {
    panel.classList.add('hidden')
    renderedSignature = ''
    return
  }
  panel.classList.remove('hidden')

  // 更新标题
  const titleEl = header.querySelector<HTMLElement>('[data-role="panel-title"]')
  if (titleEl) {
    const pending = selectPendingCount(tasks)
    titleEl.textContent = t('upload.queueStats', { count: pending })
  }

  // 更新总进度
  const overall = selectOverallPercent(tasks)
  overallProgress.setAttribute('value', String(overall / 100))

  const sig = getSignature(tasks)

  // 签名相同 → 纯进度更新，只更新文本和进度条
  if (sig === renderedSignature && listContainer.children.length > 0) {
    updateProgressOnly(listContainer, tasks)
    return
  }

  // 签名不同 → 重建任务列表
  renderedSignature = sig
  listContainer.innerHTML = ''

  for (const task of tasks) {
    listContainer.appendChild(createTaskItem(task))
  }
}

/**
 * 纯进度更新：只修改文本和进度条值，不重建 DOM。
 * 此时所有按钮保持不变，可以正常点击。
 */
function updateProgressOnly(listContainer: HTMLElement, tasks: UploadTask[]): void {
  const items = listContainer.querySelectorAll<HTMLElement>('.upload-task-item')
  items.forEach((item, index) => {
    const task = tasks[index]
    if (!task) return

    // 更新状态文本
    const statusEl = item.querySelector<HTMLElement>('[data-role="task-status"]')
    if (statusEl) {
      statusEl.textContent = getStatusText(task)
    }

    // 更新进度条
    const progressBar = item.querySelector<HTMLElement>('[data-role="task-progress"]')
    if (progressBar) {
      progressBar.setAttribute('value', String(task.percent / 100))
    }
  })
}

function createTaskItem(task: UploadTask): HTMLElement {
  const item = document.createElement('div')
  item.className = 'upload-task-item'
  item.dataset.taskId = task.id

  // 状态图标
  const statusIcon = document.createElement('div')
  statusIcon.style.width = 'var(--scloud-icon-2xl)'
  statusIcon.style.height = 'var(--scloud-icon-2xl)'
  statusIcon.style.display = 'flex'
  statusIcon.style.alignItems = 'center'
  statusIcon.style.justifyContent = 'center'

  if (task.status === 'done') {
    statusIcon.innerHTML = iconHTML('check_circle');
    (statusIcon.querySelector('.scloud-icon') as HTMLElement)?.style.setProperty('color', 'var(--md-sys-color-primary)')
  } else if (task.status === 'failed') {
    statusIcon.innerHTML = iconHTML('error');
    (statusIcon.querySelector('.scloud-icon') as HTMLElement)?.style.setProperty('color', 'var(--md-sys-color-error)')
  } else if (task.status === 'paused') {
    statusIcon.innerHTML = iconHTML('pause_circle');
    (statusIcon.querySelector('.scloud-icon') as HTMLElement)?.style.setProperty('color', 'var(--md-sys-color-on-surface-variant)')
  } else if (task.status === 'restored') {
    statusIcon.innerHTML = iconHTML('sync_problem');
    (statusIcon.querySelector('.scloud-icon') as HTMLElement)?.style.setProperty('color', 'var(--md-sys-color-on-surface-variant)')
  } else if (task.status === 'conflict') {
    statusIcon.innerHTML = iconHTML('warning');
    (statusIcon.querySelector('.scloud-icon') as HTMLElement)?.style.setProperty('color', 'var(--md-sys-color-error)')
  } else {
    const progress = createCircularProgress(true)
    progress.style.width = 'var(--scloud-icon-lg)'
    progress.style.height = 'var(--scloud-icon-lg)'
    statusIcon.appendChild(progress)
  }
  item.appendChild(statusIcon)

  // 信息
  const info = document.createElement('div')
  info.classList.add('flex-1')

  const name = document.createElement('div')
  name.style.cssText = 'font-size:var(--scloud-text-base);white-space:nowrap;text-overflow:ellipsis;overflow:hidden'
  name.textContent = task.name
  info.appendChild(name)

  const status = document.createElement('div')
  status.style.cssText = 'font-size:var(--scloud-text-xs);color:var(--md-sys-color-on-surface-variant)'
  status.dataset.role = 'task-status'
  status.textContent = getStatusText(task)
  info.appendChild(status)
  item.appendChild(info)

  // 进度条 (md-linear-progress)
  if (task.status === 'uploading' || task.status === 'hashing' || task.status === 'merging') {
    const progressBar = document.createElement('md-linear-progress')
    progressBar.setAttribute('value', String(task.percent / 100))
    progressBar.dataset.role = 'task-progress'
    item.appendChild(progressBar)
  }

  // 操作按钮 (md-icon-button) — 与 upload-ball 共用构建逻辑
  for (const btn of createTaskActions(task, { resolve: t('upload.conflictResolve') })) item.appendChild(btn)

  return item
}
