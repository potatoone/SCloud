// 注意：修改 .env.local（如切换 VITE_MOCK）后需重启 dev server 才会生效
import os from 'node:os'
import { defineConfig, loadEnv, type Plugin } from 'vite'
import { resolve } from 'path'

// 根据 office 协作服务地址与对外公开 URL 动态拼出 CSP。
// office 的 WebSocket 源必须由配置推导,而非写死域名,否则换环境后
// 协作 WS 会被浏览器 CSP 拦截(详见 index.html 的 {{CSP}} 占位)。
function officeOrigins(raw: string): string[] {
  try {
    const u = new URL(raw)
    const host = u.host
    if (u.protocol === 'https:') return [`wss://${host}`, `https://${host}`]
    return [`ws://${host}`, `http://${host}`]
  } catch {
    return []
  }
}

function buildCSP(officeUrl: string, publicUrl: string, apiUrl: string): string {
  const origins = new Set<string>(["'self'"])
  if (publicUrl) {
    try {
      const u = new URL(publicUrl)
      if (u.host) origins.add(`${u.protocol}//${u.host}`)
    } catch {
      /* 忽略非法 URL */
    }
  }
  // API 源必须一起进 connect-src：VITE_API_URL 指向远程/自定义端口时，
  // 漏掉它会被浏览器 CSP 直接拦截（表现为"所有请求 inexplicably 失败"）。
  for (const o of [...officeOrigins(officeUrl), ...officeOrigins(apiUrl)]) origins.add(o)
  const connectSrc = Array.from(origins).join(' ')
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https:",
    "media-src 'self' blob:",
    "font-src 'self' data:",
    `connect-src ${connectSrc}`,
    "worker-src 'self' blob:",
    "frame-src 'self' https:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
  ].join('; ') + ';'
}

// 注入动态 CSP 到 index.html 的 {{CSP}} 占位符。
// 开发与构建均生效,保证页面交付的 CSP 始终含正确的 office 源。
function cspPlugin(viteEnv: Record<string, string>): Plugin {
  const officeUrl = viteEnv.VITE_OFFICE_URL || 'http://localhost:8200'
  const publicUrl = viteEnv.VITE_PUBLIC_URL || 'http://localhost:8080'
  const apiUrl = viteEnv.VITE_API_URL || 'http://localhost:8080'
  const csp = buildCSP(officeUrl, publicUrl, apiUrl)
  return {
    name: 'scloud-csp',
    transformIndexHtml(html) {
      return html.replace('{{CSP}}', csp)
    },
  }
}

export default defineConfig(({ mode }) => {
  // 用 loadEnv 读 .env / .env.local：process.env 只含 shell 注入的变量，
  // 写进 .env.local 的 VITE_API_URL 不会被 process.env 看到（DR-20）。
  const viteEnv = loadEnv(mode, process.cwd(), '')
  const apiTarget = viteEnv.VITE_API_URL || 'http://localhost:8080'
  return {
  // 动态注入 CSP:把 office 协作 WS 源与公开 URL 源写进 index.html 的 {{CSP}} 占位。
  // 开发与构建均生效,office 地址由 VITE_OFFICE_URL(默认 http://localhost:8200)推导,
  // 不再写死域名,换环境无需改 index.html。
  plugins: [cspPlugin(viteEnv)],
  root: '.',
  // 依赖预构建缓存放系统 TEMP：node_modules 内的缓存目录会触发开发环境
  // 的批量删除守卫（>500 文件拒绝删除），依赖变化时 vite 无法重建缓存
  cacheDir: resolve(os.tmpdir(), 'scloud-vite-cache'),
  resolve: {
    alias: {
      '@': resolve(__dirname, 'src'),
    },
    // 强制单实例：Material Web / Lit 重复加载会导致 customElements
    // 重复 define（"md-menu has already been used"）
    dedupe: [
      '@material/web',
      'lit',
      'lit-html',
      'lit-element',
      '@lit/reactive-element',
      '@lit-labs/ssr-dom-shim',
    ],
  },
  server: {
    // 监听 0.0.0.0，允许内网设备通过 http://<lan-ip>:3000 访问
    host: true,
    port: 3000,
    proxy: {
      '/api': {
        target: apiTarget,
        changeOrigin: true,
      },
    },
  },
  optimizeDeps: {
    // 注意：不要加入 @material/web/all.js —— 应用仅通过 @/components/md
    // 按子路径导入组件，all.js 的全量预打包产物会与子路径 chunk 形成
    // 双实例，触发 customElements 重复 define。
    // @material/web 的全部子路径必须显式进入预构建：若部分子路径走源码
    // serve、部分走 deps chunk，deps 重建后页面混载新旧模块会让 md-menu
    // 等 customElements 被重复 define（"has already been used"）。
    include: [
      'lit',
      'lit/decorators.js',
      '@material/web/button/filled-button.js',
      '@material/web/button/filled-tonal-button.js',
      '@material/web/button/outlined-button.js',
      '@material/web/button/text-button.js',
      '@material/web/button/elevated-button.js',
      '@material/web/iconbutton/icon-button.js',
      '@material/web/iconbutton/filled-icon-button.js',
      '@material/web/textfield/outlined-text-field.js',
      '@material/web/textfield/filled-text-field.js',
      '@material/web/dialog/dialog.js',
      '@material/web/checkbox/checkbox.js',
      '@material/web/radio/radio.js',
      '@material/web/select/outlined-select.js',
      '@material/web/select/select-option.js',
      '@material/web/menu/menu.js',
      '@material/web/menu/menu-item.js',
      '@material/web/menu/sub-menu.js',
      '@material/web/list/list.js',
      '@material/web/list/list-item.js',
      '@material/web/divider/divider.js',
      '@material/web/switch/switch.js',
      '@material/web/slider/slider.js',
      '@material/web/chips/assist-chip.js',
      '@material/web/progress/circular-progress.js',
      '@material/web/progress/linear-progress.js',
      '@material/web/fab/fab.js',
      '@material/web/labs/segmentedbuttonset/outlined-segmented-button-set.js',
      '@material/web/labs/segmentedbutton/outlined-segmented-button.js',
    ],
  },
  build: {
    outDir: 'dist',
    sourcemap: false,
    rollupOptions: {
      input: resolve(__dirname, 'index.html'),
      // 手动分包：稳定依赖拆出独立 chunk，业务代码更新时命中长缓存。
      // 用函数形式而非包名数组：@material/web 无根入口（仅子路径导入），对象形式会解析失败。
      output: {
        manualChunks(id: string) {
          if (!id.includes('node_modules')) return undefined
          if (id.includes('@material/web')) return 'md-web'
          if (
            /[\\/]lit(-[a-z-]+)?[\\/]/.test(id) ||
            id.includes('@lit') ||
            id.includes('material-color-utilities') ||
            id.includes('spark-md5')
          ) {
            return 'vendor'
          }
          return undefined
        },
      },
    },
  },
  }
})
