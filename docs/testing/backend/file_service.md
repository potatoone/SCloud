# service/file_service — 文件浏览服务

> 源文件：`internal/service/file_service.go`  
> 优先级：**P1**  
> Mock 策略：真实 sqlite + 真实仓储（`newTestFileService` 构造），权限服务用真实实现。

> **说明**：本清单早期是设计稿，实际只有 8 个用例。原清单里的 `TestList_PermissionDenied` / `TestList_RootDir` / `TestList_DirPriority` / `TestMkdir_PermissionDenied` **不存在**，已从表中移除并列入缺口。

---

## file_service_test.go

| 用例编号 | 测试函数 | 描述 | 预期 |
|---|---|---|---|
| FILE-001 | `TestList_Success` | 正常列目录 | 返回 `ListResult`，含 `perms` |
| FILE-002 | `TestList_EmptyDir` | 空目录 | 返回空列表而非错误 |
| FILE-003 | `TestMeta_File` | 文件元信息 | 返回节点信息 |
| FILE-004 | `TestMeta_Dir` | 目录元信息 | 返回目录信息 |
| FILE-005 | `TestMeta_NotFound` | 路径不存在 | 返回 `3001` |
| FILE-006 | `TestTree_LazyLoad` | 目录树惰性加载 | 只返回直接子目录，不递归 |
| FILE-007 | `TestMkdir_Success` | 新建目录 | 返回新节点 |
| FILE-008 | `TestMkdir_AlreadyExists` | 目录已存在 | 返回 `3002` |

---

## 未覆盖（缺口）

- 无读权限时的列表拒绝（`PermRead` 缺失）—— 权限路径实际由 `permission_service_test.go` 覆盖，但缺少 file_service 层的串联断言。
- 根目录 `/` 的列表行为。
- 目录优先排序（混合文件/目录时的顺序）。
- 无 `PermUpload` 时 Mkdir 被拒。
