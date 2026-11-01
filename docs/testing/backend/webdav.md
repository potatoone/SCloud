# webdav — WebDAV 服务

> 源文件：`internal/webdav/*.go`  
> 优先级：**P1**  
> Mock 策略：使用 `httptest.NewRecorder` + Mock Storage。

> **说明**：本清单早期是设计稿，其中的 HTTP 方法级用例（`TestWebDAV_PUT_File` 等）**并未实现**——现有测试集中在「认证/越权/ETag/锁」三块。下表已按测试代码中的实际函数名重写，末尾列出仍是缺口的条目。

---

## handler_test.go

| 用例编号 | 测试函数 | 描述 | 预期 |
|---|---|---|---|
| DAV-001 | `TestExtractPathUsername` | 从 `/dav/<username>/...` 提取用户名与剩余路径 | 解析正确（含缺失/畸形路径） |
| DAV-002 | `TestWebDAV_Auth_Required` | 未认证请求 | 401 Unauthorized |
| DAV-003 | `TestWebDAV_Auth_AppPassword` | 应用密码（Basic）认证 | 认证通过 |
| DAV-004 | `TestWebDAV_Auth_BearerToken` | Bearer token 认证 | 认证通过 |
| DAV-005 | `TestWebDAV_Auth_DisabledUser` | 被禁用账号请求 | 拒绝 |
| DAV-006 | `TestWebDAV_Forbidden_OtherUserRoot` | 越权访问他人根目录 | 403 |
| DAV-007 | `TestWebDAV_Admin_AccessAnyUser` | 管理员访问任意用户根目录 | 放行 |
| DAV-008 | `TestStatusRecorder_Flush` / `_ReadFrom` / `_Unwrap` / `_Hijack_Unsupported` | 状态码记录器行为 | 与底层 `http.ResponseWriter` 语义一致 |

## fs_test.go

| 用例编号 | 测试函数 | 描述 | 预期 |
|---|---|---|---|
| DAV-009 | `TestUserFileSystemFullPath` | 虚拟路径 → 用户文件系统路径换算 | 正确拼接/规范化 |
| DAV-010 | `TestUserFileSystemFullPath_NoUser` | 无用户名时的路径换算 | 返回错误 |
| DAV-011 | `TestNewUserFileSystem_Home` | 用户文件系统的 home 根 | 指向 `/home/<user>` |
| DAV-012 | `TestNodeFileInfo_ETag_Strong` | 有 sha256 的节点 | 返回强 ETag `"<sha256>"` |
| DAV-013 | `TestNodeFileInfo_ETag_Weak` | 无 sha256 的节点 | 返回弱 ETag `W/"<sizeHex>-<mtimeNanoHex>"` |
| DAV-014 | `TestNodeFileInfo_ETag_DirNotImplemented` | 目录节点 | 不返回 ETag（`ErrNotImplemented`） |

## lock_test.go

| 用例编号 | 测试函数 | 描述 | 预期 |
|---|---|---|---|
| DAV-015 | `TestEffectiveTTL` / `TestNewRedisLockSystem_DefaultTTL` | 有效 TTL = min(请求, 上限) | 钳制正确 |
| DAV-016 | `TestLocksConflict_Exclusive` / `TestLocksConflict_Shared` | 独占/共享锁冲突判定 | 语义正确 |
| DAV-017 | `TestLockCovers` / `TestIsAncestor` / `TestIsExpired` | 锁作用域、祖先判定、过期 | 判定正确 |
| DAV-018 | `TestPathKeyUserIsolation` / `TestForUser` | 锁键按用户隔离 | 不串用户 |

---

## 未覆盖（缺口）

以下方法级端到端用例**没有任何测试**，改动 WebDAV 写路径时需要手工回归（或用真实客户端映射挂载验证）：

- PROPFIND（根/Depth 0/Depth 1）的多状态响应结构
- GET 文件内容与 Range
- PUT 上传（含配额扣减、覆盖需 Write、成功 201）
- DELETE / MKCOL / MOVE / COPY 的状态码与副作用（回收站、版本、blob 引用计数）
