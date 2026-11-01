/**
 * 定位菜单（ContextMenu）生命周期回归测试。
 *
 * 历史缺陷：构造器监听的动画名是 'ctx-menu-exit'，而 _menu.css 的关键帧叫
 * `ctx-menu-out` → animationend 永不命中，菜单关闭后元素永久留在 <body> 下。
 * office 工具栏每次交互都新建菜单且不 destroy，等于每次开菜单泄漏一棵子树
 * （并持有编辑器闭包）。这里锁定"退场动画结束必须移除"。
 */
import { describe, expect, it } from 'vitest'
import { ContextMenu } from '@/components/file/context-menu'

/** jsdom 不跑 CSS 动画：手工派发带 animationName 的 animationend */
function emitAnimationEnd(el: Element, animationName: string): void {
  const ev = new Event('animationend') as Event & { animationName?: string }
  ev.animationName = animationName
  el.dispatchEvent(ev)
}

describe('ContextMenu 退场清理', () => {
  it('退场动画结束后元素从 body 移除', () => {
    const menu = new ContextMenu()
    menu.item({ label: 'A', onClick: () => {} })
    menu.showAt(10, 10)
    const el = document.body.querySelector('.ctx-menu')
    expect(el).not.toBeNull()

    menu.close('programmatic')
    emitAnimationEnd(el!, 'ctx-menu-out')
    expect(document.body.contains(el)).toBe(false)
  })

  it('关闭后再次显示仍可复用同一实例（移除不影响 show）', () => {
    const menu = new ContextMenu()
    menu.item({ label: 'A', onClick: () => {} })
    menu.showAt(10, 10)
    const el = document.body.querySelector('.ctx-menu')!
    menu.close('programmatic')
    emitAnimationEnd(el, 'ctx-menu-out')

    menu.showAt(20, 20)
    expect(document.body.contains(el)).toBe(true)
    menu.destroy()
  })
})
