/**
 * core/router 单元测试。
 *
 * Router 是单例，测试间通过 destroy() 复位并使用互不重叠的路径段，
 * 避免注册/守卫互相污染。
 *
 * 覆盖：
 * - 路由匹配（静态 / :param / *wildcard / 404）
 * - navigate 渲染与同路径去重（query 不同不去重）
 * - beforeEach 守卫阻断
 * - setCleanup LIFO 执行与 destroy 清理
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

import { router } from '@/core/router'

/** 等待路由的异步渲染链完成（handleLocationChange 内部有多个 await） */
const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0))

function makeContainer(): HTMLElement {
  const el = document.createElement('div')
  document.body.appendChild(el)
  return el
}

describe('router', () => {
  let container: HTMLElement

  beforeEach(() => {
    router.destroy()
    document.body.querySelectorAll('.router-test-host').forEach((n) => n.remove())
    container = makeContainer()
    container.className = 'router-test-host'
  })

  it('matchRoute 解析 :param 与 query', () => {
    router.register('/rt/param/:id', () => null)
    const m = router.matchRoute('http://localhost/rt/param/42?q=abc')
    expect(m).not.toBeNull()
    expect(m!.ctx.params.id).toBe('42')
    expect(m!.ctx.query.get('q')).toBe('abc')
  })

  it('matchRoute 解析 *wildcard（多段路径）', () => {
    router.register('/rt/wild/*path', () => null)
    const m = router.matchRoute('http://localhost/rt/wild/a/b/c')
    expect(m).not.toBeNull()
    expect(m!.ctx.params.path).toBe('a/b/c')
  })

  it('matchRoute 未命中返回 null（404 语义）', () => {
    router.register('/rt/exists', () => null)
    expect(router.matchRoute('http://localhost/rt/missing')).toBeNull()
  })

  it('navigate 渲染页面；同路径去重；query 不同重新渲染', async () => {
    const render = vi.fn(() => document.createElement('div'))
    router.register('/rt/nav', render)
    router.mount(container)
    await flush()

    router.navigate('/rt/nav')
    await flush()
    expect(render).toHaveBeenCalledTimes(1)

    // 同路径（含无 query）→ 去重，不重渲染
    router.navigate('/rt/nav')
    await flush()
    expect(render).toHaveBeenCalledTimes(1)

    // 相同路径不同 query → 重新渲染
    router.navigate('/rt/nav?tab=1')
    await flush()
    expect(render).toHaveBeenCalledTimes(2)

    expect(container.querySelectorAll('div').length).toBeGreaterThan(0)
  })

  it('beforeEach 守卫返回 false 时阻断渲染', async () => {
    const render = vi.fn(() => document.createElement('div'))
    router.register('/rt/guarded', render)
    router.beforeEach((ctx) => ctx.path !== '/rt/guarded')
    router.mount(container)
    await flush()

    router.navigate('/rt/guarded')
    await flush()
    expect(render).not.toHaveBeenCalled()
  })

  it('cleanup 按注册逆序（LIFO）执行', async () => {
    const order: string[] = []
    const render = vi.fn(() => {
      router.setCleanup(() => order.push('first-registered'))
      router.setCleanup(() => order.push('second-registered'))
      return document.createElement('div')
    })
    router.register('/rt/cleanup-a', render)
    router.register('/rt/cleanup-b', () => document.createElement('div'))
    router.mount(container)
    await flush()

    router.navigate('/rt/cleanup-a')
    await flush()
    expect(order).toEqual([])

    router.navigate('/rt/cleanup-b')
    await flush()
    expect(order).toEqual(['second-registered', 'first-registered'])
  })

  it('destroy 执行清理、清空容器且可重复调用', async () => {
    const cleanup = vi.fn()
    const render = vi.fn(() => {
      router.setCleanup(cleanup)
      return document.createElement('div')
    })
    router.register('/rt/destroy', render)
    router.mount(container)
    await flush()

    router.navigate('/rt/destroy')
    await flush()
    expect(container.children.length).toBeGreaterThan(0)

    router.destroy()
    expect(cleanup).toHaveBeenCalledTimes(1)
    expect(container.innerHTML).toBe('')

    // 幂等：重复 destroy 不再触发清理
    router.destroy()
    expect(cleanup).toHaveBeenCalledTimes(1)
  })

  it('渲染异常时显示错误页而非抛出', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    router.register('/rt/boom', () => {
      throw new Error('render failure <script>')
    })
    router.mount(container)
    await flush()

    router.navigate('/rt/boom')
    await flush()

    const errEl = container.querySelector('.page-error')
    expect(errEl).not.toBeNull()
    // 错误信息以 textContent 写入，不产生可执行 HTML
    expect(container.querySelector('script')).toBeNull()
    expect(container.textContent).toContain('render failure <script>')
    errSpy.mockRestore()
  })
})
