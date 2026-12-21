# 权限与 ACL

领域代码：`internal/service/permission_service.go`；数据表：`sc_acl_users` / `sc_acl_groups`（见 [data-model](../architecture/data-model.md#会话acls设置与审计)）。

## 权限位掩码（冻结契约）

| 常量 | 值 | 含义 |
|---|---|---|
| `PermRead` | 1 | 读取：列目录 / 查看内容 / 预览 |
| `PermWrite` | 2 | 写入：新建 / 重命名 / 编辑 |
| `PermDelete` | 4 | 删除 |
| `PermShare` | 8 | 创建分享链接（创建需同时具备 `Download`） |
| `PermUpload` | 16 | 上传 |
| `PermDownload` | 32 | 下载（含打包） |
| `AllPerms` | 63 | 全部 |

前端对应 `frontend/src/types/permission.ts`（**禁止单侧修改**）。

## 模型

- **ACL 挂在目录节点上**（路径维度）；子节点继承**最近祖先**目录的 ACL。
- 支持**就近收窄**：外层授予、内层显式收回（内层 ACL 覆盖外层）——因此"有外层目录权限"不等于"能访问整棵子树"，所有遍历型操作都需要**逐节点校验**（见下）。
- 短路规则：`admin` 全通过；节点 `owner` 对自己内容全权限。
- 未命中任何 ACL 祖先时有效权限为 `0`（默认拒绝）。

## 有效权限计算（EffectivePerm）

```
1. admin → 63
2. owner(节点 OwnerID == userID) → 63
3. 查缓存 scloud:perm:<userID>:<path>（TTL 5min），命中即返回
4. 沿 parent_id 向上找最近的有 ACL 记录的祖先（单条递归 CTE，最大深度 64）
5. 并集：该祖先上的用户级 ACL ∪ 用户所属各组的组级 ACL
6. 回写缓存并返回
```

- `Check(user, path, action)` = `EffectivePerm & action == action`，否则返回 `2001 无操作权限`。
- **批量计算**：列表场景使用 `EffectivePermForNodes`（一条 CTE 解析全部子节点，相同 ACL 祖先的兄弟节点复用查询），失败时回退逐节点、再失败默认仅 `Read`。
- 缓存：权限掩码 5 分钟；"用户-组"归属缓存 60 秒（组变更时按用户整体吊销）。

## 缓存失效触发点

| 场景 | 失效范围 |
|---|---|
| ACL 增/删/改 | 该路径子树（`InvalidateSubtree`） |
| 新建目录 Mkdir | 该路径 |
| 重命名 / 移动 / 删除 | 源路径（移动时含目标路径） |
| 组成员变更 / 组删除 / 用户角色或状态变更 | 该用户全部权限缓存（`InvalidateUserPerms`） |

失效实现为 Redis `SCAN` 匹配 `scloud:perm:<userID>:*` 等模式（userID 用 `[0-9]*` 精确匹配并转义 glob）。

## 逐节点校验落点（防"外层授权、内层收窄"绕过）

| 操作 | 校验方式 |
|---|---|
| 复制 `Copy` | `copyOne` 校验源根 `Download`；`copyRecursive` 对**子树每个节点**再校验 `Download`（任一失败整体失败） |
| 打包 `Zip` | `addToZip` 递归逐节点校验 `Download` |
| 打包下载 | `download_service` 的 zip 遍历逐节点校验 `Download`（登录态 `userID>0`；分享态 `userID=share.OwnerID`） |
| 单文件下载/预览 | 目标路径校验 `Download`/`Read` |
| **分享下载通道** | 以**分享者身份**（`userID=share.OwnerID`）对目标节点与子树逐节点校验 `Download` |

## 接口

| 接口 | 说明 |
|---|---|
| 列表/元信息返回的 `perms` 字段 | 每个子节点的有效权限掩码（owner/admin 为 63） |
| `GET /api/v1/files/acl?path=` | 列出节点 ACL 条目与我的有效权限 |
| `PUT /api/v1/files/acl/user` + `DELETE /api/v1/files/acl/user` | 用户级 ACL 增改 / 撤销（`path`、`userId`、`perm`；ID 为十进制字符串） |
| `PUT /api/v1/files/acl/group` + `DELETE /api/v1/files/acl/group` | 组级 ACL 增改 / 撤销 |
| `GET /api/v1/principals?q=&type=user\|group` | 授权目标候选检索（`type=user` 关键字 ≥2 字符、≤50 条；`type=group` 忽略 `q` 与 `limit`，普通用户返回其所属全部组，管理员返回全部组） |
| `GET /api/v1/files/granted` | "共享给我"：我被显式授予且当前可读的节点（≤200 条 + `truncated` 标记；排除自身属主、祖先命中折叠后代） |

四个变更端点（`acl/user`、`acl/group` 的 PUT/DELETE）成功后会写安全日志
（`acl_grant` / `acl_revoke`，含操作者、IP/UA、资源路径、目标主体与权限位；写入失败只告警不阻断）。

端点挂在 **`authed` 组而非 admin 组**：目录 owner 授权自己的文件是常规用法，不应要求管理员介入；owner-or-admin 门禁在 service 层 `manageableNode` 判定（`acl_handler.go:44-51`、`router/routes.go:185-190`）。契约已同步 `backend/api/openapi.yaml`（tag `ACL`）。

前端操作面：`components/file/file-permission-dialog.ts`（授权/逐位勾选/撤销/主体检索），入口为文件列表与桌面图标的右键菜单「权限…」，按 `auth.isAdmin() || node.ownerId === me` 预判显示（避免点开才 403）。

## 已知注意点

- 历史上"被授权方入口 / ACL 审计 / 测试覆盖"三个缺口已于 2026-09-19 补齐（"共享给我"页与 `GET /files/granted`、`acl_grant`/`acl_revoke` 审计、service 与 handler 两层测试），过程记录见 [CHANGELOG.md](../CHANGELOG.md)。
- ~~**"ACL 只挂目录"目前是文档约定而非代码强制**~~（2026-11-08 已修复）：`SetUserACLOnPath` / `SetGroupACLOnPath` 对 `is_dir=false` 节点返回 400/4002；`nearestACLQuery` 的两处 `EXISTS(... d.is_dir)` 把文件节点排除在「最近 ACL 祖先」之外。存量挂在文件上的 94 条 ACL 行保留但不参与有效权限计算（可回滚），待观察一个版本后再写迁移清理。删除类操作仍允许，便于清理存量数据。
- ~~**分享通道例外**~~（2026-09-28 已修复）：创建分享要求 `Share + Download`，分享下载以**分享者身份**对目标节点与子树逐节点校验 `Download`（"更近 ACL 收窄"同样生效），不再存在该例外。
- 权限缓存 TTL 5 分钟，但所有已知变更点都会主动失效；若绕过 service 层直接改库（如手工 SQL），需自行清缓存或重启。
