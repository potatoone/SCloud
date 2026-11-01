import { createStore, type Store } from '@/core/store'
import type { User } from '@/types/user'

interface AuthState {
  user: User | null
  loading: boolean
}

export const authStore: Store<AuthState> = createStore<AuthState>({
  user: null,
  loading: false,
})

/** 便捷方法 */
export const auth = {
  get user() { return authStore.get().user },
  get isLoading() { return authStore.get().loading },
  setUser(user: User | null) { authStore.set({ user }) },
  setLoading(loading: boolean) { authStore.set({ loading }) },
  clear() { authStore.set({ user: null, loading: false }) },
  isAuthenticated() { return authStore.get().user !== null },
  isAdmin() { return authStore.get().user?.role === 'admin' },
}
