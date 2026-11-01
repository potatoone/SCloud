/**
 * 房间快照持久化 — 把 Y.Doc 压缩快照写回主后端、重建时拉取回填。
 *
 * 动机：本服务是纯内存中继，房间空闲销毁后内存态即丢失。对「纯 viewer 房间」
 * 而言 viewer 无法用 sync step2 回填空房间，会导致重建后内容缺失/重复（见
 * room.ts）。这里在房间销毁时把 `Y.encodeStateAsUpdate` 的紧凑快照（无墓碑，
 * 顺带压缩）交给主后端 Redis 暂存，房间重建时回填 —— 内容不丢，且长期编辑
 * 累积的墓碑在每次销毁/重建循环中被压缩。
 *
 * 未配置 SCLOUD_OFFICE_BACKEND 时退化为纯内存（调用方无需感知）。
 *
 * 并发语义（重要）：
 * 「销毁写快照」与「重建读快照」是两个可能重叠的异步动作 —— 一次迟到的
 * destroy 可能把**旧快照**写回，覆盖掉更新的一次保存，表现为房间重建后内容
 * 回退到旧版本。旧实现没有任何版本/条件写保护，两次 save 之间也无法判定先后。
 * 现在为每个房间维护单调递增的版本号，写入时带上版本、读取时返回版本，
 * 由调用方（room.ts）用「自己持有的版本」与「读到的版本」比较，拒绝回填
 * 比自己更旧的快照。
 */
import { config } from './config'

/** 内部快照端点 URL；未配置后端返回 null */
function snapshotURL(path: string): string | null {
  if (!config.backend) return null
  return `${config.backend}/api/v1/internal/office/snapshot?path=${encodeURIComponent(path)}`
}

/**
 * 房间快照版本号：房间路径 → 已写过/读到的最大版本。
 *
 * 只在本进程内递增，用于给同一房间的多次 save 定序；进程重启后从 0 重新
 * 计数，此时若 Redis 里已有旧快照，读取方会因版本回退而拒绝使用它 ——
 * 相比"静默回填旧内容"，宁可让房间从空开始重新同步（内容由客户端直接
 * 回写主后端，不会真的丢失）。
 */
const versions = new Map<string, number>()

/** 取下一个版本号（从 1 开始，0 保留为"无版本"） */
function nextVersion(path: string): number {
  const v = (versions.get(path) ?? 0) + 1
  versions.set(path, v)
  return v
}

/** 记录"读到"的版本，保证后续写入一定大于它 */
function observeVersion(path: string, v: number): void {
  if (v > (versions.get(path) ?? 0)) versions.set(path, v)
}

export interface LoadedSnapshot {
  data: Uint8Array
  /** 快照自带版本；调用方用它判断是否比自己当前状态更新 */
  version: number
}

/**
 * 保存房间快照（best-effort：失败只记日志，不影响协作主流程）。
 * @returns 实际写入的版本号；未配置后端时返回 0
 */
export async function saveSnapshot(path: string, data: Uint8Array): Promise<number> {
  const url = snapshotURL(path)
  if (!url) return 0
  const version = nextVersion(path)
  try {
    const res = await fetch(url, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-Office-Secret': config.secret,
        // 版本随写请求带出：后端可据此丢弃迟到的旧版本写入。
        'X-Office-Snapshot-Version': String(version),
      },
      // TS 5.7+ 的 Uint8Array 泛型与 undici BodyInit 不兼容，这里做一次安全断言
      body: data as unknown as BodyInit,
    })
    if (!res.ok) console.warn(`[snapshot] save failed ${path}: HTTP ${res.status}`)
  } catch (err) {
    console.warn(`[snapshot] save error ${path}:`, err instanceof Error ? err.message : err)
  }
  return version
}

/**
 * 拉取房间快照；不存在 / 已失效 / 未配置后端返回 null。
 *
 * 返回体里的版本号会写入本地 versions 表，确保本房间后续的 save 一定大于它，
 * 不会出现"读到 v5 后又以 v3 写回"的倒退。
 */
export async function loadSnapshot(path: string): Promise<LoadedSnapshot | null> {
  const url = snapshotURL(path)
  if (!url) return null
  try {
    const res = await fetch(url, {
      headers: { 'X-Office-Secret': config.secret },
    })
    if (!res.ok) return null
    const buf = await res.arrayBuffer()
    if (buf.byteLength === 0) return null

    const raw = res.headers.get('X-Office-Snapshot-Version')
    const version = raw ? Number.parseInt(raw, 10) : 0
    if (Number.isFinite(version) && version > 0) observeVersion(path, version)
    return { data: new Uint8Array(buf), version }
  } catch (err) {
    console.warn(`[snapshot] load error ${path}:`, err instanceof Error ? err.message : err)
    return null
  }
}

/**
 * 判断一次读到的快照是否足够新，值得回填。
 * @param path 房间路径
 * @param version 读到的快照版本
 * @param floor 调用方当前已知的最低可接受版本（通常为本房间已写过的最大版本）
 */
export function isSnapshotFresh(path: string, version: number, floor: number): boolean {
  if (version <= 0) return false
  return version >= floor
}

/** 房间销毁时清理本地版本计数，避免 Map 无界增长 */
export function forgetSnapshotVersion(path: string): void {
  versions.delete(path)
}
