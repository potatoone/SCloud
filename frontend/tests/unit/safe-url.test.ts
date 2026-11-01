/**
 * lib/safe-url.ts 单元测试（R8 P3-3:头像 / 自定义应用 URL 的协议白名单；
 * R8 P1-2:文档超链接协议白名单）。
 *
 * @see AUDIT_REPORT_R8.md P3-3 / P1-2
 */
import { describe, it, expect } from 'vitest'
import { safeHttpUrl, safeLinkHref } from '@/lib/safe-url'

describe('safeHttpUrl', () => {
  it('SUR-001: 放行 http(s)、协议相对与站内相对路径（并规范化为绝对地址）', () => {
    expect(safeHttpUrl('https://cdn.example.com/a.png')).toBe('https://cdn.example.com/a.png')
    expect(safeHttpUrl('http://intranet:8080/app')).toBe('http://intranet:8080/app')
    // 协议相对地址会继承页面协议（jsdom 下为 http:），故按当前 origin 推导期望值
    expect(safeHttpUrl('//cdn.example.com/a.png')).toBe(
      `${window.location.protocol}//cdn.example.com/a.png`,
    )
    expect(safeHttpUrl('/uploads/a.png')).toBe(`${window.location.origin}/uploads/a.png`)
  })

  it('SUR-002: 拒绝可执行脚本 / 文档类协议与畸形值', () => {
    expect(safeHttpUrl('javascript:alert(1)')).toBeNull()
    expect(safeHttpUrl('JaVaScRiPt:alert(1)')).toBeNull()
    // 控制字符会被 URL 解析器剔除后仍还原成 javascript:，同样必须拒绝
    expect(safeHttpUrl('java\tscript:alert(1)')).toBeNull()
    expect(safeHttpUrl('data:text/html;base64,PHNjcmlwdD4=')).toBeNull()
    expect(safeHttpUrl('vbscript:msgbox(1)')).toBeNull()
    expect(safeHttpUrl('blob:https://x/y')).toBeNull()
    expect(safeHttpUrl('file:///etc/passwd')).toBeNull()
    expect(safeHttpUrl('')).toBeNull()
    expect(safeHttpUrl('   ')).toBeNull()
    expect(safeHttpUrl(null)).toBeNull()
    expect(safeHttpUrl(42)).toBeNull()
  })

  it('SUR-003: 回退值可用于"有缺省地址"的调用场景', () => {
    expect(safeHttpUrl('javascript:alert(1)', '/fallback.png')).toBe('/fallback.png')
    expect(safeHttpUrl('/ok.png', '/fallback.png')).toBe(`${window.location.origin}/ok.png`)
  })
})

describe('safeLinkHref（R8 P1-2:文档超链接协议白名单）', () => {
  it('LNK-001: 放行 http/https/mailto/tel（并规范化为绝对地址）', () => {
    expect(safeLinkHref('https://example.com/doc')).toBe('https://example.com/doc')
    expect(safeLinkHref('http://intranet:8080/a?b=1#c')).toBe('http://intranet:8080/a?b=1#c')
    expect(safeLinkHref('HTTPS://EXAMPLE.COM/A')).toBe('https://example.com/A')
    expect(safeLinkHref('mailto:someone@example.com')).toBe('mailto:someone@example.com')
    expect(safeLinkHref('tel:+8613800138000')).toBe('tel:+8613800138000')
  })

  it('LNK-002: 拒绝可执行 / 文档类协议（docx 关系 Target 是不可信输入）', () => {
    expect(safeLinkHref('javascript:alert(1)')).toBeNull()
    expect(safeLinkHref('JaVaScRiPt:alert(1)')).toBeNull()
    // 控制字符会被 URL 解析器剔除后还原成 javascript:，同样必须拒绝
    expect(safeLinkHref('java\tscript:alert(1)')).toBeNull()
    expect(safeLinkHref('java\nscript:alert(1)')).toBeNull()
    expect(safeLinkHref('data:text/html;base64,PHNjcmlwdD4=')).toBeNull()
    expect(safeLinkHref('vbscript:msgbox(1)')).toBeNull()
    expect(safeLinkHref('blob:https://x/y')).toBeNull()
    expect(safeLinkHref('file:///etc/passwd')).toBeNull()
  })

  it('LNK-003: 拒绝相对地址（自研容器无解析目标）与畸形值', () => {
    expect(safeLinkHref('#anchor')).toBeNull()
    expect(safeLinkHref('/files/a.txt')).toBeNull()
    expect(safeLinkHref('//evil.com')).toBeNull()
    expect(safeLinkHref('not a url')).toBeNull()
    expect(safeLinkHref('')).toBeNull()
    expect(safeLinkHref('   ')).toBeNull()
    expect(safeLinkHref(null)).toBeNull()
    expect(safeLinkHref(42)).toBeNull()
    expect(safeLinkHref({ href: 'https://x' })).toBeNull()
    // 超长 href 直接拒绝（防滥用；正常文档链接远小于 2KB）
    expect(safeLinkHref('https://example.com/' + 'a'.repeat(4096))).toBeNull()
  })
})
