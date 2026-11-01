# lib/upload/chunked.ts — 分片上传引擎

> 源文件：`frontend/src/lib/upload/chunked.ts`  
> 优先级：**P0**  
> Mock 策略：Mock `@/lib/api/upload` 模块（`initUpload`、`uploadFileChunk`、`completeUpload`、`getUploadStatus`、`abortUpload`、`isInstantResult`）和 `@/lib/upload/hasher`（`computeFileHash`）。
>
> 本清单是设计稿：`chunked.test.ts` 实际有 **15** 个 `it()`，与本表略有出入，以测试代码为准。

---

## chunked.test.ts

| 用例编号 | 测试函数 | 描述 | Mock 设置 | 预期 |
|---|---|---|---|---|
| CHK-001 | `calcTotalChunks` 小文件 | size=1MB, chunkSize=5MB | - | 1 |
| CHK-002 | `calcTotalChunks` 正好整除 | size=10MB, chunkSize=5MB | - | 2 |
| CHK-003 | `calcTotalChunks` 非整除 | size=12MB, chunkSize=5MB | - | 3 |
| CHK-004 | `start` 正常上传流程 | Mock: init→3 chunks→complete | 全部成功 | status: done, instant: false |
| CHK-005 | `start` 秒传命中 | Mock: initUpload 返回 instant 结果 | 返回 {node, instant: true} | status: done, instant: true |
| CHK-006 | `start` 上传失败 | Mock: 第 2 片始终失败 | uploadFileChunk 抛 TypeError | status: failed |
| CHK-007 | `pause` 暂停上传 | 上传中调用 pause | status: paused, AbortController 被中止 |
| CHK-008 | `resume` 续传 | Mock: getUploadStatus 返回已传 2 片 | 跳过已传分片，继续上传 |
| CHK-009 | `retry` 从失败重试 | failed 后调用 retry | 重新上传，最终 done |
| CHK-010 | `cancel` 取消并清理 | Mock: abortUpload 被调用 | status: failed, error: "已取消" |
| CHK-011 | `start` 空文件 | File size=0 | Mock: init 返回 instant | done |
| CHK-012 | 进度回调正确性 | 检查 onProgress 参数 | Mock 3 片上传 | percent 从 0→100 递增 |
| CHK-013 | `isRunning` 状态判断 | 各阶段 | hashing/uploading/merging | true; paused/failed/done: false |
| CHK-014 | 速度追踪器 `SpeedTracker` | tick 调用后 speed > 0 | 多次 tick | speed 有值 |
