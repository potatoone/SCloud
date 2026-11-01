/**
 * 应用接入类型 — 共享契约
 * @see docs/architecture/frontend.md
 *
 * 供 FE-APPS (app-registry / app-frame / app-launcher / iframe-app) 及
 * FE-INFRA (app-store) 共用。
 */

/** 应用渲染方式 */
export type AppRender = 'iframe' | 'builtin'

/** 应用分类 */
export type AppCategory = 'builtin' | 'custom'

/**
 * 内置应用清单。
 * 静态注册表（app-registry.ts）声明，描述每个内置应用的渲染方式与能力。
 */
export interface AppManifest {
  /** 应用标识，如 'mindmap' | 'drawio' | 'excalidraw' ... */
  id: string
  /** 显示名称 */
  name: string
  /** lucide 图标名或图片 url */
  icon: string
  /** 分类 */
  category: AppCategory
  /** 渲染方式：iframe 使用 src 加载；builtin 对应 components/apps/builtin/<id> */
  render: AppRender
  /** iframe 模式的源地址；builtin 模式可为空 */
  src?: string
  /** 默认打开参数（如目标文件路径） */
  params?: Record<string, string>
  /** 支持打开的文件扩展名白名单 */
  fileTypes?: string[]
}

/**
 * 用户自添加 iframe 应用。
 * 存储于后端（POST/GET/DELETE /user/apps），用户级持久化。
 */
export interface CustomApp {
  /** 应用 id（后端生成） */
  id: string
  /** 显示名称 */
  name: string
  /** lucide 图标名或图片 url */
  icon: string
  /** iframe src 地址 */
  url: string
  /** 是否注入云盘文件能力（通过 postMessage 暴露打开/保存 API） */
  enableFileApi?: boolean
}
