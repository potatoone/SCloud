/**
 * 剪贴板工具。
 *
 * 背景：`navigator.clipboard` 仅在**安全上下文**（HTTPS 或 localhost）可用。
 * 内网以 `http://<lan-ip>:3000` 这类地址访问时它不存在，
 * 直接用 `navigator.clipboard.writeText(...)` 会抛 TypeError。
 * 因此统一走本模块，在不可用时回退到隐藏 textarea + execCommand。
 */

/**
 * 复制文本到剪贴板。
 *
 * @param text 待复制文本
 * @returns 是否复制成功
 */
export async function copyText(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard) {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      // 权限被拒 / 非聚焦文档等 → 继续尝试回退方案
    }
  }
  return legacyCopy(text)
}

/** 回退方案：隐藏 textarea + document.execCommand('copy') */
function legacyCopy(text: string): boolean {
  if (typeof document === 'undefined' || !document.body) return false

  const area = document.createElement('textarea')
  area.value = text
  area.setAttribute('readonly', '')
  area.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;pointer-events:none'
  document.body.appendChild(area)

  // 不写初始值:try 与 catch 两条路径都会赋值,多余的初始化只会掩盖"必定赋值"的事实。
  let ok: boolean
  try {
    area.select()
    ok = document.execCommand('copy')
  } catch {
    ok = false
  }

  document.body.removeChild(area)
  return ok
}
