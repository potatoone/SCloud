/**
 * office 容器（swd/sxl/spt 的 zip）读写回归测试。
 *
 * 重点锁定"不可信容器"的两条闸门：
 * - manifest 结构校验（畸形 kind 之前原样透传，编辑器随后在取表/取页处抛错）
 * - 解压限额（容器在浏览器里解压，而入口侧不保证大小 → zip 炸弹可致 OOM）
 *
 * @see frontend/src/lib/office/container.ts
 */
import JSZip from 'jszip'
import { describe, expect, it } from 'vitest'
import {
  buildOfficeContainer,
  makeManifest,
  readOfficeContainer,
} from '@/lib/office/container'

/** 构造一个只含给定部件的容器 */
async function zipped(parts: Record<string, string | Uint8Array>): Promise<ArrayBuffer> {
  const zip = new JSZip()
  for (const [name, data] of Object.entries(parts)) zip.file(name, data)
  const blob = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE' })
  return blob.arrayBuffer()
}

describe('office 容器', () => {
  it('往返读写：manifest / content / assets 保真', async () => {
    const manifest = makeManifest('swd', '标题', '/src.docx')
    const content = { type: 'doc', content: [{ type: 'paragraph' }] }
    const assets = new Map<string, Blob>([
      ['a.png', new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' })],
    ])

    const blob = await buildOfficeContainer(manifest, content, assets)
    const parsed = await readOfficeContainer(await blob.arrayBuffer())

    expect(parsed.manifest.kind).toBe('swd')
    expect(parsed.manifest.createdFrom).toBe('/src.docx')
    expect(parsed.manifest.converterVersion).toBe(manifest.converterVersion)
    expect(parsed.content).toEqual(content)
    expect(parsed.assets.size).toBe(1)
    const bytes = new Uint8Array(await parsed.assets.get('a.png')!.arrayBuffer())
    expect([...bytes]).toEqual([1, 2, 3])
  })

  it('manifest.kind 非法 → 抛错（不再透传给编辑器）', async () => {
    const bytes = await zipped({
      'manifest.json': JSON.stringify({
        formatVersion: 1,
        kind: 'exe',
        title: 'x',
        createdFrom: null,
        convertedAt: null,
        converterVersion: 1,
      }),
      'content.json': '{}',
    })
    await expect(readOfficeContainer(bytes)).rejects.toThrow(/manifest/)
  })

  it('content 非对象 → 抛错', async () => {
    const bytes = await zipped({
      'manifest.json': JSON.stringify(makeManifest('sxl', 'x', null)),
      'content.json': '[]',
    })
    await expect(readOfficeContainer(bytes)).rejects.toThrow(/content/)
  })

  it('条目数超限 → 抛错', async () => {
    const parts: Record<string, string> = {
      'manifest.json': JSON.stringify(makeManifest('sxl', 'x', null)),
      'content.json': '{}',
    }
    for (let i = 0; i < 2100; i++) parts[`assets/f${i}`] = ''
    await expect(readOfficeContainer(await zipped(parts))).rejects.toThrow(/too many entries/)
  })

  it('单条目解压超限 → 抛错（zip 炸弹闸门）', async () => {
    const zip = new JSZip()
    zip.file('manifest.json', JSON.stringify(makeManifest('spt', 'x', null)))
    zip.file('content.json', '{}')
    // 高度可压缩的大条目：压缩后很小、解压后 70MB（> 单条目上限 64MB）
    zip.file('assets/big.bin', new Uint8Array(70 * 1024 * 1024))
    const blob = await zip.generateAsync({
      type: 'blob',
      compression: 'DEFLATE',
      compressionOptions: { level: 1 },
    })
    await expect(readOfficeContainer(await blob.arrayBuffer())).rejects.toThrow(/too large/)
  })
})
