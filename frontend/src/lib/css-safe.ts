/**
 * 远端数据 → CSS 样式值的白名单消毒(R8 P3-2:协作 / 导入内容的 CSS 注入)。
 *
 * 背景:协作(Y.Doc / awareness)与导入文件(pptx / xlsx / docx)里的颜色、尺寸、
 * 角度等值会直接写进 element.style。放行任意字符串的后果不是脚本执行,而是:
 *   - `background: url(//evil/x)` 把"谁在什么时间打开了这个文档"外传(信标,
 *     内网部署同样会出网);
 *   - 覆盖界面元素、伪造 UI(例如把单元格背景铺成"已授权"的样子)。
 * 注入所需的分隔符(`;`)与函数(`url()` / `expression()`)在"确定的颜色字面量 /
 * 有限数值"里都不可能出现,因此收口方式与 safe-redirect 一致:不枚举危险值,
 * 只放行确定安全的形态。
 *
 * 与 lib/safe-redirect.ts 的分工:那个管"跳转目标",这个管"样式取值"。
 *
 * 拒绝的语义是"该样式不生效"(返回 null),而不是抛错:文档宁可少一层颜色,
 * 也不能让一次恶意协作写入打断渲染。调用方负责决定回退值(如 `?? '#FFFFFF'`)。
 */

/** CSS 具名颜色 / 关键字(token 形态:纯字母,不含函数与分隔符) */
const NAMED_COLOR_RE = /^[a-z]{3,20}$/i
/** 十六进制颜色:#rgb / #rgba / #rrggbb / #rrggbbaa */
const HEX_COLOR_RE = /^#[0-9a-f]{3,8}$/i
/** 颜色函数:只允许数字、逗号、点、百分号、空白与斜杠,括号内不得出现别的函数 */
const COLOR_FUNC_RE = /^(rgb|rgba|hsl|hsla)\(\s*[0-9.,%\s/]+\)$/i
/** var(--token):仅无回退值的自定义属性引用(带回退值可夹带 `url(...)`) */
const CSS_VAR_RE = /^var\(--[a-z0-9-]{1,40}\)$/i
/** 带单位的字号:px / pt / em / rem / %(docx / xlsx 导入会保留原单位) */
const FONT_SIZE_UNIT_RE = /^([0-9]+(?:\.[0-9]+)?)(px|pt|em|rem|%)$/i

/**
 * 颜色白名单:接受十六进制、rgb()/rgba()/hsl()/hsla()、具名颜色与无回退的 var()。
 * 其余(含 url()、expression()、带 `;` 的多声明串)一律返回 null。
 */
export function safeCssColor(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const v = value.trim()
  if (v === '' || v.length > 64) return null
  if (
    HEX_COLOR_RE.test(v) ||
    COLOR_FUNC_RE.test(v) ||
    CSS_VAR_RE.test(v) ||
    NAMED_COLOR_RE.test(v)
  ) {
    return v
  }
  return null
}

/**
 * 有限数值白名单(数字或纯数字字符串 —— 协作 / JSON 序列化后可能是字符串),
 * 超出 [min, max] 或非有限值返回 null。
 */
export function safeCssNumber(value: unknown, min = -1e6, max = 1e6): number | null {
  let n: number
  if (typeof value === 'number') n = value
  else if (typeof value === 'string' && value.trim() !== '') n = Number(value)
  else return null
  if (!Number.isFinite(n) || n < min || n > max) return null
  return n
}

/** px 长度(数值合法时返回 `${n}px`,否则 null;调用方决定几何回退值) */
export function safeCssPx(value: unknown, min = 0, max = 1e5): string | null {
  const n = safeCssNumber(value, min, max)
  return n === null ? null : `${n}px`
}

/** 角度(deg):旋转值,允许负值,绝对值上限 3600 */
export function safeCssDeg(value: unknown, max = 3600): string | null {
  const n = safeCssNumber(value, -max, max)
  return n === null ? null : `${n}deg`
}

/** 不透明度(0-1) */
export function safeCssOpacity(value: unknown): string | null {
  const n = safeCssNumber(value, 0, 1)
  return n === null ? null : String(n)
}

/**
 * 字号:接受裸数字(按 px)或带 px/pt/em/rem/% 单位的字符串,
 * 数值部分限幅 1-1000;其余返回 null。
 */
export function safeCssFontSize(value: unknown): string | null {
  if (typeof value === 'number') {
    const n = safeCssNumber(value, 1, 1000)
    return n === null ? null : `${n}px`
  }
  if (typeof value !== 'string') return null
  const v = value.trim()
  const m = FONT_SIZE_UNIT_RE.exec(v)
  if (m) {
    const n = safeCssNumber(m[1], 1, 1000)
    return n === null ? null : `${m[1]}${m[2].toLowerCase()}`
  }
  const n = safeCssNumber(v, 1, 1000)
  return n === null ? null : `${n}px`
}
