# pkg/id — Snowflake ID 生成器

> 源文件：`internal/pkg/id/snowflake.go`  
> 优先级：**P1**

---

## snowflake_test.go

| 用例编号 | 测试函数 | 描述 | 输入 | 预期输出 |
|---|---|---|---|---|
| ID-001 | `TestNewSnowflake_ValidWorkerID` | 合法 workerID | workerID=100 | 返回 Snowflake 实例, nil |
| ID-002 | `TestNewSnowflake_NegativeWorkerID` | 负 workerID | workerID=-1 | nil, `ErrWorkerIDOutOfRange` |
| ID-003 | `TestNewSnowflake_TooLargeWorkerID` | 超限 workerID | workerID=1024 | nil, `ErrWorkerIDOutOfRange` |
| ID-004 | `TestNextID_Uniqueness` | 连续生成 10000 个 ID 不重复 | 10000 次 NextID | 所有 ID 唯一 |
| ID-005 | `TestNextID_Monotonic` | ID 单调递增 | 生成 100 个 ID | 每个 ID > 前一个 |
| ID-006 | `TestNextID_Structure` | ID 结构正确性 | 生成 1 个 ID | 拆解后 workerID 和时间戳匹配 |
| ID-007 | `TestNextID_ConcurrentSafe` | 并发安全 | 100 goroutine 各生成 100 ID | 所有 10000 ID 唯一 |
| ID-008 | `TestNext_NotInitialized` | 未初始化调用 Next() | 不调用 Init | 0, `ErrNotInitialized` |
| ID-009 | `TestInit_AndNext` | 初始化后正常生成 | Init(1) 后 Next() | int64 ID, nil |
| ID-010 | `TestNextID_ClockBackward` | 时钟回拨检测 | 模拟 lastTS > now | 0, `ErrClockMovedBackward` |
