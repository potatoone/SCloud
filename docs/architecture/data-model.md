# 数据模型

数据库支持 **PostgreSQL 16（生产推荐）** 与 **SQLite（轻量/开发默认）**；迁移文件为权威结构定义（`backend/internal/database/migrations/`），GORM 模型（`internal/models/`）与之互为印证。表统一前缀 `sc_`。

## 表清单

### 用户与组织

| 表 | 关键列 / 索引 | 说明 |
|---|---|---|
| `sc_users` | `username`/`email` UNIQUE；`role`(admin\|user)；`status`(1 正常/0 禁用)；`quota_bytes`/`used_bytes`；`dept_path`；`last_login`；`frozen_at`（非 NULL = 冻结）；`idx_users_username_lower`(LOWER(username) 表达式索引) | 用户与配额；`used_bytes` 由原子 UPDATE 维护。冻结只打时间戳，不删文件、不动分享 |
| `sc_groups` | 组基本信息 | 用户组（ACL 授权目标） |
| `sc_user_groups` | PK(`user_id`,`group_id`)；FK 级联；`idx_ug_group` | 组成员关系 |
| `sc_external_identities` | UNIQUE(`provider`,`external_id`)；`idx_ext_user` | OAuth/OIDC 绑定身份 |
| `sc_auth_providers` | `type`(email\|sms\|oauth)、`config`(敏感字段 AES-GCM 密文)、`enabled`；索引 type/enabled | 认证提供商（管理后台配置） |
| `sc_app_passwords` | `user_id`/`name`/`password`(bcrypt)/`last_used_at`；`scope`(默认 `'all'`)、`read_only`、`path_prefix`、`expires_at` | WebDAV 应用密码（明文仅返回一次）；000020 起支持只读/路径前缀/有效期 |
| `sc_user_apps` | id VARCHAR PK；`user_id`/`enable_file_api`/`sort_order`；`idx(user_id,sort_order)` | 用户自添加应用（工作台图标） |
| `sc_team_spaces` | `id` PK；`name` UNIQUE(≤64)；`description`；`icon`（图标短名 ≤64，空串=默认图标，`000024`）；`owner_id`；`root_path`（空间在共享空间下的根目录，**创建后不变**）；`idx_ts_owner` | 团队空间（管理员创建的协作工作区）；重命名只改 `name`，不动目录 |
| `sc_team_space_members` | PK(`team_space_id`,`user_id`)；`perm` SMALLINT 默认 **51**（Read\|Write\|Upload\|Download，不含 Delete(4)/Share(8)）；`idx_tsm_user` | 空间成员与权限位；成员通过 `root_path` 目录节点上的用户级 ACL 获得访问权 |

### 节点与存储

| 表 | 关键列 / 索引 | 说明 |
|---|---|---|
| `sc_nodes` | `parent_id`/`name`/`path`/`is_dir`/`storage_id`/`storage_path`/`sha256`/`owner_id`/`size_bytes`/`mime`/`ext`/`has_thumb`/`updated_at`/`deleted_at`；索引 parent/owner/path/sha/deleted_at + `idx_nodes_owner_updated_file`(部分索引，`WHERE is_dir=false`) + `idx_nodes_path_pattern`(前缀索引) | 文件与目录（虚拟路径树）；`path` 为全局唯一虚拟路径（如 `/home/alice/a.txt`），存活行唯一由 `uniq_nodes_path_alive` 保证 |
| `sc_node_versions` | `node_id` FK CASCADE；`storage_path`；`sha256`；`size_bytes`；`mime`/`ext`；`created_by`；`created_at`；`idx(node_id,created_at DESC)` | 文本编辑历史版本；**无软删**，清理=删记录（blob 交 Blob GC） |
| `sc_storage_backends` | `id` PK；`name`；`driver`；`config` JSONB（敏感字段加密）；`mount_path`；`is_default`；`created_at`/`updated_at` | 存储后端注册表（**仅管理端 CRUD 使用**，主流程的后端清单来自 `config.yaml`）；挂载点由 ID 推导（`personal→/home`、`shared→/shared`、`recycle→/trash`） |
| `sc_favorites` | PK(`user_id`,`node_id`)；`idx_favorites_node` | 收藏 |
| `sc_recycle` | `node_id`/`path`/`deleted_by`/`deleted_at`/`owner_id`/`expire_at` + 快照列（name/is_dir/**size_bytes**/sha256/storage_path/storage_id/mime/ext/parent_id）；索引 `idx_recycle_deleted_by_time`(deleted_by,deleted_at DESC,id DESC)、`idx_recycle_owner_time`、`expire_at`、`node_id` | 回收站记录（**快照**）；删除进回收站时节点只是软删，彻底删除（Purge）在同一事务内删节点与回收记录；快照用于节点缺失时的兜底重建。`expire_at` 按设置 `RECYCLE_EXPIRE_DAYS`（默认 30 天）计算 |

`sc_nodes` 唯一约束经历了三次演进，理解去重与鉴权行为时必读：

1. `000001_init`：`UNIQUE(parent_id,name)` + `UNIQUE(sha256,storage_id)`
2. `000008_node_soft_delete`：改为**部分唯一**（`WHERE deleted_at IS NULL`）：`uniq_nodes_parent_name_alive`、`uniq_nodes_sha_storage_alive`（软删后允许重建同名/同内容）；000010 删除 sha 部分唯一索引（去重由内容寻址 blob 承担）。SQLite 无法 DROP 建表时的表级 UNIQUE 自动索引，迁移器在 SQLite 下会自动重建 `sc_nodes` 移除旧约束并重建索引（与 PostgreSQL 语义对齐）。
3. `000010_fix_node_unique_index`：**删除 `uniq_nodes_sha_storage_alive`**——sha 去重改由"内容寻址的 storage_path（`blobs/<sha[:2]>/<sha>`）"承担；不再限制同一 blob 只能有一个节点
4. `000015_node_path_unique`：新增 `uniq_nodes_path_alive`（`UNIQUE(path) WHERE deleted_at IS NULL`）——把"Path 全局唯一"这一不变量下沉到 DB。系统大量以 `FindByPath` 的结果做 OwnerID/ACL 判定，同 path 出现多行存活节点会让鉴权命中错误属主

> 已知命名不一致：`models/node.go` 的索引 tag 写作 `idx_nodes_sha256`，而迁移实际创建的是 `idx_nodes_sha`（`000001_init`）。两者不影响运行，纯属命名漂移。

### 分享

| 表 | 关键列 / 索引 | 说明 |
|---|---|---|
| `sc_shares` | `token` UNIQUE（32B 随机）；`remark`(必填，≤100 字符)；`password`(bcrypt)；`expire_at`；`max_downloads`/`downloads`；索引 owner/node/expire + `idx_shares_created_at` | 外链分享。`max_downloads` 为 NULL = 不限（服务端把 0 归一化为 NULL） |
| `sc_share_visits` | `share_id` FK CASCADE；`ip`/`ua`/`visited_at`；`idx(share_id,visited_at DESC)`+(visited_at) | 分享下载访问记录（默认保留 90 天） |

### 会话、ACL、设置与审计

| 表 | 关键列 / 索引 | 说明 |
|---|---|---|
| `sc_sessions` | `id` PK（**即 refresh token 本体**）；`user_id`/`ip`/`ua`/`expires_at`；索引 `expires_at`、`idx_sessions_user` | refresh 会话审计（Redis 为主存） |
| `sc_acl_users` / `sc_acl_groups` | UNIQUE(`node_id`,`user_id`/`group_id`) + 反查索引 | 目录 ACL；**唯一外部写入口**是 ACLHandler，路径为 `/api/v1/files/acl`、`/files/acl/user`、`/files/acl/group`（挂在 **authed** 组，非 admin），owner-or-admin 由 service 判定 |
| `sc_settings` | `key` PK；`value` JSONB（值本身为 JSON 字符串） | 业务配置热更 KV（见 [configuration.md](../getting-started/configuration.md#热更设置sc_settings)） |
| `sc_security_logs` | BIGSERIAL `id`；`action`/`status`/`detail`/`ip`/`ua`/`user_id`/`username`/`resource`/`created_at`；索引 user/action/created + `idx_seclog_active_users`(action,status,created_at,user_id 覆盖索引) | 安全审计（登录、失败锁定、重放吊销、病毒隔离等） |
| `sc_stats_snapshots` | `snapshot_type`/`target_id`/`stats` JSONB + 两索引 | 统计快照表：**当前无 Go 读写方**（预留，见 [known-issues](../operations/known-issues.md)） |
| `sc_migrations` | `version` PK | 迁移版本追踪（执行器内部使用） |

## 数据一致性机制

### 引用计数（删除 blob 的前置条件）

口径（`internal/repository/recycle_repo.go`）= **存活 + 软删**节点（`Unscoped`，可 `excludeNodeID` 排除自身）+ `sc_node_versions` + `sc_recycle` 快照；匹配键为 **`(storage_id, storage_path)` 联合**——blob 路径是内容寻址的，同一路径字符串在不同存储后端上是两个不同对象（历史版本表无 `storage_id` 列，经 JOIN `sc_nodes` 取所属后端）。归零才允许物理删除 blob；计数失败时**保守跳过删除**。调用点：回收站彻底删除/到期、病毒隔离删源、WebDAV 删除、去重/一致性扫描。

### 配额（`sc_users.used_bytes`）

- 扣减：`TryIncreaseUsedBytes` 用单条**条件 UPDATE**（`quota_bytes<=0 OR used_bytes+delta<=quota_bytes`）按 `RowsAffected` 判定成败，天然防并发超卖。
- 返还：`IncrementUsedBytes`（负 delta）。
- 入账点：上传 Init/秒传/Complete、WebDAV PUT、Copy/Zip/Unzip、文本编辑差值；失败路径成对回滚（删节点/删 blob/清会话）。
- 语义：**进回收站不释放配额；彻底删除/到期清理才返还**（[files.md](../features/files.md#回收站)）。病毒隔离删源同样即时返还（不再泄漏配额）。

### 软删除与事务

- `sc_nodes.deleted_at` 为软删标记（列表默认过滤）；恢复=清空标记，失败时按回收站快照重建。
- 事务使用点（举例）：Rename（节点+子树 path 前缀）、Move（跨存储先拷 blob、提交后异步删源）、Delete（软删+回收站记录）、Restore、病毒隔离（软删+安全日志+退配额）。

### 后台维护（scanner）

- **一致性扫描**：节点指向的 blob 缺失时，需连续 **2 轮**确认才清理（防存储抖动误删）。
- **Blob GC**：扫描引用集合（节点+版本+回收站）后回收无引用对象；跳过 `blobs/tmp/` 与新写入（mtime < 24h）；**仅遍历 `driver="local"` 的后端**（S3/WebDAV 依赖其生命周期策略）。后端清单来自 `config.yaml`（**不读 `sc_storage_backends`**）。同一轮还回收 `.transcoded/`（按存活节点 ID）、`.thumbnails/`（按存活内容 hash）、`.versions/` 无引用对象、`.quarantine/` 超保留期副本（`scanner.quarantine_retention_days`，默认 30 天）。
- 回收站/版本/孤儿分片/去重扫描详见 [operations/daemons.md](../operations/daemons.md#扫描器scanner与收集器stats)。

## 存储路径规则（关键约定）

| 用途 | 路径 | 生成方 |
|---|---|---|
| 内容 blob | `blobs/<sha[:2]>/<sha>` | 上传 Complete / 去重扫描 |
| 上传临时对象 | `.uploads/pending/<uploadID>`（逻辑）；local/WebDAV 实际落 `.uploads/<uploadID>/<%010d>` | 上传会话 |
| 版本对象 | `.versions/<nodeID>/<sha256>` | 文本编辑保存版本 |
| 缩略图 | `.thumbnails/<sha256|hash>_<size>.png` | 缩略图任务（孤儿由 Blob GC 按内容 hash 回收） |
| 转码输出 | `.transcoded/<nodeID>.mp4` | 转码任务（`preview.enable_vid_trans`；孤儿由 Blob GC 按存活节点 ID 回收） |
| 病毒隔离 | `.quarantine/<nodeID>` + `.quarantine/<nodeID>.json` | 病毒扫描命中（超保留期由 Blob GC 回收） |
| zip/unzip 产物 | `<UnixNano>/<name>` | 操作服务（临时对象）。目录里只有这一个对象，删除时由 `LocalStorage.Delete` 顺带清掉空父目录（原先会永久残留 `<UnixNano>/` 空目录） |

## 迁移规范

- 命名 `NNNNNN_name.up.sql` / `.down.sql`，`go:embed` 嵌入二进制，按版本号顺序执行，`sc_migrations` 跳过已应用版本。
- **sqlite 兼容**：执行器自动翻译 `TIMESTAMPTZ→TIMESTAMP`、`JSONB→TEXT`、`NOW()→CURRENT_TIMESTAMP`、`ADD COLUMN IF NOT EXISTS→ADD COLUMN`，并**剥离 `varchar|text|bpchar_pattern_ops` 算子修饰符**（`000023` 的前缀索引依赖它才能在 SQLite 上跑通）；跳过 `ALTER COLUMN … USING` 与 `DO $$…$$` 块；逐语句独立事务，重复列/唯一索引 DROP 冲突容错跳过。
- 新增迁移必须同时提供 `down`；双方言环境请避免 PostgreSQL 专属语法（或在执行器翻译表中补充规则）。
- 当前版本：`000024_team_space_icon`（团队空间图标列；`000023` 为子树前缀索引）。
- 三个独立进程启动时调用 `VerifyMigrations`（要求 `sc_migrations`/`sc_settings` 存在且已应用版本 > 0），因此**必须先启动主进程完成迁移**。
