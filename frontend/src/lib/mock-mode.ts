/**
 * 演示数据开关。
 *
 * 锁屏天气 / 通知、状态栏天气球等组件在无真实数据源时不应展示编造的
 * “北京 26°C 晴转多云”之类数据（会误导用户）。默认关闭演示数据，
 * 仅当显式开启时才使用内置 mock：
 *   - 运行时 `window.__SCLOUD_MOCK__ = true`
 *   - 或 localStorage 设置 `scloud:mock` = `'1'`
 */

declare global {
  interface Window {
    /** 显式开启演示数据（调试 / 截图用） */
    __SCLOUD_MOCK__?: boolean
  }
}

/** 是否允许展示演示（mock）数据 — 默认 false */
export function isMockDataEnabled(): boolean {
  try {
    if (window.__SCLOUD_MOCK__ === true) return true
    return localStorage.getItem('scloud:mock') === '1'
  } catch {
    return false
  }
}
