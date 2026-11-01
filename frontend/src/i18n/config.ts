/**
 * 国际化配置。
 *
 * 扩展新语言只需 3 步：
 * 1. 在 locales 数组添加语言代码（如 'ja-JP'）
 * 2. 在 getLocaleName 的 names 记录添加显示名称
 * 3. 在 locales/ 目录下创建对应的 JSON 语言包（如 ja-JP.json）
 *
 * 语言切换入口位于用户下拉菜单的「语言」子菜单，自动遍历 locales 渲染选项。
 */

/** 支持的语言列表 */
export const locales = ['zh-CN', 'en-US'] as const

/** 语言类型 */
export type Locale = (typeof locales)[number]

/** 默认语言 */
export const defaultLocale: Locale = 'zh-CN'

/** 获取语言显示名称 */
export function getLocaleName(locale: Locale): string {
  const names: Record<Locale, string> = {
    'zh-CN': '简体中文',
    'en-US': 'English',
  }
  return names[locale]
}

/** 验证语言代码是否有效 */
export function isValidLocale(locale: string): locale is Locale {
  return (locales as readonly string[]).includes(locale)
}

export { loadMessages } from './messages'
// 注意：不要在这里重导出 t / initI18n / i18nStore。
// i18n-store 从本文件读 Locale 与 defaultLocale，一旦本文件反向重导出
// store 的运行时符号就形成 import 环（i18n-store ↔ config）。
// 翻译函数请直接从 '@/stores/i18n-store' 导入。
