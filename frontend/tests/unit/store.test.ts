/**
 * core/store 单元测试。
 *
 * 覆盖：
 * - createStore：set/get、函数式 patch、订阅/退订、浅比较去重。
 * - createPersistedStore：localStorage 恢复、partialize、节流落盘。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

import { createStore, createPersistedStore } from '@/core/store'

describe('createStore', () => {
  it('set 后 get 返回合并后的新状态', () => {
    const store = createStore({ count: 0, name: 'a' })
    store.set({ count: 1 })
    expect(store.get()).toEqual({ count: 1, name: 'a' })
  })

  it('函数式 patch 基于前一个状态计算', () => {
    const store = createStore({ count: 1 })
    store.set((prev) => ({ count: prev.count + 10 }))
    expect(store.get().count).toBe(11)
  })

  it('订阅者在状态变化时收到通知，退订后不再收到', () => {
    const store = createStore({ count: 0 })
    const fn = vi.fn()
    const unsub = store.subscribe(fn)

    store.set({ count: 1 })
    expect(fn).toHaveBeenCalledTimes(1)
    expect(fn).toHaveBeenLastCalledWith({ count: 1 })

    unsub()
    store.set({ count: 2 })
    expect(fn).toHaveBeenCalledTimes(1)
  })

  it('浅比较：patch 与当前状态全等时不通知', () => {
    const store = createStore({ count: 1 })
    const fn = vi.fn()
    store.subscribe(fn)

    store.set({ count: 1 })
    expect(fn).not.toHaveBeenCalled()

    store.set({ count: 2 })
    expect(fn).toHaveBeenCalledTimes(1)
  })
})

describe('createPersistedStore', () => {
  const KEY = 'test:persisted-store'

  beforeEach(() => {
    localStorage.removeItem(KEY)
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
    localStorage.removeItem(KEY)
  })

  it('构造时从 localStorage 恢复状态', () => {
    localStorage.setItem(KEY, JSON.stringify({ count: 42 }))
    const store = createPersistedStore(KEY, { count: 0, extra: 'x' })
    expect(store.get()).toEqual({ count: 42, extra: 'x' })
  })

  it('set 后经节流窗口写入 localStorage', () => {
    const store = createPersistedStore(KEY, { count: 0 })

    store.set({ count: 7 })
    // 节流窗口内尚未落盘
    expect(localStorage.getItem(KEY)).toBeNull()

    vi.advanceTimersByTime(1000)
    expect(JSON.parse(localStorage.getItem(KEY)!)).toEqual({ count: 7 })
  })

  it('节流窗口内多次 set 只落盘最后一次', () => {
    const store = createPersistedStore(KEY, { count: 0 })

    store.set({ count: 1 })
    store.set({ count: 2 })
    store.set({ count: 3 })
    vi.advanceTimersByTime(1000)

    expect(JSON.parse(localStorage.getItem(KEY)!)).toEqual({ count: 3 })
  })

  it('partialize 只持久化指定字段', () => {
    const store = createPersistedStore(
      KEY,
      { count: 0, secret: 'keep' },
      { partialize: (s) => ({ count: s.count }) },
    )

    store.set({ count: 5 })
    vi.advanceTimersByTime(1000)

    const raw = JSON.parse(localStorage.getItem(KEY)!) as Record<string, unknown>
    expect(raw).toEqual({ count: 5 })
    expect(raw.secret).toBeUndefined()
  })
})
