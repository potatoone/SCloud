# 管理后台

前端入口：`/admin`（`RequireAuth + RequireAdmin`）；路由为 `/admin/*path`，各子页在 `frontend/src/pages/admin/`。导航分组（`frontend/src/pages/admin.ts` 的 `navGroups`）：

| 分组 | 子页 |
|---|---|
| 系统 | 概览（overview）、用户（users）、用户组（groups）、团队空间（team-spaces）、存储后端（storage）、文件（files）、外观（appearance） |
| 集成 | 认证提供商（auth-providers）、组织同步（org-sync）、通知（notification） |
| 运维 | 分享管理（shares）、全站回收站（recycle）、安全日志（security-logs）、后台进程（daemons）、运行时（runtime）、系统设置（system） |

后端处理：`internal/http/handler/admin_handler.go`、`admin_auth_handler.go`、`system_handler.go`、`security_log_handler.go`、`daemon_handler.go` 等；全部端点挂在 `/api/v1/admin` 下，端点细节见 `backend/api/openapi.yaml`。

## 各子页要点

### 概览与统计
- 概览页展示用量/活跃等汇总（`GET /admin/stats`、`/admin/stats/system`）。
- 明细统计读取 Redis 键（`/admin/stats/users|storage|filetypes|trend|status`），由 `scloud-stats` 进程写入。
  - **已知问题**：`stats:users`、`stats:storage`（写入方实际写 `:total`）、`stats:status`、`stats:trend` 存在**键名错配或无写入方**，部分卡片会一直显示"暂无数据"（见 [known-issues](../operations/known-issues.md)）。

### 用户与组
- 用户：创建（触发个人空间初始化）、禁用/启用、改角色、改配额、重置密码；**角色/状态变更立即失效该用户权限缓存**（降权/禁用 60s 内全面生效）。
- 组：CRUD + 成员管理；成员变更按用户整体吊销权限缓存。
- 保护：系统保证至少保留一名可用管理员（删除/降权最后一名 admin 会被拒绝）。

### 团队空间（team-spaces）
- CRUD + 成员管理：`GET/POST /admin/team-spaces`、`PATCH/DELETE /admin/team-spaces/:id`、
  `GET /admin/team-spaces/:id/members`（分页 + 关键词，条目含 `perm`）、
  `POST /admin/team-spaces/:id/members`（可带 `perm`，缺省套用默认掩码）、
  `PATCH /admin/team-spaces/:id/members/:userId`（调整 `perm`）、
  `DELETE /admin/team-spaces/:id/members/:userId`。
- **权限按成员可调**：成员行与 ACL 行同步写入 `perm`（`sc_team_space_members.perm`）。
  管理页用可点选权限标签逐项调整（复用文件权限对话框的 `perm-chip` 与串行提交队列，
  避免连续点击以旧掩码覆盖新掩码）。`perm = 0` 被拒 —— 成员存在的意义就是有访问权，
  完全收回请移除成员；对**非成员**调 PATCH 返回 404，不产生"顺手新增成员"的副作用。
- 与用户组的分工：用户组是权限授予载体（组级 ACL），团队空间是管理员创建的协作单元
  （名称/描述/图标/归属）；成员管理范式一致（服务端分页 + 300ms 防抖搜索，避免 >500 用户丢成员）。
- 图标：创建/编辑对话框里从**预设宫格**选（12 个，全部来自前端 `ICON_MAP` 已映射的短名，如
  `folder_shared` / `group_work` / `storage`）；空串表示用默认图标。服务端只校验长度（≤64）与
  字符集（字母/数字/`_`/`-`），**不做白名单** —— 图标集随前端增删，渲染侧对未映射名称留空。
- 表：`sc_team_spaces`（含 `root_path`、`icon`）+ `sc_team_space_members`（多对多 + `perm`，`ON DELETE CASCADE`）。
- 成员变更即时失效该用户权限缓存（与组成员变更同一口径）。
- **成员视角列表（非管理员）**：`GET /me/team-spaces` 返回当前用户作为成员所属的空间
  （按 `sc_team_spaces` 与 `sc_team_space_members` 联表过滤，**仅含本人加入者**），并附
  `myPerm`（本人在根目录上的权限位）、成员数与子树占用（口径与管理列表一致）。
  前端 `/my-team-spaces` 页（顶栏"我的团队空间"入口、桌面注册为可开窗应用）据此渲染，
  展示名称 / 描述 / 成员数 / 占用 / 我的权限（只读标签），并提供"打开"跳转到 `/files<rootPath>`。
  该接口挂在认证组下（无需管理员权限），与管理员全局视图（`/admin/team-spaces`）互补。

**空间 = 元信息 + 真实目录 + 成员 ACL（三者同生命周期）**
- ACL 挂在**节点**上（`sc_acl_users.node_id`），不存在"给抽象空间授权"这回事。因此创建空间时
  会一并创建目录 `/shared/<name>`（`/shared` 若不存在会**懒创建** —— 迁移 `000004` 只在当时
  已有用户时才插入该节点，空库启动后它并不存在），成员通过该节点上的用户级 ACL 获得访问权。
- 成员默认掩码 `51 = Read|Write|Upload|Download`（`teamSpaceMemberPerm`）：协作所必需，
  但不含 `Delete`(4) 与 `Share`(8) —— 成员仍可删除/重命名**自己上传**的节点（权限计算对节点
  属主短路为全权限），却无法处置他人文件、也不能把团队内容对外分享。
- 加成员 = 先写 ACL（授权）再写成员行（登记），失败不留半状态；移除成员 = 回收 ACL + 失效缓存，
  **即时生效**。
- **改名不改目录**：`root_path` 创建后不变（移动目录需重写子树 path 并逐层失效缓存，属
  `operation_service.Rename` 职责，管理端重写极易漏失效）。因此空间名只承担展示职责。
- **删除空间连带删目录（软删进回收站）**：回收成员 ACL → 软删空间根目录子树（进回收站，可恢复）→
  删空间行。空间删了目录不该继续留着（否则是无主孤儿目录）；而软删而非硬删，让子树里的用户文件
  在回收站保留期内仍可还原。
- **同名目录拒绝复用**：创建时若 `/shared` 下已有同名目录（典型来源：旧空间改名后留下的目录），
  返回 409 而非静默复用 —— 复用会让两个空间指向同一批内容。
- 旧数据自愈：`000017` 之前创建的空间 `root_path` 为空，首次加成员/删空间时补齐。
- **空间根目录受保护**：即便成员被授予 `Delete`(4)，也不能通过文件接口删除/移动/重命名
  空间根目录本身（连同全部内容）。`operation_service` 的删除/移动/重命名守卫按
  `systemContainers` 的纵深防御思路增加了"团队空间根目录"判定 —— `TeamSpaceRootChecker`
  窄接口（由 `TeamSpaceRepository.FindByRootPath` 实现），并按 `/shared/<name>` 形态先做
  字符串预筛，避免给每次文件操作都付一次 DB 查询；检查失败按 **fail-closed** 处理
  （查不清宁可拦下）。空间内内容仍可管理，`/shared` 下非空间的普通目录不受误伤；
  空间目录的唯一移除途径是**经管理后台删除空间**（软删进回收站，见上）。

### 分享管理（shares）
- `GET /admin/shares`：全站分享（属主/关键词/状态/密码/创建时间区间），**查询不写日志**（只读高频）。
- `DELETE /admin/shares/:id` 与 `POST /admin/shares/batch-revoke`：撤销 + 批量撤销，
  逐条走同一审计动作 `share_admin_revoke`；批量接口回报成功/失败计数（部分失败不得当作全部成功）。
- 列表提供有效期（状态列第二行）与下载用量（创建列第二行），并支持一键复制链接
  （`/share/:token`，前端拼装，不依赖接口下发 url）。

### 全站回收站（recycle）
- `GET /admin/recycle?page=&pageSize=&keyword=`：不限属主/删除者的全站视图，附带属主用户名。
- `POST /admin/recycle/restore { ids }`：跨用户还原；`DELETE /admin/recycle/:id`：彻底删除（不可逆）。
- 处置权不另开旁路：服务层 `RecycleService.Restore/Purge` 以 `user.Role == "admin"` 放行，
  管理端复用同一条校验路径。
- 为什么需要：用户侧 `/trash` 只呈现"删除者 ∪ 属主"的条目，删除动作又不写安全日志，
  管理员无法回答"谁删了什么、还有多少数据压着配额没释放"。

### 存储后端
- CRUD；`config` 中敏感字段（S3 accessKey/secretKey、WebDAV password）**AES-GCM 加密落库**，接口统一脱敏（只回 `hasXxx`，由 `storage.SensitiveFieldsForDriver` 统一约定）。
- 删除前检查引用与"最后管理员"（`nodeStorageStatCheckerAdapter`）。

### 系统设置（system）
- `GET /admin/system/settings`：返回 schema 内全部 KV（含 ETag）；`PATCH` 全量回写。
- 热更键清单见 [configuration.md](../getting-started/configuration.md#热更设置sc_settings)。
- **已知注意点**：
  - 前端设置页把所有字符串键当普通文本框渲染并在保存时**全量 PATCH**（无差异检测、无敏感遮蔽）；
  - `LOCKSCREEN_PIN`（PIN 的 bcrypt 哈希）会经该接口下发给管理员并在保存时原样回写。

### 认证提供商 / 组织同步 / 通知
- 认证提供商：DB 内 CRUD（`sc_auth_providers`，敏感字段加密），与 `config.yaml` 的 `oauth.providers` 并存。
- 组织同步：LDAP/SCIM/API 拉取用户与组（`org:sync` 定时任务 + 手动触发）；`auto_create_user` 控制自动建号。
- 通知：SMTP 配置 + 测试邮件；密码只回 `hasSmtpPassword`。

### 安全日志（security-logs）
- `GET /admin/security-logs`：登录成功/失败、失败锁定、refresh 重放吊销、PIN 解锁失败、病毒隔离、ACL 授权/撤销（`acl_grant` / `acl_revoke`）等事件（`sc_security_logs`）。
- 保留 90 天（`SECURITY_LOG_RETENTION_DAYS`，cleanup 任务每 6 小时清理一次）。
- 列表的 `total` 是**有界计数**（最多扫 5 万行）：超过时返回 5 万并置 `totalCapped=true`，界面显示"5 万+"——否则每次翻页都要全表扫一遍（2000 用户量级下日志可达千万行）。精确条数请用时间区间/动作筛选缩小范围后查看。

### 后台进程（daemons）
- 三个独立进程（scanner/stats/indexer）的在线状态、各子任务上次运行/耗时/成败、手动触发、配置开关。
- 状态经主进程代理实时探测（非 2xx 映射 502 并给出归因：离线/认证失败/版本不一致）；主进程另有 60s 周期探测写日志。详见 [operations/daemons.md](../operations/daemons.md)。
- `reindex` 触发 indexer 全量重建（`POST /trigger`）。

### 运行时（runtime）
- Go 运行时指标（内存/goroutine/uptime 等，`GET /admin/runtime`）。

## 权限与审计

- 所有 admin 端点要求 `role=admin`（读的是 DB 当前角色，降权 60s 内生效）。
- 管理操作写入 `sc_security_logs`。

## 已知注意点

- 三处管理接口（ListGroups / ListStorage / GetOrgSyncStatus）把 `err.Error()` 直接放进响应体，未走 `RespondError` 收口（仅 admin 可见，低危）。
- 统计卡片空白问题见上文；修复方向是"接线或下线"统计键（待定）。
- `USER_REGISTRATION` 设置键**热更生效**：注册门禁优先读 `sc_settings` 的该键，config `auth.enable_register` 仅作兜底默认值，设置页切换即时生效（早期版本该键无消费者，已修复）。
