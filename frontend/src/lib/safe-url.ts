/**
 * 外部地址的协议白名单 —— 头像 / 自定义应用这类"用户可配置的 URL"(R8 P3-3),
 * 以及文档内超链接(R8 P1-2:docx 链接 XSS)。
 *
 * 背景一(P3-3):头像 URL 与自定义应用 URL 由用户自己填写(后端只校验长度),
 * 前端此前直接把它们赋给 `img.src` / `window.open(...)`。`javascript:` 协议在
 * `img.src` 上不会执行,但在 `window.open` 上会 —— 等价于一次 XSS;`data:` 同理
 * 可以承载一整个 HTML 文档。这类值只需要"http(s),或站内相对路径"。
 *
 * 背景二(P1-2):docx 导入(docx-import)把关系里的 Target 原样搬进 link mark 的
 * href,schema 的 toDOM 再原样渲染成 `<a href>`。恶意文档写入
 * `Target="javascript:alert(1)"`,用户在编辑器里点击链接即在应用 origin 内执行
 * 脚本(实测 PoC 已跑通)。粘贴(parseDOM)与协作远端写入同理。
 *
 * 与 lib/safe-redirect.ts 的分工:那个要求**同源**(站内跳转的开放重定向防护),
 * 这个允许任意 http(s) 外链,但拒绝其它协议。
 * 与 lib/css-safe.ts 的分工:那个管"写进 style 的颜色 / 数值",这个管"URL"。
 */

/** 允许的协议(站内相对路径经 URL 解析后同样归入二者之一) */
const ALLOWED_PROTOCOLS = new Set(['http:', 'https:'])

/**
 * 取一个安全的外部地址。
 *
 * @param raw 未经信任的原始值(用户资料 / 应用配置 / 服务端返回)
 * @param fallback 非法或为空时的回退值(默认 null 表示"不要使用该地址")
 * @returns 规范化后的绝对 http(s) 地址,或 fallback
 */
export function safeHttpUrl(raw: unknown, fallback: string | null = null): string | null {
  if (typeof raw !== 'string') return fallback
  const trimmed = raw.trim()
  if (trimmed === '') return fallback
  try {
    // 交给浏览器自己的 URL 解析器判定协议:控制字符(如 "java\tscript:")
    // 会被解析器先行剔除,`javascript:` / `data:` 这类协议在解析结果里无所遁形 ——
    // 不手写正则匹配,避免被编码与控制字符绕过(与 safe-redirect 同一思路)。
    const url = new URL(trimmed, window.location.origin)
    if (!ALLOWED_PROTOCOLS.has(url.protocol)) return fallback
    return url.href
  } catch {
    // 畸形 URL 无法解析,按非法处理
    return fallback
  }
}

/**
 * 链接协议白名单(R8 P1-2):文档内超链接(导入 / 粘贴 / 协作写入)。
 *
 * 与 safeHttpUrl 的差别:链接允许 mailto:/tel:,且**不接受相对地址** ——
 * 自研容器(.swd)没有"文档内锚点/相对文件"的解析目标,相对 href 落进
 * `<a>` 只会得到指向应用自身的死链,不如按无链接处理(调用方保留文本)。
 *
 * @returns 规范化后的绝对地址;协议不在白名单 / 相对 / 畸形时返回 null
 */
const LINK_PROTOCOLS = new Set(['http:', 'https:', 'mailto:', 'tel:'])

export function safeLinkHref(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed.length > 2048) return null
  let url: URL
  try {
    // 不带 base:相对地址在这里直接抛错,正是我们要的拒绝路径
    url = new URL(trimmed)
  } catch {
    return null
  }
  if (!LINK_PROTOCOLS.has(url.protocol)) return null
  return url.href
}
