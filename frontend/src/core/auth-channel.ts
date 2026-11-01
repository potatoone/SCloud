/**
 * 认证事件跨标签页广播。
 *
 * 背景：用户的登录态（accessToken）只保存在内存，各标签页之间互不知情。
 * 于是"在 A 标签页退出登录 / 锁定屏幕"之后，B 标签页仍然显示已登录，
 * 还能继续列表、上传，直到自己的 token 到期为止。
 *
 * 这里用 BroadcastChannel 把 logout / lock / unlock 三类事件广播出去，
 * 接收侧执行与本标签页一致的清理动作，使多标签页行为保持一致。
 * BroadcastChannel 不可用时（老浏览器 / 非安全上下文）自动降级为"仅本页生效"，
 * 不会抛错影响主流程。
 */

/** 广播事件类型。 */
export type AuthEvent =
  | { type: 'logout' }
  | { type: 'lock'; redirect?: string }
  | { type: 'unlock' }

const CHANNEL_NAME = 'scloud-auth'

type AuthEventHandler = (evt: AuthEvent) => void

class AuthChannel {
  private channel: BroadcastChannel | null = null
  private handlers = new Set<AuthEventHandler>()

  constructor() {
    if (typeof BroadcastChannel === 'undefined') return
    try {
      this.channel = new BroadcastChannel(CHANNEL_NAME)
      this.channel.addEventListener('message', (e: MessageEvent) => {
        const data = e.data as AuthEvent | undefined
        if (!data || typeof data.type !== 'string') return
        // 广播者自己不处理自己的事件（发送侧已在本页完成状态变更），
        // 否则会出现"锁屏后又触发一次锁屏导航"的重复跳转。
        this.handlers.forEach((h) => h(data))
      })
    } catch {
      // 环境不支持时静默降级。
      this.channel = null
    }
  }

  /** 订阅事件，返回取消订阅函数。 */
  subscribe(handler: AuthEventHandler): () => void {
    this.handlers.add(handler)
    return () => this.handlers.delete(handler)
  }

  /** 广播事件到其它标签页。 */
  post(evt: AuthEvent): void {
    try {
      this.channel?.postMessage(evt)
    } catch {
      /* 广播失败不影响本页行为 */
    }
  }
}

export const authChannel = new AuthChannel()
