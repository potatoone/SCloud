/**
 * 环境变量统一读取入口（Vite 模式）。
 *
 * Vite 通过 import.meta.env 暴露环境变量，以 VITE_ 前缀的变量客户端可见。
 */

function readEnv(key: string, fallback: string): string {
  const val = import.meta.env[key]
  return typeof val === 'string' ? val : fallback
}

export const env = {
  /** 后端 API 地址（Vite proxy 目标，仅在 vite.config.ts 中使用） */
  apiUrl: readEnv('VITE_API_URL', 'http://localhost:8080'),

  /** API 基础路径（客户端可见） */
  apiPrefix: readEnv('VITE_API_PREFIX', '/api/v1'),

  /** 直连后端地址（开发调试用，生产留空走同源代理） */
  directApiUrl: readEnv('VITE_DIRECT_API_URL', ''),

  /** 应用名称 */
  appName: readEnv('VITE_APP_NAME', 'SCloud'),

  /** 是否 Mock 模式 */
  mock: readEnv('VITE_MOCK', '') === '1',

  /** 默认语言 */
  defaultLocale: readEnv('VITE_DEFAULT_LOCALE', 'zh-CN'),
} as const

/**
 * 客户端 API 基础路径。
 * - 开发环境如设置了 VITE_DIRECT_API_URL，直连后端（跨域）。
 * - 否则走同源 /api/v1/（由 Vite proxy 转发到后端）。
 */
export const clientApiBase: string = env.directApiUrl || env.apiPrefix

/**
 * 是否直连后端模式（开发调试）。
 */
export const isDirectMode: boolean = !!env.directApiUrl
