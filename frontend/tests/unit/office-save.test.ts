/**
 * office 单机保存（office-save.ts）的乐观锁错误处理单元测试。
 *
 * 为什么单独立一条：R8 P2-3 的根因是"前端全仓不认 4006"——缺基准与冲突(3005)
 * 都是"本地基准不可用"，处置却必须不同（前者要刷新后重试，后者要交回用户确认），
 * 分叉写在四个编辑器里，靠肉眼无法保证口径一致。这里把分叉锁死在契约层面：
 *   - 4006：刷新基准 → 立即重试一次 → 成功即视为已保存
 *   - 3005：刷新基准 → 不自动重试（避免覆盖另一端刚写入的内容）
 *   - 刷新拿不到基准：一律不重试（否则变成 800ms 一轮的空转循环）
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@/types/api'

import {
  ERR_CODE_FILE_CONFLICT,
  ERR_CODE_FILE_TOO_LARGE,
  isStaleBaseError,
  saveOfficeContent,
} from '@/components/office/office-save'
import { filesApi } from '@/lib/api/files'
import { showTitlebarHint } from '@/components/titlebar-hint'

vi.mock('@/lib/api/files', () => ({
  filesApi: {
    putBinary: vi.fn(),
    properties: vi.fn(),
  },
}))

vi.mock('@/components/titlebar-hint', () => ({
  showTitlebarHint: vi.fn(),
}))

vi.mock('@/lib/office/container', () => ({
  buildOfficeContainer: vi.fn(async () => new Blob(['x'])),
}))

vi.mock('@/stores/i18n-store', () => ({
  t: (key: string) => key,
}))

const OLD_BASE = '2026-01-01T00:00:00Z'
const NEW_BASE = '2026-02-02T00:00:00Z'

const putBinary = vi.mocked(filesApi.putBinary)
const properties = vi.mocked(filesApi.properties)
const hint = vi.mocked(showTitlebarHint)

function opts(baseUpdatedAt: string | undefined) {
  return {
    path: '/docs/a.swd',
    manifest: { title: 'a', converterVersion: 1 } as never,
    content: {} as Record<string, unknown>,
    collectUsedAssets: () => {},
    baseUpdatedAt,
    onSuccess: vi.fn(),
  }
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('isStaleBaseError', () => {
  it('OSV-001: 3005 冲突 / 4006 缺基准都需要刷新基准', () => {
    expect(isStaleBaseError(new ApiError(3005, '冲突'))).toBe(true)
    expect(isStaleBaseError(new ApiError(4006, '缺基准', 400))).toBe(true)
  })

  it('OSV-002: 超限等其它错误不刷新基准重试', () => {
    expect(isStaleBaseError(new ApiError(ERR_CODE_FILE_TOO_LARGE, '过大', 400))).toBe(false)
    expect(isStaleBaseError(new Error('network'))).toBe(false)
    expect(isStaleBaseError(undefined)).toBe(false)
  })
})

describe('saveOfficeContent 的基准处理', () => {
  it('OSV-003: 命中 4006 → 刷新基准后重试一次并成功', async () => {
    putBinary.mockRejectedValueOnce(new ApiError(4006, '缺少乐观锁基准', 400))
    putBinary.mockResolvedValueOnce({ updatedAt: NEW_BASE, size: 1 })
    properties.mockResolvedValue({ updatedAt: NEW_BASE } as never)

    const o = opts(undefined)
    await expect(saveOfficeContent(o)).resolves.toBe(true)

    expect(properties).toHaveBeenCalledTimes(1)
    expect(putBinary).toHaveBeenCalledTimes(2)
    // 第二次 PUT 必须带上刷新出来的基准，否则重试同样会被 4006 拒绝
    expect(putBinary.mock.calls[1][2]).toBe(NEW_BASE)
    expect(o.onSuccess).toHaveBeenLastCalledWith(NEW_BASE)
    expect(hint).not.toHaveBeenCalled()
  })

  it('OSV-004: 4006 但刷不出基准 → 只写一次，不空转重试', async () => {
    putBinary.mockRejectedValue(new ApiError(4006, '缺少乐观锁基准', 400))
    properties.mockRejectedValue(new ApiError(5001, '数据库错误'))

    const o = opts(undefined)
    await expect(saveOfficeContent(o)).resolves.toBe(false)

    expect(putBinary).toHaveBeenCalledTimes(1)
    expect(hint).toHaveBeenCalledWith(undefined, 'editor.saveFailed', 'error')
  })

  it('OSV-005: 4006 但 properties 不返回 updatedAt → 视为刷新失败，不重试', async () => {
    putBinary.mockRejectedValue(new ApiError(4006, '缺少乐观锁基准', 400))
    properties.mockResolvedValue({ updatedAt: undefined } as never)

    await expect(saveOfficeContent(opts(undefined))).resolves.toBe(false)
    expect(putBinary).toHaveBeenCalledTimes(1)
  })

  it('OSV-006: 命中 3005 冲突 → 刷新基准但不自动重试（不覆盖另一端内容）', async () => {
    putBinary.mockRejectedValue(new ApiError(ERR_CODE_FILE_CONFLICT, '已被修改', 409))
    properties.mockResolvedValue({ updatedAt: NEW_BASE } as never)

    const o = opts(OLD_BASE)
    await expect(saveOfficeContent(o)).resolves.toBe(false)

    expect(putBinary).toHaveBeenCalledTimes(1)
    expect(o.onSuccess).toHaveBeenCalledWith(NEW_BASE)
    expect(hint).toHaveBeenCalledWith(undefined, 'editor.saveConflictRetry', 'error')
  })

  it('OSV-007: 冲突且刷不出基准 → 提示冲突且不重试', async () => {
    putBinary.mockRejectedValue(new ApiError(ERR_CODE_FILE_CONFLICT, '已被修改', 409))
    properties.mockRejectedValue(new Error('network'))

    await expect(saveOfficeContent(opts(OLD_BASE))).resolves.toBe(false)
    expect(putBinary).toHaveBeenCalledTimes(1)
    expect(hint).toHaveBeenCalledWith(undefined, 'editor.saveConflict', 'error')
  })
})
