/**
 * 待恢复路径 — 刷新 / 解锁回跳时"先落桌面，再以窗口形式打开目标路径"的中转状态。
 *
 * 为什么独立成模块：原先这对 getter/setter 定义在 main.ts 里，desktop.ts
 * 与 lockscreen.ts 于是反向 import '@/main' —— 页面层依赖应用入口，形成
 * 自下而上的逆向依赖（也让 main.ts 无法被任何模块安全引用）。
 * 下沉到 core 后，依赖方向恢复为 pages → core。
 *
 * 用法：
 *   - 解锁 / 登录回跳：setPendingPath(redirect) 后 router.navigate(ROUTES.home)
 *   - 桌面页挂载后：读 getPendingPath()，非空则 setPendingPath(null) 并打开窗口
 *     （必须消费后清空，否则刷新循环会反复打开）
 */
let pendingPath: string | null = null

/** 读取待打开路径（不消费） */
export function getPendingPath(): string | null {
  return pendingPath
}

/** 设置待打开路径 */
export function setPendingPath(p: string | null): void {
  pendingPath = p
}

/** 读取并清空待打开路径（消费语义，避免重复打开） */
export function consumePendingPath(): string | null {
  const p = pendingPath
  pendingPath = null
  return p
}
