# lib/utils.ts — 通用工具函数

> 源文件：`frontend/src/lib/utils.ts`  
> 优先级：**P1**
>
> 本清单是设计稿：`utils.test.ts` 实际有 **20** 个 `it()`，与本表略有出入，以测试代码为准。

---

## utils.test.ts

| 用例编号 | 测试函数 | 描述 | 输入 | 预期输出 |
|---|---|---|---|---|
| UTL-001 | `formatSize(0)` | 零字节 | 0 | "0 B" |
| UTL-002 | `formatSize(1024)` | 1KB | 1024 | "1.0 KB" |
| UTL-003 | `formatSize(1048576)` | 1MB | 1048576 | "1.0 MB" |
| UTL-004 | `formatSize(1073741824)` | 1GB | 1073741824 | "1.0 GB" |
| UTL-005 | `formatSize(-1)` | 负数 | -1 | "--" |
| UTL-006 | `formatSize(1536, 2)` | 自定义小数位 | 1536, decimals=2 | "1.50 KB" |
| UTL-007 | `formatRelativeTime(null)` | null 输入 | null | "--" |
| UTL-008 | `formatRelativeTime(invalid)` | 无效日期 | "not-a-date" | "--" |
| UTL-009 | `formatRelativeTime(now)` | 刚刚 | 当前时间 ISO | "刚刚" (zh-CN) |
| UTL-010 | `formatDate(null)` | null 日期 | null | "--" |
| UTL-011 | `formatDate(valid)` | 有效日期 | "2024-01-15T10:00:00Z" | 格式化日期字符串 |
| UTL-012 | `segmentsToPath([])` | 空段 | [] | "/" |
| UTL-013 | `segmentsToPath(["a","b"])` | 多段 | ["a","b"] | "/a/b" |
| UTL-014 | `pathToSegments("/")` | 根路径 | "/" | [] |
| UTL-015 | `pathToSegments("/a/b")` | 多段路径 | "/a/b" | ["a","b"] |
| UTL-016 | `genId()` 唯一性 | 生成 1000 个 ID | 1000 次调用 | 所有 ID 唯一 |
| UTL-017 | `debounce` 延迟执行 | fn + 100ms delay | 最后一次调用后 100ms 执行 | 仅执行 1 次 |
| UTL-018 | `throttle` 节流 | fn + 100ms interval | 100ms 内调用 10 次 | 最多执行 1 次 |
| UTL-019 | `escapeHtml("<script>")` | XSS 转义 | `"<script>alert(1)</script>"` | `&lt;script&gt;...` |
