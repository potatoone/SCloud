# repository — 数据访问层

> 源文件：`internal/repository/*.go`  
> 优先级：**P1**  
> Mock 策略：使用 SQLite 内存数据库 (`sqlite://:memory:`) 进行集成测试，不 Mock GORM。

---

## repository_test.go

| 用例编号 | 测试函数 | 描述 | 输入 | 预期 |
|---|---|---|---|---|
| REPO-001 | `TestUserRepo_Create` | 创建用户 | User{Username:"test"} | 返回带 ID 的 User |
| REPO-002 | `TestUserRepo_FindByUsername` | 按用户名查询 | "test" | 返回 User |
| REPO-003 | `TestUserRepo_FindByUsername_NotFound` | 用户不存在 | "nobody" | 返回 nil, nil |
| REPO-004 | `TestUserRepo_Update` | 更新用户 | 修改 Nickname | DB 中值更新 |
| REPO-005 | `TestUserRepo_Delete` | 删除用户 | 软删除 | DeletedAt 被设置 |
| REPO-006 | `TestNodeRepo_Create` | 创建节点 | Node{Name:"file.txt"} | 返回带 ID 的 Node |
| REPO-007 | `TestNodeRepo_FindByPath` | 按路径查询 | "/docs/file.txt" | 返回 Node |
| REPO-008 | `TestNodeRepo_FindByParent` | 列子节点 | parentID=1 | 返回子节点列表 |
| REPO-009 | `TestNodeRepo_SoftDelete` | 软删除节点 | 删除后查询 | DeletedAt 有值 |
| REPO-010 | `TestNodeRepo_Restore` | 恢复软删除 | 清除 DeletedAt | 节点可正常查询 |
| REPO-011 | `TestShareRepo_Create` | 创建分享 | Share{Token:"abc"} | 返回带 ID 的 Share |
| REPO-012 | `TestShareRepo_FindByToken` | 按 Token 查询 | "abc" | 返回 Share |
| REPO-013 | `TestSessionRepo_CreateDelete` | Session 生命周期 | 创建→查询→删除 | 各步骤正确 |
| REPO-014 | `TestNodeRepo_QuarantineNode` | 病毒隔离节点（软删+退配额+安全日志） | QuarantineNode | 五条性质均满足 |
