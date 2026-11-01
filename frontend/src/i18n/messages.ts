/**
 * 国际化消息加载 — 按 locale 动态加载语言包。
 *
 * 基于 Vite 动态 import，按需加载语言包 JSON。
 * 语言配置（locales / defaultLocale）见 ./config.ts。
 */
import type { Locale } from './config'

/** 消息字典类型 */
export type Messages = Record<string, string>

/**
 * 加载语言消息文件。
 * - 服务端：使用动态 import，按需加载。
 * - 客户端：next 动态 import 同样可用（会被打包分片）。
 *
 * @param locale 语言代码
 * @returns 该语言的扁平 key → 文案 映射
 */
export async function loadMessages(locale: Locale): Promise<Messages> {
  try {
    return (await import(`./locales/${locale}.json`)).default as Messages
  } catch {
    return (await import('./locales/zh-CN.json')).default as Messages
  }
}
