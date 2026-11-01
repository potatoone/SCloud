/**
 * SCloud 自研文档格式（swd / sxl / spt）— 类型定义。
 *
 * 设计要点（docs/features/office-suite.md）：
 * - 文件为 zip 容器：manifest.json + content.json + assets/
 * - swd 的 content.json 直接存 ProseMirror 文档 JSON（schema 见 lib/office/schema.ts），
 *   编辑器、导入器、导出器共用同一模型（单一真相源）
 * - manifest.formatVersion 用于模型迁移；converterVersion 标记导入/导出器版本
 */

/** 当前模型版本（不兼容变更时递增，读取端据此做迁移） */
export const OFFICE_FORMAT_VERSION = 1

/** 当前导入/导出器版本（行为修复时递增） */
export const OFFICE_CONVERTER_VERSION = 1

export type OfficeKind = 'swd' | 'sxl' | 'spt'

export interface OfficeManifest {
  formatVersion: number
  kind: OfficeKind
  title: string
  /** 转换来源的原生文件路径（原生创建时为 null） */
  createdFrom: string | null
  /** 转换时间（ISO 8601），原生创建时为 null */
  convertedAt: string | null
  converterVersion: number
}

/**
 * swd 的文档内容 = ProseMirror 文档 JSON。
 * 结构由 lib/office/schema.ts 定义；此处以宽松类型表达，避免引入 PM 类型耦合。
 */
export type OfficeContent = Record<string, unknown>

/** 转换时将丢失 / 降级的特性（转换弹窗逐项展示） */
export interface LostFeature {
  /** i18n key（office.lost.*） */
  key: string
  count: number
}

/** 容器解析结果 */
export interface OfficeContainerData {
  manifest: OfficeManifest
  content: OfficeContent
  /** assets/ 内资源：资源名（不含 assets/ 前缀）→ 内容 */
  assets: Map<string, Blob>
}

/** 各自研格式的展示名 i18n key（编辑器标题、弹窗等使用） */
export const OFFICE_KIND_NAME_KEY: Record<OfficeKind, string> = {
  swd: 'office.kind.swd',
  sxl: 'office.kind.sxl',
  spt: 'office.kind.spt',
}
