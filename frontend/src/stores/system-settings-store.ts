/**
 * System Settings Store — 系统设置 KV 缓存。
 */
import { createStore, type Store } from '@/core/store'

interface SystemSettingsState {
  settings: Record<string, unknown>
  loaded: boolean
}

export const systemSettingsStore: Store<SystemSettingsState> = createStore<SystemSettingsState>({
  settings: {},
  loaded: false,
})

export const systemSettings = {
  get settings() { return systemSettingsStore.get().settings },
  get loaded() { return systemSettingsStore.get().loaded },

  setAll(settings: Record<string, unknown>) {
    systemSettingsStore.set({ settings, loaded: true })
  },

  update(key: string, value: unknown) {
    systemSettingsStore.set((s) => ({
      settings: { ...s.settings, [key]: value },
    }))
  },

  patch(patch: Record<string, unknown>) {
    systemSettingsStore.set((s) => ({
      settings: { ...s.settings, ...patch },
    }))
  },

  get<T = unknown>(key: string, fallback?: T): T {
    const val = systemSettingsStore.get().settings[key]
    return (val ?? fallback) as T
  },

  clear() {
    systemSettingsStore.set({ settings: {}, loaded: false })
  },
}

/** 常用系统设置 key 常量 */
export const SETTING_KEYS = {
  siteName: 'site.name',
  siteDescription: 'site.description',
  allowRegister: 'security.allow_register',
  defaultStorage: 'storage.default',
  oauthProviders: 'oauth.providers',
  maxUploadSize: 'upload.max_size',
  recycleRetention: 'recycle.retention_days',
} as const
