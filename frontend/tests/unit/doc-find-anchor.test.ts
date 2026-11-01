/**
 * swd 查找条的 DOM 契约回归。
 *
 * 曾经的真实故障：doc-editor 把 `host: shell` 与 `anchor: contentWrap` 传给
 * installDocFind，但 contentWrap 的父节点是 bodyRow（导航窗格 + 内容区同一行），
 * 不是 shell → `host.insertBefore(findBar, anchor)` 抛 NotFoundError。
 * 该异常发生在挂载中途，**整个 swd 编辑器打不开**（工具栏 / 缩放 / 状态栏
 * 全部没机会构建），页面上只剩一条 DOMException。
 *
 * 这里锁两件事：
 * 1. 锚点不是 host 的子节点时**不抛异常**，降级为插到 host 最前；
 * 2. 锚点合法时精确插在锚点之前（查找条落在画布上方）。
 *
 * @see frontend/src/components/office/doc/doc-find.ts
 */
import { beforeEach, describe, expect, it } from 'vitest'

import { installDocFind } from '@/components/office/doc/doc-find'

describe('swd 查找条插入位置', () => {
  let host: HTMLElement
  let bodyRow: HTMLElement
  let contentWrap: HTMLElement

  beforeEach(() => {
    document.body.innerHTML = ''
    // 复刻 doc-editor 的真实结构：shell > (bodyRow > (navPane, contentWrap))
    host = document.createElement('div')
    bodyRow = document.createElement('div')
    contentWrap = document.createElement('div')
    bodyRow.appendChild(contentWrap)
    host.appendChild(bodyRow)
    document.body.appendChild(host)
  })

  const noView = (): null => null

  it('锚点是 host 子节点 → 插在该锚点之前（画布上方）', () => {
    const find = installDocFind({ getView: noView, readOnly: false, host, anchor: bodyRow })
    expect(find.el.parentElement).toBe(host)
    expect(host.firstElementChild).toBe(find.el)
  })

  it('锚点不是 host 子节点 → 不抛异常，降级为插到 host 最前（曾导致编辑器整体打不开）', () => {
    let find: ReturnType<typeof installDocFind> | null = null
    expect(() => {
      find = installDocFind({ getView: noView, readOnly: false, host, anchor: contentWrap })
    }).not.toThrow()
    expect(find!.el.parentElement).toBe(host)
    expect(host.firstElementChild).toBe(find!.el)
  })

  it('不传锚点 → 同样降级为插到 host 最前', () => {
    const find = installDocFind({ getView: noView, readOnly: false, host })
    expect(host.firstElementChild).toBe(find.el)
  })

  it('host 为空（无子节点）→ 追加而不是抛异常', () => {
    const empty = document.createElement('div')
    const find = installDocFind({ getView: noView, readOnly: false, host: empty, anchor: null })
    expect(empty.firstElementChild).toBe(find.el)
  })
})
