/**
 * I18n Store — 语言偏好状态管理 + 翻译函数。
 *
 * - locale 持久化到 localStorage，跨会话保持。
 * - t(key, params) 同步翻译，消息在 init 时预加载。
 * - 语言切换后需调用 init() 重新加载消息并刷新页面。
 */
import { createPersistedStore, type Store } from '@/core/store'
import { type Locale, defaultLocale } from '@/i18n/config'
import { loadMessages, type Messages } from '@/i18n/messages'

interface I18nState {
  locale: Locale
}

export const i18nStore: Store<I18nState> = createPersistedStore<I18nState>(
  'scloud-i18n',
  { locale: defaultLocale },
)

/** 当前已加载的消息字典 */
let messages: Messages = {}

/** 初始化：加载语言包（在 app 启动时调用） */
export async function initI18n(locale: Locale = i18nStore.get().locale): Promise<void> {
  messages = await loadMessages(locale)
}

/**
 * 翻译函数 — 同步查表。
 * @param key  消息键，如 "file.upload"
 * @param params  模板参数，如 { count: 3 } → 替换 "{count}"
 * @returns 翻译文本，找不到 key 时回退到 key 本身
 */
export function t(key: string, params?: Record<string, string | number>): string {
  let text = messages[key] ?? key
  if (params) {
    const { default: fallback, ...rest } = params
    // default 不是模板占位符,而是"语言包里缺这个 key 时的兜底文案"。
    // 早期调用方(如 lockscreen.nowPlaying)已按该语义传参,但实现里从未兑现 ——
    // 缺 key 时会把 "xxx.yyy" 这样的键名直接显示给用户。这里补上,
    // 并把它从占位符替换中排除,避免被当成 {default} 占位符处理。
    if (text === key && typeof fallback === 'string') {
      text = fallback
    }
    for (const [k, v] of Object.entries(rest)) {
      text = text.replace(new RegExp(`\\{${k}\\}`, 'g'), String(v))
    }
  }
  return text
}

export const i18n = {
  get locale() { return i18nStore.get().locale },
  /** 切换语言：重新加载语言包后再写入 store 触发订阅刷新（此前只写 localStorage，页面文案不变） */
  async setLocale(locale: Locale): Promise<void> {
    await initI18n(locale)
    i18nStore.set({ locale })
  },
}
