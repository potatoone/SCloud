/**
 * 纯 JS SHA-256 实现（零依赖，FIPS 180-4）。
 *
 * 为什么需要它：
 * 浏览器只在**安全上下文**提供 `crypto.subtle`（HTTPS 或 localhost）。
 * 内网以 `http://<lan-ip>:3000` 这类地址访问时属于非安全上下文，
 * `crypto.subtle` 为 undefined，而上传哈希走在此路径上，会导致上传直接失败。
 * 因此这里提供等价实现作为回退。
 *
 * SHA-256 是标准算法，本实现输出与 WebCrypto `crypto.subtle.digest('SHA-256')`
 * 以及后端 `crypto.SHA256Reader` 完全一致。
 *
 * 性能说明：纯 JS 实现明显慢于 WebCrypto（无硬件加速），
 * 仅在非安全上下文下作为回退使用，大文件上传会比 localhost 访问慢。
 */

/** SHA-256 轮常量（前 64 个素数立方根小数部分前 32 位） */
const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
])

/** 32 位循环右移 */
function rotr(x: number, n: number): number {
  return (x >>> n) | (x << (32 - n))
}

/** SHA-256 初始哈希值（前 8 个素数平方根小数部分前 32 位） */
const H0 = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
  0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
])

/**
 * SHA-256 增量计算器（流式，内存 O(1)）。
 *
 * 与一次性 sha256Hex 输出完全一致，但允许把数据分任意多次喂入，
 * 每次只保留 64 字节块缓冲，适用于大文件哈希（避免整文件驻留内存）。
 */
export class Sha256Incremental {
  private h = new Uint32Array(H0)
  /** 未满 64 字节的尾部缓冲 */
  private buf = new Uint8Array(64)
  private bufLen = 0
  private totalLen = 0
  private w = new Uint32Array(64)
  /** 64 字节块工作缓冲（块处理时使用，避免 subarray 的 DataView 偏移问题） */
  private block = new Uint8Array(64)

  /** 喂入一段数据（可多次调用，顺序即数据顺序） */
  update(data: Uint8Array): this {
    this.totalLen += data.length
    let offset = 0

    // 先补齐上一次残留的半块
    if (this.bufLen > 0) {
      const take = Math.min(64 - this.bufLen, data.length)
      this.buf.set(data.subarray(0, take), this.bufLen)
      this.bufLen += take
      offset = take
      if (this.bufLen === 64) {
        this.processBlock(this.buf)
        this.bufLen = 0
      }
    }

    // 中间的完整块
    while (offset + 64 <= data.length) {
      this.processBlock(data.subarray(offset, offset + 64))
      offset += 64
    }

    // 剩余尾部
    if (offset < data.length) {
      this.buf.set(data.subarray(offset), 0)
      this.bufLen = data.length - offset
    }
    return this
  }

  /** 结束并输出 64 位小写 hex（digest 后实例不可复用） */
  digestHex(): string {
    const bitLen = this.totalLen * 8
    // 填充：0x80 + 若干 0x00（补到 mod 56） + 64 位大端比特长度
    const padLen = this.bufLen < 56 ? 56 - this.bufLen : 120 - this.bufLen
    const tail = new Uint8Array(padLen + 8)
    tail[0] = 0x80
    const dv = new DataView(tail.buffer)
    dv.setUint32(padLen, Math.floor(bitLen / 0x100000000))
    dv.setUint32(padLen + 4, bitLen >>> 0)
    this.update(tail)

    let out = ''
    for (let i = 0; i < 8; i++) {
      out += (this.h[i]! >>> 0).toString(16).padStart(8, '0')
    }
    return out
  }

  private processBlock(block64: Uint8Array): void {
    this.block.set(block64)
    const dv = new DataView(this.block.buffer)
    const h = this.h
    const w = this.w

    // 1. 消息扩展
    for (let i = 0; i < 16; i++) {
      w[i] = dv.getUint32(i * 4)
    }
    for (let i = 16; i < 64; i++) {
      const x = w[i - 15]!
      const y = w[i - 2]!
      const s0 = rotr(x, 7) ^ rotr(x, 18) ^ (x >>> 3)
      const s1 = rotr(y, 17) ^ rotr(y, 19) ^ (y >>> 10)
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) | 0
    }

    // 2. 压缩
    let a = h[0]!
    let b = h[1]!
    let c = h[2]!
    let d = h[3]!
    let e = h[4]!
    let f = h[5]!
    let g = h[6]!
    let hh = h[7]!

    for (let i = 0; i < 64; i++) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)
      const ch = (e & f) ^ (~e & g)
      const t1 = (hh + s1 + ch + K[i]! + w[i]!) | 0

      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)
      const maj = (a & b) ^ (a & c) ^ (b & c)
      const t2 = (s0 + maj) | 0

      hh = g
      g = f
      f = e
      e = (d + t1) | 0
      d = c
      c = b
      b = a
      a = (t1 + t2) | 0
    }

    h[0] = (h[0]! + a) | 0
    h[1] = (h[1]! + b) | 0
    h[2] = (h[2]! + c) | 0
    h[3] = (h[3]! + d) | 0
    h[4] = (h[4]! + e) | 0
    h[5] = (h[5]! + f) | 0
    h[6] = (h[6]! + g) | 0
    h[7] = (h[7]! + hh) | 0
  }
}

/**
 * 计算 SHA-256，返回 64 位小写 hex 字符串。
 *
 * @param data 待哈希数据
 */
export function sha256Hex(data: Uint8Array): string {
  return new Sha256Incremental().update(data).digestHex()
}
