/**
 * App Store — 用户自添加应用状态管理。
 *
 * 管理自添加应用列表（customApps）与应用排序（order）。
 * - customApps 从后端 /user/apps 加载，由 load/add/update/remove 维护。
 * - order 为客户端偏好，持久化到 localStorage。
 */
import { createPersistedStore, type Store } from '@/core/store'
import {
  appsApi,
  type CustomApp,
  type CreateCustomAppReq,
  type UpdateCustomAppReq,
} from '@/lib/api/apps'
import { t } from '@/stores/i18n-store'

interface AppState {
  customApps: CustomApp[]
  order: string[]
  loaded: boolean
  loading: boolean
  error: string | null
}

export const appStore: Store<AppState> = createPersistedStore<AppState>(
  'scloud-app-store',
  {
    customApps: [],
    order: [],
    loaded: false,
    loading: false,
    error: null,
  },
  {
    // 仅持久化排序
    partialize: (state) => ({ order: state.order }),
  },
)

export const apps = {
  get customApps() { return appStore.get().customApps },
  get order() { return appStore.get().order },
  get loaded() { return appStore.get().loaded },
  get loading() { return appStore.get().loading },
  get error() { return appStore.get().error },

  /** 加载自添加应用列表 */
  async load() {
    const state = appStore.get()
    if (state.loaded || state.loading) return
    appStore.set({ loading: true, error: null })
    try {
      const list = await appsApi.list()
      appStore.set({ customApps: list, loaded: true, loading: false })
    } catch (e) {
      appStore.set({
        loading: false,
        error: e instanceof Error ? e.message : t('common.loadFailed'),
      })
    }
  },

  /** 添加自添加应用 */
  async add(app: CreateCustomAppReq) {
    appStore.set({ loading: true, error: null })
    try {
      const created = await appsApi.create(app)
      appStore.set((s) => ({
        customApps: [created, ...s.customApps],
        order: [created.id, ...s.order.filter((id) => id !== created.id)],
        loading: false,
      }))
    } catch (e) {
      appStore.set({
        loading: false,
        error: e instanceof Error ? e.message : t('common.createFailed'),
      })
      throw e
    }
  },

  /** 更新自添加应用 */
  async update(id: string, patch: UpdateCustomAppReq) {
    appStore.set({ loading: true, error: null })
    try {
      await appsApi.update(id, patch)
      appStore.set((s) => ({
        customApps: s.customApps.map((a) => (a.id === id ? { ...a, ...patch } : a)),
        loading: false,
      }))
    } catch (e) {
      appStore.set({
        loading: false,
        error: e instanceof Error ? e.message : t('common.updateFailed'),
      })
      throw e
    }
  },

  /** 删除自添加应用 */
  async remove(id: string) {
    appStore.set({ loading: true, error: null })
    try {
      await appsApi.remove(id)
      appStore.set((s) => ({
        customApps: s.customApps.filter((a) => a.id !== id),
        order: s.order.filter((oid) => oid !== id),
        loading: false,
      }))
    } catch (e) {
      appStore.set({
        loading: false,
        error: e instanceof Error ? e.message : t('common.deleteFailed'),
      })
      throw e
    }
  },

  /** 重新排序 */
  reorder(order: string[]) {
    appStore.set({ order })
  },
}
