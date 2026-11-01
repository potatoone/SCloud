/**
 * download-manager 单元测试。
 *
 * 覆盖：
 * - start() 触发下载并在成功后置为 done、调用 saveBlob
 * - 同名文件重复 start 被去重(只发一次下载)
 * - cancel() 中止 leader 的 AbortController(signal.aborted=true)
 * - 收到其它标签页的 cancel 广播 → 中止本标签页正在拉取的控制器
 * - 收到其它标签页的 state 广播 → 镜像状态(非 leader 视角)
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('@/lib/api/files', () => ({
  filesApi: { download: vi.fn() },
  filenameFromDisposition: vi.fn((_h: string | null, path: string) => path.split('/').pop() || 'file'),
  saveBlob: vi.fn(),
}))

import { filesApi, saveBlob } from '@/lib/api/files'
import { downloadManager } from '@/core/download-manager'

const downloadMock = filesApi.download as unknown as ReturnType<typeof vi.fn>
const saveBlobMock = saveBlob as unknown as ReturnType<typeof vi.fn>

function waitFor(predicate: () => boolean, timeout = 1000): Promise<void> {
  return new Promise((resolve, reject) => {
    const start = Date.now()
    const tick = () => {
      if (predicate()) return resolve()
      if (Date.now() - start > timeout) return reject(new Error('waitFor timeout'))
      setTimeout(tick, 10)
    }
    tick()
  })
}

function sampleResponse() {
  return {
    blob: new Blob(['x']),
    headers: new Headers({ 'Content-Disposition': 'attachment; filename="a.png"' }),
  }
}

describe('download-manager', () => {
  beforeEach(() => {
    downloadMock.mockReset()
    saveBlobMock.mockReset()
    // 默认:立即成功返回
    downloadMock.mockResolvedValue(sampleResponse())
    // 清空跨测试残留
    ;(downloadManager as unknown as { downloads: Map<string, unknown> }).downloads.clear()
    ;(downloadManager as unknown as { controllers: Map<string, unknown> }).controllers.clear()
  })

  afterEach(() => {
    ;(downloadManager as unknown as { downloads: Map<string, unknown> }).downloads.clear()
    ;(downloadManager as unknown as { controllers: Map<string, unknown> }).controllers.clear()
  })

  it('start() 触发下载并最终置为 done', async () => {
    downloadManager.start('/docs/a.png')

    await waitFor(() =>
      downloadManager.list().some((d) => d.path === '/docs/a.png' && d.status === 'done'),
    )

    expect(downloadMock).toHaveBeenCalledTimes(1)
    const [argPath, argOpts] = downloadMock.mock.calls[0] as [string, { signal?: AbortSignal }]
    expect(argPath).toBe('/docs/a.png')
    expect(argOpts.signal).toBeInstanceOf(AbortSignal)
    expect(saveBlobMock).toHaveBeenCalledTimes(1)
  })

  it('同名文件重复 start 被去重(只发一次下载)', async () => {
    downloadManager.start('/docs/b.png')
    downloadManager.start('/docs/b.png')

    await waitFor(() =>
      downloadManager.list().some((d) => d.path === '/docs/b.png' && d.status === 'done'),
    )
    expect(downloadMock).toHaveBeenCalledTimes(1)
  })

  it('cancel() 中止 leader 的 AbortController', async () => {
    // 可控的挂起下载:捕获 signal,随后手动 settle
    let settle: (v: unknown) => void = () => {}
    let capturedSignal: AbortSignal | undefined
    downloadMock.mockImplementation((_p: string, opts?: { signal?: AbortSignal }) => {
      capturedSignal = opts?.signal
      return new Promise((resolve) => {
        settle = resolve
      })
    })

    downloadManager.start('/docs/c.png')
    const item = downloadManager.list().find((d) => d.path === '/docs/c.png')!
    expect(item.status).toBe('active')

    downloadManager.cancel(item.id)

    // leader 的控制器被 abort
    expect(capturedSignal?.aborted).toBe(true)
    // 本地视图立即标记为 canceled
    expect(downloadManager.list().find((d) => d.id === item.id)?.status).toBe('canceled')

    // 让 run() 真正结束,避免悬挂 promise
    settle(sampleResponse())
    await waitFor(() =>
      downloadManager.list().every((d) => d.id !== item.id || d.status === 'canceled'),
    )
  })

  it('收到其它标签页 cancel 广播 → 中止本标签页正在拉取的控制器', async () => {
    let settle: (v: unknown) => void = () => {}
    let capturedSignal: AbortSignal | undefined
    downloadMock.mockImplementation((_p: string, opts?: { signal?: AbortSignal }) => {
      capturedSignal = opts?.signal
      return new Promise((resolve) => {
        settle = resolve
      })
    })

    downloadManager.start('/docs/d.png')
    const item = downloadManager.list().find((d) => d.path === '/docs/d.png')!

    // 模拟 leader 标签页收到来自另一标签页的 cancel 消息
    ;(downloadManager as unknown as { onRemote: (m: unknown) => void }).onRemote({
      kind: 'cancel',
      id: item.id,
    })

    expect(capturedSignal?.aborted).toBe(true)
    settle(sampleResponse())
    await waitFor(() =>
      downloadManager.list().every((d) => d.id !== item.id || d.status === 'canceled'),
    )
  })

  it('收到其它标签页 state 广播 → 镜像该状态', () => {
    const remoteState = {
      id: 'dl-remote-1',
      path: '/shared/x.zip',
      filename: 'x.zip',
      loaded: 50,
      total: 100,
      status: 'active' as const,
      tabId: 'another-tab-id',
      startedAt: Date.now(),
    }
    ;(downloadManager as unknown as { onRemote: (m: unknown) => void }).onRemote({
      kind: 'state',
      state: remoteState,
    })

    const mirrored = downloadManager.list().find((d) => d.id === 'dl-remote-1')
    expect(mirrored).toBeDefined()
    expect(mirrored?.loaded).toBe(50)
    expect(mirrored?.total).toBe(100)
  })
})
