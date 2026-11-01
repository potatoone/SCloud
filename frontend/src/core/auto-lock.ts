/**
 * 自动锁屏管理器 — 根据用户活动监听 + 定时器触发锁屏。
 *
 * 原理：
 * 1. 启动时从后端读取 AUTO_LOCK_MINUTES（系统默认），结合用户自定义覆盖（localStorage）
 * 2. 监听 mousemove / keydown / click / scroll / touchstart 重置计时器
 * 3. 定时器到期 → 跳转 /lockscreen?redirect=当前路径
 * 4. 在公开页面（login/register/lockscreen）不启动计时器
 */
import { ui } from '@/stores/ui-store'
import { isPublicPath } from '@/lib/constants'
import { lockScreen } from '@/core/session-lock'

/** 活动事件列表 */
const ACTIVITY_EVENTS: (keyof WindowEventMap)[] = [
  'mousemove', 'keydown', 'click', 'scroll', 'touchstart',
]

/** 自动锁屏管理器 */
class AutoLockManager {
  /** 定时器 ID */
  private timerId: number | null = null
  /** 是否已启动 */
  private started = false
  /** 绑定的活动处理函数（引用保持以便移除） */
  private activityHandler: (() => void) | null = null
  /** 系统默认锁屏分钟（从后端加载） */
  private systemDefaultMinutes = 60

  /** 设置系统默认锁屏分钟（由 initApp 从后端加载后调用） */
  setSystemDefault(minutes: number): void {
    this.systemDefaultMinutes = minutes
  }

  /** 获取生效的锁屏分钟数（用户覆盖 > 系统默认；0=不锁屏） */
  get effectiveMinutes(): number {
    const userVal = ui.autoLockMinutes
    // -1 = 跟随系统默认
    if (userVal < 0) return this.systemDefaultMinutes
    return userVal
  }

  /** 启动自动锁屏 */
  start(): void {
    // 幂等:重复调用只做"补装填",不重复注册监听器。
    // 此前直接 `if (this.started) return`,导致锁屏 → 解锁后定时器再也装不上
    // (锁屏页属于公开页,resetTimer 会提前 return;解锁回到内页后若不再产生
    // 任何用户活动,此后再也不会自动锁屏)。
    if (!this.started) {
      this.started = true

      // 活动事件高频触发（mousemove 等）→ 1s 节流后再重置计时器
      let lastReset = 0
      const throttledReset = (): void => {
        const now = Date.now()
        if (now - lastReset < 1000) return
        lastReset = now
        this.resetTimer()
      }
      this.activityHandler = throttledReset
      for (const evt of ACTIVITY_EVENTS) {
        window.addEventListener(evt, this.activityHandler, { passive: true })
      }
    }
    this.resetTimer()
  }

  /** 停止自动锁屏 */
  stop(): void {
    this.started = false
    if (this.activityHandler) {
      for (const evt of ACTIVITY_EVENTS) {
        window.removeEventListener(evt, this.activityHandler)
      }
      this.activityHandler = null
    }
    this.clearTimer()
  }

  /** 重置计时器（用户活动时调用） */
  resetTimer(): void {
    this.clearTimer()

    const minutes = this.effectiveMinutes
    // 0 = 不自动锁屏
    if (minutes <= 0) return

    // 在公开页面不启动锁屏
    const path = window.location.pathname
    if (isPublicPath(path)) return

    const ms = minutes * 60 * 1000
    this.timerId = window.setTimeout(() => this.triggerLock(), ms)
  }

  /** 触发锁屏 */
  private triggerLock(): void {
    // 再次检查是否在公开页面
    const path = window.location.pathname
    if (isPublicPath(path)) return

    // 统一走 sessionLock：只改 URL 不会清掉内存令牌，锁定后刷新或手输 /files
    // 就能绕过锁屏（R5 实测）。lockScreen 会写锁定标记、清令牌并跳转。
    lockScreen(path + window.location.search)
  }

  /** 清除定时器 */
  private clearTimer(): void {
    if (this.timerId !== null) {
      clearTimeout(this.timerId)
      this.timerId = null
    }
  }
}

// 公开页面判定统一取自 lib/constants(单一来源)。
// 此前本文件有一份用精确相等的本地实现,与那份前缀匹配的版本语义已经漂移:
// /loginfoo、/setup/sub 会被两边给出不同结论;新增公开路径时只改一处还会漏。

/** 全局自动锁屏管理器单例 */
export const autoLock = new AutoLockManager()
