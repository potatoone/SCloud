/**
 * Markdown 渲染 — markdown-it + highlight.js（按需语言）。
 *
 * 用于编辑器页 md 文件的「分屏预览 / 预览模式」。
 * 对外只需一个 API：await renderMarkdown(src) → HTML 字符串。
 *
 * 安全：markdown-it 关闭内联 HTML（html: false），源码中的
 * <script> 等标签会以纯文本转义输出，避免 XSS。
 *
 * 高亮：highlight.js 核心 + 常用语言静态映射表（Vite 逐语言分包）。
 * markdown-it 的 highlight 回调是同步的，因此渲染前先扫描并
 * 加载文档中代码块用到的语言（缓存，重复渲染不重复加载）。
 */
import type MarkdownItCtor from 'markdown-it'
import type { HLJSApi, LanguageFn } from 'highlight.js'

/** markdown-it 实例类型（其包类型导出为 `export = const`，需经 typeof 取构造器） */
type MarkdownItInstance = InstanceType<typeof MarkdownItCtor>

/** 常用语言加载表（静态可分析 → Vite 按需分包，未用到的语言不下载） */
const LANGUAGE_LOADERS: Record<string, () => Promise<{ default: LanguageFn }>> = {
  javascript: () => import('highlight.js/lib/languages/javascript'),
  typescript: () => import('highlight.js/lib/languages/typescript'),
  json: () => import('highlight.js/lib/languages/json'),
  xml: () => import('highlight.js/lib/languages/xml'),
  css: () => import('highlight.js/lib/languages/css'),
  markdown: () => import('highlight.js/lib/languages/markdown'),
  yaml: () => import('highlight.js/lib/languages/yaml'),
  bash: () => import('highlight.js/lib/languages/bash'),
  python: () => import('highlight.js/lib/languages/python'),
  java: () => import('highlight.js/lib/languages/java'),
  c: () => import('highlight.js/lib/languages/c'),
  cpp: () => import('highlight.js/lib/languages/cpp'),
  csharp: () => import('highlight.js/lib/languages/csharp'),
  go: () => import('highlight.js/lib/languages/go'),
  rust: () => import('highlight.js/lib/languages/rust'),
  php: () => import('highlight.js/lib/languages/php'),
  ruby: () => import('highlight.js/lib/languages/ruby'),
  kotlin: () => import('highlight.js/lib/languages/kotlin'),
  swift: () => import('highlight.js/lib/languages/swift'),
  sql: () => import('highlight.js/lib/languages/sql'),
  dockerfile: () => import('highlight.js/lib/languages/dockerfile'),
  ini: () => import('highlight.js/lib/languages/ini'),
  diff: () => import('highlight.js/lib/languages/diff'),
}

/** 源码语言标记 → hljs 语言名（别名归一） */
const LANGUAGE_ALIAS: Record<string, string> = {
  js: 'javascript',
  jsx: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  ts: 'typescript',
  tsx: 'typescript',
  html: 'xml',
  htm: 'xml',
  svg: 'xml',
  vue: 'xml',
  sh: 'bash',
  shell: 'bash',
  zsh: 'bash',
  console: 'bash',
  py: 'python',
  yml: 'yaml',
  'c++': 'cpp',
  'c#': 'csharp',
  cs: 'csharp',
  golang: 'go',
  rs: 'rust',
  kt: 'kotlin',
  md: 'markdown',
  toml: 'ini',
  conf: 'ini',
}

/** 单文档最多预加载的语言数（防滥用） */
const MAX_PRELOAD_LANGS = 12

let md: MarkdownItInstance | null = null
let hljs: HLJSApi | null = null
let mdReady: Promise<void> | null = null
const registeredLangs = new Set<string>()

/** 从源码提取代码块标记语言（```lang 与 ~~~lang） */
function extractFenceLanguages(src: string): string[] {
  const langs = new Set<string>()
  const re = /(?:^|\n)[ \t]*(?:```|~~~)[ \t]*([\w#+.-]+)/g
  let m: RegExpExecArray | null
  while ((m = re.exec(src)) && langs.size < MAX_PRELOAD_LANGS) {
    const name = LANGUAGE_ALIAS[m[1].toLowerCase()] ?? m[1].toLowerCase()
    if (LANGUAGE_LOADERS[name]) langs.add(name)
  }
  return [...langs]
}

/** 初始化 markdown-it（幂等） */
async function ensureMarkdownIt(): Promise<void> {
  if (mdReady) return mdReady
  mdReady = (async () => {
    const [{ default: MarkdownItCtor }, core] = await Promise.all([
      import('markdown-it'),
      import('highlight.js/lib/core'),
    ])
    hljs = core.default
    md = new MarkdownItCtor({
      html: false, // 安全：不解析内联 HTML
      linkify: true,
      breaks: false,
      highlight: (code, lang) => {
        const language = lang ? (LANGUAGE_ALIAS[lang] ?? lang) : ''
        if (language && hljs && hljs.getLanguage(language)) {
          try {
            return hljs.highlight(code, { language, ignoreIllegals: true }).value
          } catch {
            /* 回退默认转义 */
          }
        }
        return ''
      },
    })
  })()
  return mdReady
}

/** 按需加载并注册代码块语言（幂等，失败静默忽略） */
async function preloadLanguages(langs: string[]): Promise<void> {
  const pending = langs.filter((l) => !registeredLangs.has(l))
  if (pending.length === 0) return
  await Promise.all(
    pending.map(async (name) => {
      try {
        const mod = await LANGUAGE_LOADERS[name]()
        hljs?.registerLanguage(name, mod.default)
        registeredLangs.add(name)
      } catch {
        /* 忽略加载失败的语言 */
      }
    }),
  )
}

/** 渲染 Markdown 为 HTML（自动预加载文档中的代码块语言） */
export async function renderMarkdown(src: string): Promise<string> {
  await ensureMarkdownIt()
  await preloadLanguages(extractFenceLanguages(src))
  return md!.render(src)
}
