# lib/upload/retry.ts — 重试工具

> 源文件：`frontend/src/lib/upload/retry.ts`  
> 优先级：**P0**

---

## retry.test.ts

| 用例编号 | 测试函数 | 描述 | 输入 | 预期输出 |
|---|---|---|---|---|
| RTY-001 | `withRetry` 首次成功 | fn 首次成功返回 | fn 返回 42 | 42, 无重试 |
| RTY-002 | `withRetry` 重试后成功 | fn 第 2 次成功 | fn(0) 失败, fn(1) 成功 | 返回成功值 |
| RTY-003 | `withRetry` 超过最大重试 | fn 始终失败 | maxRetries=3, 始终 TypeError | 抛出最后一次错误 |
| RTY-004 | `withRetry` 不可重试错误直接抛出 | 4xx 错误 | fn 抛 {code: 400} | 立即抛出，不重试 |
| RTY-005 | `isRetryableError(TypeError)` | 网络错误可重试 | TypeError | true |
| RTY-006 | `isRetryableError(AbortError)` | 中止错误不可重试 | DOMException(AbortError) | false |
| RTY-007 | `isRetryableError(500)` | HTTP 500 可重试 | {status: 500} | true |
| RTY-008 | `isRetryableError(404)` | HTTP 404 不可重试 | {status: 404} | false |
| RTY-009 | `isRetryableError(429)` | HTTP 429 可重试 | {status: 429} | true |
| RTY-010 | `isRetryableError(5001)` | 业务码 5xxx 可重试 | {code: 5001} | true |
| RTY-011 | `isRetryableError(4001)` | 业务码 4xxx 不可重试 | {code: 4001} | false |
| RTY-012 | `withRetry` AbortSignal 取消 | signal.abort() | 取消后调用 | 抛出 AbortError |
| RTY-013 | `withRetry` 指数退避延迟 | 测量重试间隔 | baseDelay=100, maxRetries=2 | 第 2 次等待 ≈200ms |
