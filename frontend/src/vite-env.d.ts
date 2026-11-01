/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_API_URL?: string
  readonly VITE_API_PREFIX?: string
  readonly VITE_DIRECT_API_URL?: string
  readonly VITE_APP_NAME?: string
  readonly VITE_MOCK?: string
  readonly VITE_DEFAULT_LOCALE?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}
