/**
 * 系统设置 API — KV 表热更。
 *
 * 对应后端接口（@see docs/features/admin.md、docs/configuration.md）：
 * - GET     /admin/system/settings  → 获取全部配置（扁平 KV）
 * - PATCH   /admin/system/settings  → 批量更新配置（类型校验）
 * - GET     /admin/system/settings/schema  → 获取配置 schema（类型/范围/默认/校验器）
 * - POST    /admin/system/refresh   → 将 KV 变更刷新到内存缓存
 *
 * 分层原则：
 * - 核心基础设施类（DB/缓存/存储/日志/TLS）只支持重启生效，不在 KV 表中；
 * - 业务类（功能开关/UI 站点名/限流/最大文件/回收站保留等）存于 sc_settings KV 表，可热更。
 *
 * 所有方法基于 lib/api/client.ts 封装，自动处理 token 刷新与错误解包。
 * 需 admin 权限（后端校验）。
 */
import { client } from '@/lib/api/client'

// ============================================================
// 类型定义（与后端 setting_service.go 契约一致）
// ============================================================

/** 设置项值类型 */
export type SettingType = 'bool' | 'int' | 'string' | 'list'

/**
 * 设置项归属的进程。
 *
 * 所有配置存同一张 KV 表，但**管理它的页面不同**：
 * `core` 归系统设置页，其余三个归各自独立的进程面板。
 * 由后端按 key 前缀推导后下发（见 setting_service.assignGroups），
 * 前端不再自己维护 key 清单 —— 那正是"同一项在两处都能改、标签各写一套"的成因。
 */
export type SettingGroup = 'core' | 'scanner' | 'stats' | 'indexer' | 'file'

/** 设置项元信息（对应后端 SettingMeta） */
export interface SettingMeta {
  /** 设置键名（点分命名空间，如 'site.name'） */
  key: string
  /** 描述 */
  desc: string
  /** 值类型 */
  type: SettingType
  /** 数值类型的最小值；null 表示不限 */
  min: number | null
  /** 数值类型的最大值；null 表示不限 */
  max: number | null
  /** 元素校验器（正则/枚举，用于 string/list 类型） */
  elemValidator: string
  /** 默认值（字符串形式） */
  default: string
  /** 归属进程。据此决定渲染在哪个页面 */
  group: SettingGroup
  /**
   * 敏感项（凭据或凭据派生值，如锁屏 PIN 哈希、第三方 API Key）。
   * 后端不会明文下发其值（GET 返回占位符），因此前端：
   * - 渲染为密码框；
   * - 「留空 = 不修改」（不要把占位符原样回传，那会被后端当作"不修改"，
   *   但用户若手动清空则视为清除该配置）。
   */
  sensitive?: boolean
}

/** 后端 GetSettings 原始响应（{ settings: [{key, value}], etag }） */
interface SettingsResponse {
  settings: { key: string; value: unknown }[]
  etag: string
}

/** 系统设置 KV（扁平 key-value，value 由后端以字符串形式返回） */
export type SystemSettings = Record<string, string>

/** 批量更新请求体（仅包含需要变更的键） */
export type SystemSettingsPatch = Record<string, string>

/** 配置 schema 响应（OPTIONS 返回，key → meta 映射） */
export type SettingSchemaMap = Record<string, SettingMeta>

/** 内存缓存刷新响应 */
export interface RefreshResult {
  /** 刷新是否成功 */
  ok: boolean
  /** 当前 ETag（变更标识） */
  etag: string
}

// ============================================================
// 常用设置键（与 stores/system-settings-store.ts 的 SETTING_KEYS 对齐）
// ============================================================

/** 业务配置常用键名（避免拼写错误） */
export const SETTING_KEY = {
  /** 允许注册 */
  userRegistration: 'USER_REGISTRATION',
  /** 是否开启版本控制 */
  versioningEnabled: 'VERSIONING_ENABLED',
  /** 文本编辑上限（字节） */
  previewMaxText: 'PREVIEW_MAX_TEXT',
  /** 回收站保留天数 */
  recycleExpireDays: 'RECYCLE_EXPIRE_DAYS',
  /** WebDAV 锁超时秒 */
  webdavLockTtl: 'WEBDAV_LOCK_TTL',
  /** 站点名 */
  brandName: 'BRAND_NAME',
  /** 允许预览的图片格式（逗号分离） */
  allowedList: 'ALLOWED_LIST',
  // ---- 扫描器 ----
  /** 扫描器运行间隔 */
  scannerInterval: 'SCANNER_INTERVAL',
  /** 扫描器回收站过期天数 */
  scannerRecycleExpireDays: 'SCANNER_RECYCLE_EXPIRE_DAYS',
  /** 每节点最大版本数 */
  scannerVersionMaxPerNode: 'SCANNER_VERSION_MAX_PER_NODE',
  /** 版本保留小时数 */
  scannerVersionTTLHours: 'SCANNER_VERSION_TTL_HOURS',
  /** 每批扫描条数 */
  scannerBatchSize: 'SCANNER_BATCH_SIZE',
  /** 扫描器只扫描不删除 */
  scannerDryRun: 'SCANNER_DRY_RUN',
  // ---- 统计器 ----
  /** 统计器主轮询间隔 */
  statsInterval: 'STATS_INTERVAL',
  /** 用户统计间隔 */
  statsUserInterval: 'STATS_USER_INTERVAL',
  /** 存储统计间隔 */
  statsStorageInterval: 'STATS_STORAGE_INTERVAL',
  /** 文件类型统计间隔 */
  statsFileTypeInterval: 'STATS_FILE_TYPE_INTERVAL',
  /** 系统统计间隔 */
  statsSystemInterval: 'STATS_SYSTEM_INTERVAL',
  // ---- 索引服务 ----
  /** 索引增量同步间隔 */
  indexerSyncInterval: 'INDEXER_SYNC_INTERVAL',
  /** 索引同步每批拉取条数 */
  indexerBatchSize: 'INDEXER_BATCH_SIZE',
  // ---- 锁屏 ----
  /** 自动锁屏时间（分钟，0=不自动锁屏） */
  autoLockMinutes: 'AUTO_LOCK_MINUTES',
  // ---- 天气数据源 ----
  /** 数据源：none / qweather / openweather / custom */
  weatherProvider: 'WEATHER_PROVIDER',
  /** 数据源 API Key（仅服务端持有，不下发前端） */
  weatherApiKey: 'WEATHER_API_KEY',
  /** 自定义数据源地址（provider=custom 时使用） */
  weatherApiUrl: 'WEATHER_API_URL',
  /** 默认城市（留空由客户端传入） */
  weatherCity: 'WEATHER_CITY',
} as const

// ============================================================
// API 方法
// ============================================================

export const settingsApi = {
  /** 获取公开设置子集（无需鉴权：站点品牌/主题/自动锁屏等非敏感字段，扁平化后返回） */
  getPublic: async (signal?: AbortSignal): Promise<SystemSettings> => {
    const raw = await client.get<{ settings: Record<string, string> }>('/settings/public', { signal })
    const flat: SystemSettings = {}
    if (raw && raw.settings && typeof raw.settings === 'object') {
      for (const [key, value] of Object.entries(raw.settings)) {
        flat[key] = String(value ?? '')
      }
    }
    return flat
  },

  /** 获取全部系统设置（KV，扁平化后返回） */
  getAll: async (signal?: AbortSignal): Promise<SystemSettings> => {
    const raw = await client.get<SettingsResponse>('/admin/system/settings', { signal })
    const flat: SystemSettings = {}
    if (raw && Array.isArray(raw.settings)) {
      for (const item of raw.settings) {
        flat[item.key] = String(item.value ?? '')
      }
    }
    return flat
  },

  /** 批量更新系统设置（类型校验） */
  update: (patch: SystemSettingsPatch) =>
    client.patch<{ message: string }>('/admin/system/settings', { settings: patch }),

  /** 获取设置 schema（类型/范围/默认/归属进程）。后端路由 GET /admin/system/settings/schema */
  getSchema: async (signal?: AbortSignal): Promise<SettingSchemaMap> => {
    const arr = await client.request<SettingMeta[]>('/admin/system/settings/schema', {
      method: 'GET',
      signal,
    })
    const map: SettingSchemaMap = {}
    if (Array.isArray(arr)) {
      for (const meta of arr) {
        map[meta.key] = meta
      }
    }
    return map
  },

  /** 将 KV 变更刷新到内存缓存（使热更生效） */
  refresh: () => client.post<RefreshResult>('/admin/system/refresh'),
}

// ============================================================
// 值类型转换工具（KV 表以字符串存储，前端按类型转换）
// ============================================================

/** 将字符串值解析为对应类型的 JS 值 */
export function parseSettingValue(
  raw: string | undefined,
  type: SettingType,
): boolean | number | string | string[] {
  if (raw === undefined || raw === null || raw === '') {
    switch (type) {
      case 'bool':
        return false
      case 'int':
        return 0
      case 'list':
        return []
      default:
        return ''
    }
  }
  switch (type) {
    case 'bool':
      return raw === 'true' || raw === '1'
    case 'int': {
      const n = Number(raw)
      return Number.isFinite(n) ? Math.trunc(n) : 0
    }
    case 'list':
      return raw
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    case 'string':
    default:
      return raw
  }
}

/** 将 JS 值序列化为 KV 表字符串 */
export function serializeSettingValue(value: unknown, type: SettingType): string {
  switch (type) {
    case 'bool':
      return value ? 'true' : 'false'
    case 'int': {
      const n = typeof value === 'number' ? value : Number(value)
      return String(Number.isFinite(n) ? Math.trunc(n) : 0)
    }
    case 'list':
      return Array.isArray(value)
        ? value.join(',')
        : typeof value === 'string'
          ? value
          : ''
    case 'string':
    default:
      return value == null ? '' : String(value)
  }
}

/**
 * 校验单个设置值是否落在 schema 允许范围内。
 * @returns 错误信息；空字符串表示通过
 */
export function validateSettingValue(
  raw: string,
  meta: SettingMeta,
): string {
  switch (meta.type) {
    case 'bool':
      if (raw !== 'true' && raw !== 'false') return '布尔值必须为 true 或 false'
      return ''
    case 'int': {
      const n = Number(raw)
      if (!Number.isFinite(n) || !Number.isInteger(n))
        return '必须为整数'
      if (meta.min !== null && n < meta.min)
        return `不能小于 ${meta.min}`
      if (meta.max !== null && n > meta.max)
        return `不能大于 ${meta.max}`
      return ''
    }
    case 'list': {
      if (meta.elemValidator) {
        try {
          const re = new RegExp(meta.elemValidator)
          const items = raw
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
          for (const item of items) {
            if (!re.test(item)) return `元素 "${item}" 不符合校验规则`
          }
        } catch {
          // 校验器正则本身非法，跳过
        }
      }
      return ''
    }
    case 'string':
    default: {
      if (meta.elemValidator) {
        try {
          if (!new RegExp(meta.elemValidator).test(raw))
            return '不符合校验规则'
        } catch {
          // 校验器正则本身非法，跳过
        }
      }
      return ''
    }
  }
}
