# storage/local — 本地存储驱动

> 源文件：`internal/storage/local/`（实现 `storage.Storage` 接口）  
> 优先级：**P0**  
> Mock 策略：使用 `t.TempDir()` 作为真实文件系统，不 Mock OS。

---

## local_test.go

| 用例编号 | 测试函数 | 描述 | 输入 | 预期 |
|---|---|---|---|---|
| STO-001 | `TestLocal_Put_Get_RoundTrip` | 写入后读取 | 写入 "hello" | 读取内容一致 |
| STO-002 | `TestLocal_Put_Overwrite` | 覆盖写入 | 先写 A，再写 B | 读取为 B |
| STO-003 | `TestLocal_Get_NotFound` | 读取不存在的文件 | path="/notexist" | 返回 error |
| STO-004 | `TestLocal_Delete` | 删除文件 | 先写入再删除 | 文件不存在 |
| STO-005 | `TestLocal_Delete_NotFound` | 删除不存在的文件 | path="/notexist" | 返回 error 或幂等成功 |
| STO-005b | `TestLocal_Delete_RemovesEmptyParentDir` | 删最后一个对象后清理空父目录 | 写 `/1792073089609308200/a.zip` 再删 | 父目录消失，存储根仍在 |
| STO-005c | `TestLocal_Delete_KeepsParentWhenNotEmpty` | 有兄弟对象时保留父目录 | `/123/a.txt`、`/123/b.txt` 逐个删 | 删 a 后目录在，删 b 后目录消失 |
| STO-006 | `TestLocal_Stat` | 获取元信息 | 写入已知文件 | Size、ModTime 正确 |
| STO-007 | `TestLocal_Stat_NotFound` | 元信息不存在 | path="/notexist" | 返回 error |
| STO-008 | `TestLocal_List_Flat` | 平铺列举 | 创建 3 个文件 | 返回 3 个 ObjectEntry |
| STO-009 | `TestLocal_List_Recursive` | 递归列举 | 创建嵌套目录 | 返回所有层级文件 |
| STO-010 | `TestLocal_RangeGet` | 范围读取 | 写入 100 字节，读 [10,20) | 返回 10 字节 |
| STO-011 | `TestLocal_Copy` | 同存储复制 | src="/a", dst="/b" | b 内容与 a 一致 |
| STO-012 | `TestLocal_Move` | 同存储移动 | src="/a", dst="/b" | b 内容一致，a 不存在 |
| STO-013 | `TestLocal_PathTraversal` | 路径穿越防护 | path="../../../etc/passwd" | 返回 error 或路径被规范化 |
| STO-014 | `TestLocal_PutPart` | 分片上传 | 3 个分片 | 合并后内容完整 |
| STO-015 | `TestLocal_CompleteMultipart` | 合并分片 | 上传 3 片后 Complete | 最终文件内容正确 |
