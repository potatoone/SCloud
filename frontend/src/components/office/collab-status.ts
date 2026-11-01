/**
 * 协作状态指示（swd / sxl / spt 共用）：在线人数 chip + 连接状态兜底。
 *
 * 协作模式下保存按钮隐藏（自动保存）；掉线时把保存按钮放出来供手动兜底，
 * 并给出一次性提示。viewer 无写权限：不放出保存按钮（点了也无效），
 * 也不给"改动不会自动保存"的误导提示 —— 只读会话本来就没有自动保存。
 *
 * 只依赖 presence 的最小面（awareness + 连接状态回调），因此 swd 的
 * CollabHandle 与 sxl / spt 的 ModelCollabHandle 都能传入。
 */
import { toast } from '@/components/ui'
import { toolbarHost } from '@/components/editor-toolbar'
import { t } from '@/stores/i18n-store'
import type { WebsocketProvider } from 'y-websocket'

export interface OfficeCollabStatus {
  /** 状态 chip（插在操作区最前；宿主销毁时由 dispose 移除） */
  dispose(): void
}

export function installOfficeCollabStatus(deps: {
  provider: WebsocketProvider
  /** 订阅连接状态（true = 已连接、同步可用） */
  onStatusChange(cb: (connected: boolean) => void): void
  saveBtn: HTMLElement
  toolbar: HTMLElement
  readOnly: boolean
  /** 当前是否脏（掉线放出保存按钮时按此启用） */
  isModified(): boolean
  /** 协作连接是否在线（getter/setter 透传主函数状态；markModified 同样依赖） */
  isConnected(): boolean
  setConnected(connected: boolean): void
  /** 在线者变化（已排除自己）：宿主用于在窗口标题栏显示实时编辑者头像 */
  onPeersChange(peers: { name: string; color?: string }[]): void
}): OfficeCollabStatus {
  const { provider, saveBtn, toolbar, readOnly } = deps

  // 默认隐藏保存按钮；下方 refresh 按"是否单人 / 是否离线"重新决定可见性。
  // 关键：单人编辑不当作协作态 —— 不显示"协作中"状态条、放出保存按钮，
  // 否则一个人打开文件也看不到保存按钮、还误以为在协作。
  saveBtn.style.display = 'none'
  const chip = document.createElement('span')
  chip.style.cssText =
    'display:inline-flex;align-items:center;gap:4px;font-size:var(--scloud-text-xs);color:var(--md-sys-color-on-surface-variant)'

  let offlineNotified = false
  /**
   * 是否已随编辑器销毁。dispose 只摘 chip 与 awareness 监听，无法解绑宿主传入的
   * onStatusChange（y-websocket 的 provider.on 没有 off）—— 而销毁流程本身就会
   * 关闭 WebSocket，随之而来的 connection-close / status 事件若照常处理，
   * 会在关窗瞬间弹出"协作已断开"的报错（正常关闭，不该打扰用户）。
   */
  let disposed = false
  /**
   * 根据「在线人数（排除自己）」与「连接状态」刷新 UI：
   * - 离线：显示离线状态条 + 放出保存按钮（手动兜底）
   * - 单人（无他人）：不当作协作态 —— 隐藏状态条 + 放出保存按钮
   * - 多人协作在线：显示"协作中 · N" + 隐藏保存按钮（依赖自动保存）
   */
  const refresh = (): void => {
    const selfId = provider.awareness.clientID
    const states = Array.from(provider.awareness.getStates().entries())
    // 在线者（排除自己）：标题栏头像区由宿主页面渲染，见 page 的 onCollaboratorsChange
    const peers = states
      .filter(([clientId]) => clientId !== selfId)
      .map(([, state]) => (state as { user?: { name?: string; color?: string } }).user)
      .filter((u): u is { name: string; color?: string } => !!u?.name)
      .map((u) => ({ name: u.name, color: u.color }))
    deps.onPeersChange(peers)

    const connected = deps.isConnected()
    const alone = peers.length === 0
    if (!connected) {
      chip.style.display = ''
      chip.textContent = t('office.collabOffline')
      chip.style.color = 'var(--md-sys-color-error)'
    } else if (alone) {
      // 单人：不显示协作状态条（也不在标题栏渲染协作者头像）
      chip.style.display = 'none'
    } else {
      chip.style.display = ''
      chip.textContent = `${t('office.collabActive')} · ${t('office.collabPeers', { count: peers.length + 1 })}`
      chip.style.color = 'var(--md-sys-color-on-surface-variant)'
    }
    // 保存按钮：离线 或 单人 时可见（可手动保存）；多人协作在线时隐藏（自动保存）
    if (!readOnly && (!connected || alone)) {
      saveBtn.style.display = ''
      if (deps.isModified()) saveBtn.removeAttribute('disabled')
    } else {
      saveBtn.style.display = 'none'
      saveBtn.setAttribute('disabled', '')
    }
  }
  refresh()
  provider.awareness.on('change', refresh)
  // 连接状态：掉线必须让用户知情 —— 并且把保存按钮放出来兜底
  // （协作模式下按钮是隐藏的，只靠去抖自动保存；掉线时若自动保存也失败，
  //  用户就完全没有手动落盘的入口了）
  const onStatus = (connected: boolean): void => {
    if (disposed) return
    deps.setConnected(connected)
    if (!connected && !readOnly && !offlineNotified) {
      offlineNotified = true
      toast({ message: t('office.collabOfflineHint'), type: 'error' })
    }
    if (connected) offlineNotified = false
    refresh()
  }
  deps.onStatusChange(onStatus)
  // 插到操作区最前（保存按钮已移入关键功能区，不能再作锚点）
  toolbarHost(toolbar, 'actions').prepend(chip)
  return {
    dispose(): void {
      disposed = true
      provider.awareness.off('change', refresh)
      chip.remove()
    },
  }
}
