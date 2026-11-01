# lib/upload/hasher.ts — 文件哈希计算

> 源文件：`frontend/src/lib/upload/hasher.ts`  
> 优先级：**P1**  
> Mock 策略：使用 `File` 构造函数创建内存文件，`crypto.subtle` 在 jsdom 中可用（需 polyfill）。

---

## hasher.test.ts

| 用例编号 | 测试函数 | 描述 | 输入 | 预期输出 |
|---|---|---|---|---|
| HSH-001 | `computeFileHash` 空文件 | File 大小为 0 | new File([], "empty") | SHA-256 空哈希 |
| HSH-002 | `computeFileHash` 已知内容 | File("hello") | new File(["hello"], "t.txt") | "2cf24dba..." |
| HSH-003 | `computeFileHash` 大文件 | 5MB 随机数据 | 5MB File | 与独立计算一致 |
| HSH-004 | `computeFileHash` 进度回调 | 检查 onProgress | 1MB File, chunkSize=256KB | onProgress 被调用 4 次 |
| HSH-005 | `computeFileHash` AbortSignal | 中途取消 | signal.abort() 后调用 | 抛出 AbortError |
| HSH-006 | `computeFileHash` 自定义分片 | chunkSize=1KB | chunkSize=1024 | 哈希值一致 |
| HSH-007 | `bufferToHex` 正确性 | 已知 ArrayBuffer | [0xAB, 0xCD] | "abcd" |
