/**
 * 站内安全跳转 —— 统一开放重定向(open redirect)防护。
 *
 * 背景:登录页/锁屏页都支持 `?redirect=<path>`,登录成功后跳回原页面。
 * 若对 redirect 只做字符串形态的白名单校验,攻击者可诱导用户跳到外站
 * (最典型的用法藏在"看起来是本站域名"的钓鱼链接里)。
 *
 * 为什么不能用正则收口:
 * 形如 `/^\/(?![\/\\])/` 的规则会被控制字符绕过。`URLSearchParams` 把
 * `%2F%09%2Fevil.com` 解码成 "/<TAB>/evil.com",该正则只排除了 "/" 与 "\",
 * 于是放行;而赋给 `location.href` 时,浏览器按 WHATWG URL 规范**删除所有
 * TAB / LF / CR**,字符串变成 "//evil.com" —— 协议相对 URL,直接跳到外站。
 *
 * 正确做法是让浏览器自己解析:以 `location.origin` 为 base 构造 URL,
 * 再校验解析结果的 origin 是否与本站一致。这一步同时天然排除了
 * `javascript:` / `data:` 等危险协议,无需另写协议白名单。
 *
 * 外链(头像 / 文档超链接)的协议白名单见 lib/safe-url.ts。
 */

/**
 * 剥离 URL 中的控制字符。
 *
 * C0(0x00-0x1F,含 TAB/LF/CR)与 DEL/C1(0x7F-0x9F)会被 WHATWG URL 解析器
 * 静默丢弃。因此必须先净化再判断形态,顺序反过来就失效。
 */
function stripControlChars(input: string): string {
  let out = ''
  for (const ch of input) {
    const code = ch.codePointAt(0) ?? 0
    if (code <= 0x1f) continue
    if (code >= 0x7f && code <= 0x9f) continue
    out += ch
  }
  return out
}

/**
 * 取一个安全的站内跳转目标。
 *
 * @param raw 未经信任的原始跳转值(通常来自 URL query)
 * @param fallback 非法或为空时的回退目标
 * @returns 必定落在当前 origin 之内的 pathname(+ search + hash)
 */
export function safeRedirect(raw: string | null | undefined, fallback: string): string {
  if (!raw) return fallback

  const cleaned = stripControlChars(raw)
  if (cleaned === '') return fallback

  try {
    const url = new URL(cleaned, window.location.origin)
    // origin 不一致说明解析结果是外站地址
    // (涵盖 http(s)://evil.com、//evil.com 等全部形态)
    if (url.origin !== window.location.origin) return fallback
    return url.pathname + url.search + url.hash
  } catch {
    // 畸形 URL 无法解析,按非法处理
    return fallback
  }
}
