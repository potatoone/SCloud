/**
 * 简易状态管理 — 基于 Observable 模式，无框架依赖。
 *
 * 用法:
 *   const store = createStore({ count: 0 })
 *   store.set({ count: 1 })
 *   store.subscribe((state) => console.log(state))
 *   store.get().count // 1
 */

interface SubscribeFn<T> {
  (state: T): void
}

export interface Store<T> {
  get(): T
  set(partial: Partial<T> | ((prev: T) => Partial<T>)): void
  subscribe(fn: SubscribeFn<T>): () => void
}

/**
 * 内部构造器：接受一个 onSet 回调，在状态真正变化（浅比较通过）后调用。
 * 供 createStore（空回调）与 createPersistedStore（克隆 + 节流持久化）共用，
 * 避免此前"先 createStore 再运行时重写 store.set"导致类型系统不可见的问题。
 */
function createStoreWith<T extends object>(
  initial: T,
  onSet: (state: T) => void,
): Store<T> {
  let state = { ...initial }
  const listeners = new Set<SubscribeFn<T>>()

  return {
    get() {
      return state
    },
    set(partial) {
      const patch =
        typeof partial === 'function' ? partial(state) : partial
      // 浅比较：patch 键值与当前 state 全等则跳过，避免无意义的通知（高频进度更新场景）
      let changed = false
      for (const k of Object.keys(patch) as (keyof T)[]) {
        if (!Object.is(state[k], patch[k])) {
          changed = true
          break
        }
      }
      if (!changed) return
      state = { ...state, ...patch }
      // 单个监听器抛错不能中断其余监听器，也不能阻断 onSet（持久化落盘）
      listeners.forEach((fn) => {
        try {
          fn(state)
        } catch (err) {
          console.error('[store] listener error:', err)
        }
      })
      onSet(state)
    },
    subscribe(fn) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
  }
}

export function createStore<T extends object>(initial: T): Store<T> {
  return createStoreWith(initial, () => {})
}

/** 持久化 store 选项 */
export interface PersistOptions<T> {
  /** 仅持久化部分字段（默认持久化全部） */
  partialize?: (state: T) => Partial<T>
  /** 自定义反序列化（如 Set 恢复） */
  deserialize?: (raw: Record<string, unknown>) => Partial<T>
  /** 自定义序列化（如 Set 转数组） */
  serialize?: (state: T) => Record<string, unknown>
}

/** 持久化写入节流间隔（trailing：窗口内多次 set 只写最后一次） */
const PERSIST_THROTTLE_MS = 1000

/** 全局 flush 监听器注册标记（beforeunload + visibilitychange，仅注册一次） */
let flushListenersInstalled = false
/** 待 flush 的持久化写入器集合 */
const pendingFlushers = new Set<() => void>()

function installFlushListeners(): void {
  if (flushListenersInstalled) return
  flushListenersInstalled = true
  // 无 window / document 时（Node 下的协作协议测试直接 import 生产模块）没有
  // 可监听的对象，跳过即可 —— 不然 import 一个用了持久化的 store 就会
  // ReferenceError，而那些用例要测的恰恰是生产 collab.ts 的真实行为。
  // 落盘本身在 flush() 里已被 try/catch 兜住，跳过监听只是"不额外触发 flush"。
  if (typeof window === 'undefined' || typeof document === 'undefined') return
  const flushAll = () => {
    for (const flush of pendingFlushers) flush()
  }
  window.addEventListener('beforeunload', flushAll)
  document.addEventListener('visibilitychange', () => {
    // 页面进入隐藏态时立即落盘，防止数据滞留内存
    if (document.visibilityState === 'hidden') flushAll()
  })
}

/** 从 localStorage 恢复状态（失败时回退 initial） */
function restoreState<T extends object>(
  key: string,
  initial: T,
  options?: PersistOptions<T>,
): T {
  let stored: T = { ...initial }
  try {
    const raw = localStorage.getItem(key)
    if (raw) {
      const parsed = JSON.parse(raw)
      if (options?.deserialize) {
        const custom = options.deserialize(parsed)
        stored = { ...initial, ...custom }
      } else {
        // partialize 模式与全量模式：存储的字段合并到 initial
        stored = { ...initial, ...parsed }
      }
    }
  } catch {
    // ignore
  }
  return stored
}

/**
 * 持久化 store（localStorage）。
 *
 * 支持 partialize（仅持久化部分字段）和自定义序列化/反序列化。
 * 持久化写入经 1s 节流（trailing）；beforeunload / 页面隐藏时立即 flush。
 *
 * 实现：直接构造带持久化的 store（onSet 中调度节流写入），
 * 不再在构造后运行时重写 set，从而避免类型系统不可见。
 */
export function createPersistedStore<T extends object>(
  key: string,
  initial: T,
  options?: PersistOptions<T>,
): Store<T> {
  const stored = restoreState(key, initial, options)

  const serializeState = (state: T): unknown => {
    if (options?.serialize) return options.serialize(state)
    if (options?.partialize) return options.partialize(state)
    return state
  }

  let latestState: T = stored
  let writeTimer: ReturnType<typeof setTimeout> | null = null

  /** 立即落盘（取最近一次状态） */
  const flush = (): void => {
    if (writeTimer !== null) {
      clearTimeout(writeTimer)
      writeTimer = null
    }
    try {
      localStorage.setItem(key, JSON.stringify(serializeState(latestState)))
    } catch {
      // ignore
    }
  }

  // 节流写入（trailing）：1s 窗口内多次 set 只落盘最后一次
  const scheduleFlush = (state: T): void => {
    latestState = state
    if (writeTimer !== null) clearTimeout(writeTimer)
    writeTimer = setTimeout(() => {
      writeTimer = null
      flush()
    }, PERSIST_THROTTLE_MS)
  }

  const store = createStoreWith(stored, scheduleFlush)

  // 稳定的 flusher 引用（每个 store 仅注册一次，避免 Set 无限增长）
  pendingFlushers.add(flush)
  installFlushListeners()

  return store
}
