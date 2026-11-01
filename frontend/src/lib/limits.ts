/**
 * 编辑器 / 文档体积与行列限制的统一读取入口。
 *
 * 限制值来自后端系统设置（sc_settings KV 热更），通过 /settings/public 下发、
 * 存进 systemSettingsStore；这里只负责"读 + 默认值兜底"。
 * 改动后管理员在后台改即可，前端打开文件时实时读取（无需发版）。
 *
 * 关键约定：数值型限制 0 表示"不限制"（仅对体积类有意义，行列类后端 min=1）。
 */
import { systemSettings } from '@/stores/system-settings-store'

const MB = 1024 * 1024

/** 与后端 setting schema 默认值对齐的兜底默认值（读取失败/未加载时用） */
const DEFAULTS = {
  editTextBytes: 5 * MB, // PREVIEW_MAX_TEXT
  previewDocBytes: 50 * MB, // PREVIEW_MAX_DOC
  sheetMaxRows: 5000, // SHEET_MAX_ROWS
  sheetMaxCols: 256, // SHEET_MAX_COLS
  xlsxImportRows: 2000, // XLSX_IMPORT_MAX_ROWS
  xlsxImportCols: 256, // XLSX_IMPORT_MAX_COLS
} as const

/** 从系统设置读整数（字节 / 数量），缺失或非法回退默认值；0 表示"不限制" */
function intSetting(key: string, fallback: number): number {
  const raw = systemSettings.get<unknown>(key)
  const n = typeof raw === 'number' ? raw : Number(raw)
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : fallback
}

export const limits = {
  /** 文本文件（txt/md/code）在线编辑上限，字节；0 = 不限制 */
  get editTextBytes(): number {
    return intSetting('PREVIEW_MAX_TEXT', DEFAULTS.editTextBytes)
  },
  /** docx 前端预览上限，字节；0 = 不限制 */
  get previewDocBytes(): number {
    return intSetting('PREVIEW_MAX_DOC', DEFAULTS.previewDocBytes)
  },
  /** 表格编辑行数上限（下限 1） */
  get sheetMaxRows(): number {
    return Math.max(1, intSetting('SHEET_MAX_ROWS', DEFAULTS.sheetMaxRows))
  },
  /** 表格编辑列数上限（下限 1） */
  get sheetMaxCols(): number {
    return Math.max(1, intSetting('SHEET_MAX_COLS', DEFAULTS.sheetMaxCols))
  },
  /** xlsx 导入行数截断上限（下限 1） */
  get xlsxImportRows(): number {
    return Math.max(1, intSetting('XLSX_IMPORT_MAX_ROWS', DEFAULTS.xlsxImportRows))
  },
  /** xlsx 导入列数截断上限（下限 1） */
  get xlsxImportCols(): number {
    return Math.max(1, intSetting('XLSX_IMPORT_MAX_COLS', DEFAULTS.xlsxImportCols))
  },
}
