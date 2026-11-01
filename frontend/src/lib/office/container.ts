/**
 * 自研文档容器读写（zip）。
 *
 * 容器结构（docs/features/office-suite.md）：
 * - manifest.json：formatVersion / kind / title / createdFrom / convertedAt / converterVersion
 * - content.json：文档内容（swd = ProseMirror JSON）
 * - assets/<name>：图片等资源
 */
import JSZip from 'jszip'
import {
  OFFICE_CONVERTER_VERSION,
  OFFICE_FORMAT_VERSION,
  type OfficeContainerData,
  type OfficeContent,
  type OfficeKind,
  type OfficeManifest,
} from './types'

const MANIFEST_FILE = 'manifest.json'
const CONTENT_FILE = 'content.json'
const ASSETS_DIR = 'assets'

/**
 * 解压限额 —— 容器的字节在浏览器里解压，而入口侧不保证大小
 * （上传默认不限大小；覆盖保存才限 64MB）。没有这些闸门时，
 * 精心构造的小体积 .swd/.sxl/.spt 能解出数十 GB，直接把标签页 OOM。
 */
/** 条目总数上限（正常容器 = 1 manifest + 1 content + 若干资产） */
const MAX_ENTRIES = 2000
/** 单条目（content.json / 单张资产）解压上限 */
const MAX_ENTRY_BYTES = 64 * 1024 * 1024
/** 全部资产解压总量上限 */
const MAX_TOTAL_ASSET_BYTES = 256 * 1024 * 1024

/** 读 zip 条目的解压后大小（在中央目录里，不需要真正解压） */
function uncompressedSize(entry: object): number {
  const data = (entry as { _data?: { uncompressedSize?: number } })._data
  const size = data?.uncompressedSize
  return typeof size === 'number' && Number.isFinite(size) && size > 0 ? size : 0
}

const OFFICE_KINDS = new Set<OfficeKind>(['swd', 'sxl', 'spt'])

/**
 * manifest 结构校验：畸形 manifest 之前会被原样透传，编辑器随后在
 * `doc.sheets[i]` / `doc.slides[i]` 等处抛错（表现为"莫名其妙的加载失败"）。
 */
function assertManifest(value: unknown): asserts value is OfficeManifest {
  const m = value as Partial<OfficeManifest> | null
  if (!m || typeof m !== 'object' || !OFFICE_KINDS.has(m.kind as OfficeKind)) {
    throw new Error('invalid office container manifest')
  }
}

/** 解析容器（zip 字节 → manifest / content / assets） */
export async function readOfficeContainer(data: ArrayBuffer): Promise<OfficeContainerData> {
  const zip = await JSZip.loadAsync(data)

  // 条目数 / 单条目大小闸门：只读中央目录，不触发解压
  const entries = Object.values(zip.files)
  if (entries.length > MAX_ENTRIES) throw new Error('office container has too many entries')
  for (const entry of entries) {
    if (!entry.dir && uncompressedSize(entry) > MAX_ENTRY_BYTES) {
      throw new Error('office container entry too large')
    }
  }

  const manifestFile = zip.file(MANIFEST_FILE)
  const contentFile = zip.file(CONTENT_FILE)
  if (!manifestFile || !contentFile) {
    throw new Error('invalid office container')
  }
  const manifest = JSON.parse(await manifestFile.async('string')) as OfficeManifest
  assertManifest(manifest)
  const content = JSON.parse(await contentFile.async('string')) as OfficeContent
  // 数组也满足 typeof 'object'，但对三个编辑器都无意义（取值会全 undefined）
  if (!content || typeof content !== 'object' || Array.isArray(content)) {
    throw new Error('invalid office container content')
  }

  // assets：收集为名 → Blob（异步任务统一等待；累计超限即中止）
  const assets = new Map<string, Blob>()
  const pending: Promise<void>[] = []
  let assetTotal = 0
  zip.forEach((path, entry) => {
    if (entry.dir || !path.startsWith(`${ASSETS_DIR}/`)) return
    assetTotal += uncompressedSize(entry)
    if (assetTotal > MAX_TOTAL_ASSET_BYTES) throw new Error('office container assets too large')
    const name = path.slice(ASSETS_DIR.length + 1)
    pending.push(
      entry.async('blob').then((blob) => {
        assets.set(name, blob)
      }),
    )
  })
  await Promise.all(pending)

  return { manifest, content, assets }
}

/**
 * 构建容器（manifest / content / assets → zip Blob）。
 * 保存时传入现有 manifest 以保留 createdFrom / convertedAt / converterVersion。
 */
export async function buildOfficeContainer(
  manifest: OfficeManifest,
  content: OfficeContent,
  assets: Map<string, Blob> = new Map(),
): Promise<Blob> {
  const zip = new JSZip()
  zip.file(
    MANIFEST_FILE,
    JSON.stringify(
      { ...manifest, formatVersion: manifest.formatVersion } satisfies OfficeManifest,
    ),
  )
  zip.file(CONTENT_FILE, JSON.stringify(content))
  for (const [name, blob] of assets) {
    zip.file(`${ASSETS_DIR}/${name}`, blob)
  }
  return zip.generateAsync({ type: 'blob', compression: 'DEFLATE' })
}

/** 便捷构造：转换产物/新建文档的初始 manifest */
export function makeManifest(
  kind: OfficeKind,
  title: string,
  createdFrom: string | null,
): OfficeManifest {
  return {
    formatVersion: OFFICE_FORMAT_VERSION,
    kind,
    title,
    createdFrom,
    convertedAt: createdFrom ? new Date().toISOString() : null,
    converterVersion: OFFICE_CONVERTER_VERSION,
  }
}

/** 按扩展名判断是否自研文档格式 */
export function isOfficeSuiteExt(ext: string): boolean {
  return ext === 'swd' || ext === 'sxl' || ext === 'spt'
}
