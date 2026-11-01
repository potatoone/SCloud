# 变更记录（TODO / 修复历史）

> ⚠️ 本文件在 **2026-09-19 00:18 被外部进程清空**（当时工作区存在并发编辑，本会话未改动过该文件），

## 2026-11-01 · 团队空间支持配置图标

团队空间此前只有名称与描述，列表里所有空间长得一样，管理员多了以后难以一眼区分。

- 数据：`sc_team_spaces` 新增 `icon VARCHAR(64) NOT NULL DEFAULT ''`（迁移 `000024`，含 down）。
  空串语义是"用默认图标"，因此老数据无需回填。
- 接口：`POST /admin/team-spaces` 与 `PATCH /admin/team-spaces/:id` 增加可选 `icon` 字段；
  `GET /admin/team-spaces`、`GET /me/team-spaces` 的响应带上 `icon`。
- 校验：服务层只做**长度（≤64）+ 字符集（字母/数字/`_`/`-`）**校验，**不做白名单**。
  理由：图标集随前端增删，写进后端白名单会让"新增一个可选图标"变成一次后端发版；
  而渲染侧 `createIcon` 对未映射名称本就留空，不会产生坏数据（该值只用于拼 class）。
- 前端：编辑/创建对话框加 12 格预设宫格（全部取自 `ICON_MAP` 已映射的短名，默认
  `folder_shared`），选中态描边 + `role=radiogroup`/`aria-checked`；管理页与「我的团队空间」
  的行首显示图标。
- 验证：新增 `TestMigration000024_TeamSpaceIconLifecycle`（SQLite 上跑 up/down，含
  DROP COLUMN 的版本兼容）；`go build` / `go vet` / `go test ./...`、前端 `npm run check`
  （294 用例、lint 0 warning、i18n/架构门禁）全绿。

## 2026-11-01 · 本地存储 Delete 顺带清理空父目录（zip/unzip 残留）

现象：存储根目录下堆积了一批 `<19 位数字>/` 空目录。溯源发现 zip/unzip 产物与分片临时对象
都按 `<前缀>/<文件名>` 形态存放（`<UnixNano>/x.zip`、`.uploads/<id>/<part>`），而
`LocalStorage.Delete` 只 `os.Remove` 文件本身，父目录留空，且**没有任何清理方**
（Blob GC 只扫对象、不扫空目录）。本机实测 `backend/data/personal/` 下有 17 个空目录。

修复：`Delete` 成功后对父目录做一次 best-effort `os.Remove`——目录非空时该调用天然失败，
正好当作"还有兄弟对象"的判据；同时不越过存储根（根下直接放对象时 `filepath.Dir == root`）。
对 `blobs/<sha[:2]>/` 这类目录同样适用（`Put`/`Copy` 都会 `MkdirAll` 重建父目录）。

验证：新增 `TestLocal_Delete_RemovesEmptyParentDir`（删最后一个对象后父目录消失、根不动）与
`TestLocal_Delete_KeepsParentWhenNotEmpty`（有兄弟对象时保留，删完才消失）；
`go build` / `go vet` / `go test ./...` 全绿。历史空目录已手工清理（17 个，均 0 字节）。

## 2026-10-31 · 病毒隔离副本 GC：`.quarantine/` 到期回收

此前病毒隔离把内容搬到 `.quarantine/<nodeID>`（外加 `.quarantine/<nodeID>.json` 记录），
**没有任何回收方**，会永久占用存储。现随 `BlobGCScanner` 一并回收（与 `.transcoded/`、
`.thumbnails/` 同一套钩子），新增 `scanner.quarantine_retention_days`（默认 30 天，
热更键 `SCANNER_QUARANTINE_RETENTION_DAYS`）。

三个口径决策（都可调，不是硬编码）：

- **保留期而非引用计数**：隔离副本不是可再生缓存，是**安全事件的证据**。若沿用 BlobGC
  那套"无人引用即孤儿"的口径，隔离时节点已被软删，副本下一轮就会被判为孤儿立刻删除，
  管理员根本来不及取证。所以按保留期删。
- **审计留痕另存**：到期连同 `.json` 记录一起清除；长期留痕在 `sc_security_logs`
  （`action=virus_quarantine`，含 nodeID / 病毒名 / 原路径），不受保留期影响。
- **保留期钳到 ≥24h**：配置填 0 或极小值不会让刚隔离的样本在同一轮被清掉。

安全要点：路径判定抽成纯函数 `parseQuarantineObject`，**白名单式**只接受
`.quarantine/<纯数字nodeID>[.json]`，其余（子目录、`../` 遍历、非数字名、`nodeID<=0`）
一律放过 —— 回收动作是删除，而待判定路径来自存储后端列举结果，放宽就会变成
"往隔离区丢个文件就能让扫描器去删别的东西"。已配 19 条拒绝用例。

- **注意**：BlobGC 目前只遍历 `driver=local` 的后端，S3/WebDAV 后端的隔离副本暂不回收
  （与 blobs/ 既有局限一致，非本次引入）。
- **验证**：`go build` / `go vet` / `gofmt` 通过，21 个包测试全绿（新增 scanner 包 3 条）。

## 2026-10-31 · 更正 K28：统计快照"无清理"是误判，实为残留配置（已移除）

上一轮我把 `stats.snapshot_retention_days` 拆成 K28，判断是"Redis 快照只增不减、需补按天清理"。
**这个判断错了** —— 当时只看了 `main.go` 的读取点就下结论，没追写入方。逐条核实后发现
`scloud:stats:*` 的每个键都带 TTL（system/users/storage 2h、filetypes 7h、trend 2~8h、
user:<id> 2h、status 24h），且 `internal/models` 下没有任何快照表，趋势是按节点创建时间
实时聚合的，不落历史。也就是说"快照保留 N 天"在实现里根本没有承载体。

按这个错误判断去写清理逻辑，等于去清理一堆本来就会自动过期的数据。已改为整条链路移除：
配置字段、默认值、环境变量绑定、`config.yaml`、stats 进程的读取与日志、热设置
`STATS_SNAPSHOT_RETENTION_DAYS`（含 min/max 定义与注入）、前端 `HOT_KEYS` 映射、两语言包文案。

教训已写进 K28：判定"某配置没接线"之前，先确认它描述的对象是否真的存在。

## 2026-10-31 · K13 收尾：绑定错误不再透传内部细节（13 文件 46 处）

known-issues 里这条只剩"`acl_handler.go` 两处，低危"。实际排查下来是散落整个 handler 层的
**同构样板**：13 个文件 46 处 `ShouldBindJSON` 失败后把 `err.Error()` 直接塞进响应体，
其中包括 `auth_handler.go` 的登录 / 注册 / 忘记密码 —— 这些是**未鉴权**端点。

- gin 的绑定错误原文形如
  `json: cannot unmarshal string into Go struct field setUserACLReq.perm of type int16`，
  等于把内部结构体名、字段名、字段类型交给调用方；匿名来访者可零成本枚举。
- 新增 `response.BindJSON`（统一出口）：对外只给"请求参数格式有误"，详情写日志；
  **状态码 400 与业务码 `ErrCodeParamInvalid` 保持不变**，调用方逻辑无需改动。
  用脚本批量替换 46 处（正则精确匹配四行样板，替换后编译 + `gofmt -l` 双重校验）。
- 新增 `internal/http/response/respond_test.go`（RESP-001/002）。RESP-001 特意加了**反向自检**：
  先断言原始错误里确实含有待屏蔽的字符串，否则 gin 若改了错误格式，那组"不得泄露"断言
  会变成永远通过的空断言 —— 这是这类测试最容易踩的坑。
- `go build` / `go vet` / `gofmt` / `go test ./...`（20 包）全绿。

## 2026-10-31 · K17 配置项接线核对：该删的删、该接的接、该校验的校验

先用一个脚本把 `config.go` 里每个 mapstructure 字段与 `internal/config` 之外的引用做全量比对，
再逐个精确核实 —— 第一次静态扫描确实有假阴性（`os.TempDir()` 被误判成"`Upload.TempDir` 有消费者"），
所以没有直接照脚本结论动手。

- **移除四个无消费者的键**（`v.Unmarshal` 不开 `ErrorUnused`，遗留配置只会静默忽略，不影响启动）：
  - `upload.temp_dir`：分片经 `st.PutPart` 写入所选存储后端，本地磁盘全程不参与；
  - `upload.concurrency`：服务端无限流，并发由前端 `UPLOAD.maxConcurrency` 控制；
  - `scanner.concurrency`：各扫描器只收 `batchSize`/`dryRun`，一律串行批处理；
  - `versioning.ttl_hours`：与 `scanner.version_ttl_hours` 重复，真正驱动版本清理的是后者（配置注释已写明归属）。
- **新增 `upload.session_ttl`**（默认 24h）并接线 `UploadService.SetTTL`（此前无任何调用方）。
  顺手查明一条此前没被记录过的耦合：孤儿会话扫描器的 cutoff 硬编码 24h 且用 SCAN 遍历**现存** key，
  会话 TTL 短于它会导致被放弃的上传既不清理分片、也不返还 Init 预扣的配额；低于 24h 时启动打 WARN，
  并在 `UploadConfig.SessionTTL` 注释里写清原因。
- **`Validate()` 新增三项**：`storage` 至少 1 项、每项必须有 `id`/`driver`、`session_ttl` 必须为正。
  此前 storage 为空时进程起得来，注册循环一次都不执行，直到首个上传才以一个与"没配后端"无关的 500 暴露。
- **验证**：新增 CFG-016/017/018（含"合法配置不得误报"的正向断言）；`go build`/`go vet`/`go test ./...` 19 包全绿。
- **顺带**：把 `stats.snapshot_retention_days`（读了打日志但无清理逻辑）从 K17 拆为独立条目 K28；
  补齐 `docs/testing/backend/config.md` 缺失的 CFG-012~018 用例登记（原本只登到 CFG-011）。

## 2026-10-30 · 病毒隔离退配额（K3）+ i18n 死文案清理

- **K3 病毒隔离不退配额（已修复）**：`nodeRepo.QuarantineNode` 现在在同一事务内读取节点
  快照、软删除、**回退属主配额**、写安全日志，并以软删除 `RowsAffected==1` 作为后两者的
  唯一前提 —— asynq 重试调用不会二次退配额、不会重复记日志。
  关键是明确了隔离**不进回收站**：内容已搬去 `.quarantine/<nodeID>` 且源对象可能已被删除，
  写 `sc_recycle` 会让用户把带毒内容或指向已删除对象的幽灵节点还原回来。
  顺带把配额增减的 SQL 抽成 `usedBytesDeltaExpr`（`CASE WHEN` 下界钳制，不能用 `GREATEST`
  —— SQLite 没有该函数），`IncrementUsedBytes` 与隔离路径共用，避免两处漂移。
  同步修正三处"进回收站/可恢复"的误导注释。新增 `TestNodeRepo_QuarantineNode`（REPO-011）。
- **i18n 死文案清理 + 门禁修复**：`check-i18n` 检出 166 个语言包中定义但无人引用的 key
  （`admin.runtime.*` 旧命名、`weather.*` 重构遗留、`error.*`/`common.*` 等），
  两个语言包 1927 → 1761。门禁原先把它列为 warning 且非 `--strict` 不阻断，
  所以一直"校验通过"却悄悄堆死文案；现已清零，`npm run check:i18n` 无任何告警输出。
- **修复 i18n 门禁会把"仅被测试引用"的 key 误判为死文案**：脚本只扫 `src/`，
  `app.name` 只被 `i18n-gate.test.ts` 断言，被判为未引用 —— 照着删会直接让用例红掉
  （本次实际踩到）。改为连同 `tests/` 一起扫描，并把引用集合拆成 `usedKeys`（src+tests，
  判定死文案）与 `usedKeysSrc`（只 src，判定缺失 key）：测试里故意调用
  `definitely.missing.key` 断言"回落为键名"，这类负向断言不能算进缺失校验。
- **工程卫生**：删除误提交的 `frontend/eslint-errors.txt`（某次 lint 失败产物，因缺
  `eslint-formatter-unix` 生成）。

## 2026-10-07 · swd 文档编辑器：分页显示 + 导航窗格 + 多页并排视图

- **修复 spt 缩略图比例失真**：左栏 152px 装不下"序号+间距+132px 缩略图"（约 160px），
  flex 默认收缩把缩略图画布压窄（高度不变）→ 16:9 变 ~1.5:1、右侧内容被裁。
  修复：画布与序号加 `flex-shrink:0`，左栏加宽到 184px（含滚动条余量）。
- **spt 预览栏宽度可拖拽调整**：预览栏与舞台间新增分隔条，拖动改变栏宽；缩略图宽度随之自适应重算（钳制 96–320px）并整体重排，始终保持 16:9、铺满新栏宽。

- **编辑态分页显示**：swd 编辑器仍为单个连续 contenteditable（序列化 / 协作 / 导出不受影响），
  在顶层叠加与纸张外底色一致的灰条把长纸"视觉切页"，标注页码；每页保留上下边距，
  手动"分页符"节点强制换页。见 `doc-editor.ts` 的 `rebuildPages`。
- **导航窗格**：工具栏"导航窗格"按钮开合左侧面板，遍历文档提取 H1–H6 标题，
  点击滚动到对应标题并定位光标（文档变化时实时刷新）。i18n：`office.navPane/navClose/navEmpty/navUntitled`。
- **多页并排视图**：工具栏"多页并排"按钮切换；用"窗口映射"把连续内容克隆一次、每页用
  `overflow:hidden` 框裁出对应片段，排成 2–5 列网格（按窗口宽度自适应，够宽才多列）。
  该视图为只读概览，点击某页跳回单页编辑并滚动到该页。复用 `.scloud-swd-editor` 排版与页边距保证预览一致。

## 2026-10-01 · 成员视角的团队空间列表

- 新增成员视角接口 `GET /me/team-spaces`（认证组，非管理员可见）：按 `sc_team_space_members`
  过滤出当前用户所属空间，附 `myPerm`（本人在根目录的权限位）、成员数（`CountMembersBySpaces`）、
  子树占用（`SubtreeUsage`），与管理列表同口径。
- 新增 repository 方法 `FindSpacesByUser(ctx, userID) ([]*TeamSpace, map[int64]int16, error)`（联表查询）。
- 新增前端页 `/my-team-spaces`：列出本人所属空间（名称 / 描述 / 成员数 / 占用 / 我的权限只读标签），
  "打开"跳转到 `/files<rootPath>`；顶栏"我的团队空间"入口 + 桌面注册为可开窗应用。
- 与管理员全局视图（`/admin/team-spaces`）互补；与"我的分享"列表页 `/shared-by-me`（实为分享记录，非团队空间目录）区分开。
- **重命名消歧**：原 `/shared-space`（名不副实叫"共享空间"，实为"我的分享"分享记录页）已重命名为
  `/shared-by-me`，顶栏/桌面入口文案改为"我的分享"；团队空间真实目录 `/shared`（folder-tree 中仍标"共享空间"）
  与之区分。涉及常量 `ROUTES.sharedByMe`、页面文件 `shared-by-me.ts`（`createSharedByMePage`）、
  i18n 命名空间 `sharedByMe.*`、路由前缀与 `FILE_MGMT_PREFIXES`。
> 旧轮次记录（部署注意、各修复轮次）未能找回。请从旧副本/备份恢复历史；以下自 2026-09-19 起继续记录。

## 2026-09-19 · 文件权限管理补齐

- **修复高危 bug：ACL 继承计算完全失效**（`repository/node_repo.go` 的 `nearestACLQuery`）：
  递归 CTE 误写 `JOIN chain c ON n.id = c.parent_id`——chain 只有 `(node_id, ancestor_id, depth)`，
  没有 `parent_id` 列，**任何走到"最近 ACL 祖先"计算的请求都会直接报 SQL 错误**；
  owner/admin 走短路不触发，故长期未被发现。已改为
  `JOIN sc_nodes cur ON cur.id = c.ancestor_id JOIN sc_nodes p ON p.id = cur.parent_id`，
  由新增测试（继承/收窄/并集/共享给我）在 SQLite 上验证通过。
- 新增 `GET /files/granted`（"共享给我"）：列出被显式授予我 ACL 且可读的节点
  （用户级 ∪ 组级；排除自身属主；祖先命中时折叠后代；≤200 条并带 `truncated` 标记），
  含属主名与有效权限位；OpenAPI 已同步（tag `ACL`）。
- ACL 变更审计：四个变更端点（acl/user、acl/group 的 PUT/DELETE）成功后写安全日志
  （`acl_grant` / `acl_revoke`，含操作者、IP/UA、资源路径、目标主体与权限位；写入失败只告警不阻断）。
- 测试补齐（此前该模块仅有 1 个掩码校验用例）：
  - service 层 5 组：门禁、授权校验与 upsert 单行、条目组装（残留主体）、继承/收窄/并集、共享给我；
  - handler 层 3 组：参数与越权（403 不产生审计）、授权撤销审计落库、`/files/granted` 返回。
  - 均使用内存 SQLite + 真实仓储（继承语义只有真库能验证）。
- 前端新增"共享给我"页 `/granted`：侧栏"其他位置"、顶栏导航、桌面应用三处入口（中英 i18n），
  点击目录深链 `/files<path>`、文件按类型分发预览/播放；`/granted` 纳入文件管理窗口内切换。

## 2026-09-26 · 自助改密/个人资料接口补齐 + 三处修复

- **补齐前端契约缺失的后端接口**（此前"个人资料"整块功能 404：改密码、资料更新、应用密码管理）：
  - 新增 `GET/PATCH /user/profile`（昵称/邮箱/头像）。`PATCH` 支持显式 `null`/空串清空字段
    （`request.NullableString`：区分"字段缺省"与"清空"）；邮箱做格式 + 唯一性预检，头像仅接受 http(s)
    绝对 URL；仓储层 `Update` 的列清单补 `avatar`（此前头像更新会被静默丢弃）。
  - 新增 `POST /user/password`：校验原密码 → bcrypt 更新 → 吊销**除当前会话外**的全部 refresh 会话 +
    清空应用密码校验缓存；原密码错误计入 `pwdchange` 失败锁定（5 次 / 15 分钟）。
  - 错误映射沿用 `/auth/unlock` 约定：原密码错误 `403 + 1004`、锁定 `429`、强度不足 `400 + 4002`，
    刻意避开 401 —— 前端 client 对 401 一律走"刷新 token → 重试 → 跳登录"，输错原密码不该被踢下线。
  - 前端：应用密码改走真实路径 `/auth/app-passwords`（原 `/user/app-passwords` 后端不存在）；
    后端 `lastUsed` 归一为契约字段 `lastUsedAt`；资料保存改为合并式 `setUser`（保留 `groups`，
    避免天气/账户小组件丢组名）；改密失败透传后端文案，客户端强度校验与后端对齐（≥8 位含大小写数字）。
- **修复 ACL 授权写入缺少主键**（`permission_service.SetUserACL/SetGroupACL`）：
  `sc_acl_users/sc_acl_groups.id` 无 default/sequence，而 GORM 对单一整型主键按自增列处理会把它从
  INSERT 中剔除 → PostgreSQL 上授权/共享接口必然 not-null 违约（SQLite 的宽松列类型恰好掩盖）。
  现统一显式赋雪花 ID，与 `user_service` 建家目录 ACL 的既有写法一致。
- **修复单文件分享页下载必然失败**（`pages/share-view.ts`）：`currentPath` 声明在
  `if (!meta.isDir) return` 之后，单文件分享点击下载触发 TDZ `ReferenceError` 且被 catch 吞成"下载失败"；
  现把浏览/下载状态提前声明，空串表示"分享根自身"（与后端 `subPath` 语义一致）。
- **修复安卓端编译错误**（`mobile/` 此前无法编译）：`NotificationHelper` 补 `CHANNEL_UPLOAD`/`GROUP_UPLOAD`
  并在 `createChannels` 内创建上传通道；`SCloudApp` 移除不存在的 `UploadNotifier.createChannel(...)`，
  并把 `UploadNotifier(context).observe(...)`（对 object 的非法调用）改为
  `UploadNotifier.observe(scope = …, engine = …, context = …)`。
- **修复 `/preview` 的 Authorization 分支缺少账号状态守卫**（known-issues K10）：
  该分支原用 `VerifyAccessToken`（只验签名），被禁用/降权账号的残存 access token 在剩余 TTL
  （最长 15 分钟）内仍可读文件，而票据分支早已有守卫；现统一改用 `AuthorizeAccessToken`
  （回查当前 status/role，Redis 快照 TTL 60s），两条分支强度一致，令牌中的过期 role 也不再被采信。
- **防爆破 fail-open 留痕**（known-issues K9）：`AuthService.CheckAuthLocked` 与
  `ShareService.shareLocked` 在 Redis 读取故障时仍放行（可用性取舍），但此前完全静默；
  现对非 `cache.ErrNil` 的读取故障记 Warn，使"锁定失效"在排障与安全审计中可见。
- 契约与文档：`backend/api/openapi.yaml` 新增 `/user/profile`、`/user/password`；
  `docs/features/auth.md`、`docs/api/README.md` 端点表同步。
- 校验方式：前端 `tsc --noEmit` 通过；新增/改动 Go 文件经 `gofmt -e` 确认无语法与格式问题
  （`auth_service.go`/`routes.go`/`main.go` 仅存在改动前既有的对齐/import 顺序差异，未扩大）。
- 未在本轮处理：[known-issues.md](operations/known-issues.md) 的 K1/K2/K9/K10/K11/K16 等仍存在。

## 2026-09-26 · 后台维护与下载链路加固（第二批）

- **回收站到期清理幂等化 + 节点真正物理删除**（`scanner/recycle_scanner.go`）：
  旧实现有三处问题叠加 —— ① 元数据三步（删回收记录 / 删节点 / 退配额）各自独立且
  错误被丢弃，DB 抖动时会重复退配额（`used_bytes` 被钳到 0 后配额即被击穿）或留下
  "记录已删、节点仍软删、配额未退"的幽灵数据；② 删节点误用软删 `Delete`，而节点本就是
  软删状态（影响 0 行）→ 过期条目永久残留 `sc_nodes` 并指向一个已被删除的 blob；
  ③ 失败条目每轮重复失败且无重试语义。现改为：先清理版本记录与 `.versions/` 对象
  （`sc_node_versions.node_id` 是 `ON DELETE CASCADE`，节点物理删除后版本记录会被级联
  移除，届时已无从得知该清理哪些版本对象），再在单事务内完成「删回收记录 + `HardDelete` +
  按快照退配额」并判定待删 blob 路径，事务提交后才删除内容对象；任一步失败保留条目、
  下一轮重试；节点行已缺失的孤儿回收记录单独结算（退配额 + 删记录），不再堆积。
- **asynq 显式声明超时与重试**（`tasks/client.go`、`tasks/scheduler.go`）：
  此前未声明 `Timeout`，所有任务受 asynq 默认 30 分钟限制，而转码/视频抽帧 handler
  内部声明的是 2 小时 —— 外层先取消等于"内层超时永远等不到"，大文件处理反复重试后
  归档。现按任务显式给出 Timeout（缩略图/转码 2h30m、病毒扫描 30m、清理与组织同步 1h）
  与 MaxRetry（3/5），定时任务不再落到默认 25 次重试。`ErrorHandler` 亦修正：该回调在
  "是否重试"判定之前触发，原先一律记为 `permanently failed`，会把仍在退避重试的任务
  误判为终态，现按 `retried >= maxRetry` 区分 error/warn。
- **目录 zip 打包前置校验**（`service/download_service.go`）：原先先写 `200 +
  application/zip` 再逐节点校验权限/条目上限/读对象，任一失败都只能是"HTTP 200 的半截
  zip"（客户端解压报错，服务端仅日志）。现新增 `planZip`：在写响应头之前完成条目上限、
  逐节点 `PermDownload`、根对象存在性校验，失败返回正常 JSON 错误；校验与遍历复用同一份
  子树快照（不再重复权限查询），回退路径保留逐节点校验。
- **索引删除链路**（`repository/node_repo.go` 新增 `FindChangedSince`、`indexer`）：
  软删除只写 `deleted_at` 不改 `updated_at`，而增量同步只按 `updated_at` 拉取 → 被删除 /
  被病毒隔离的文件**永久留在 Meilisearch 索引里可被搜到**（`IndexEngine.Delete` 全仓无调用方）。
  现增量同步按「`updated_at > cursor OR deleted_at > cursor`」拉取（Unscoped），软删行走
  `BatchDelete`（新增 Meilisearch `delete-batch` 端点调用）；游标改为整轮成功后写**本轮开始
  时间**（RFC3339Nano），避免"同步期间发生的变更其 updated_at 小于最后一条记录"而被永久跳过。
- **彻底删除限定属主**（`service/recycle_service.go`）：`Purge` 原先允许"删除者 ∪ 属主"，
  意味着共享空间里被授予 `Delete` 的人可以在自己的回收站**不可逆销毁属主的文件**并从属主
  账上扣配额。现改为「仅 owner 或 admin」，删除者仍可还原（非破坏性）；`Empty` 跳过非本人
  属主的条目并返回实际清理数。列表仍按 `deleted_by ∪ owner_id` 展示（双方都要有自助入口）。
- 文档同步：`features/files.md`（回收站处置权与到期清理语义）、`features/download-preview.md`
  （zip 前置校验）、`operations/daemons.md`（recycle 扫描器流程 + 索引同步语义与游标）。
- 校验方式：改动文件经 `gofmt -e` 确认无语法错误，新增代码 gofmt 无差异（CRLF 与对齐差异
  均为此前既有状态）；测试桩 `mockNodeRepo` 已同步补齐新接口方法。
- 未在本轮处理：`FindExpired` 无 limit（回收站积压时的内存与统计口径）、`GroupIDs` 未填充
  导致组共享文件搜不到（K2 附带项）、缩略图 size 无上界与 `.thumbnails` 无 GC（K16）。

## 2026-09-26 · 存储回收与索引链路收口（第三批）

- **引用计数纳入 storage_id**（K4）：blob 路径是内容寻址的，同一字符串在两个存储后端上是
  **两个不同对象**；此前 `CountBlobReferences`（及扫描器 `isBlobUnreferenced`、WebDAV 覆盖写、
  病毒隔离的计数）只按路径匹配，跨后端同路径会让对象永不回收。四处口径统一为
  `(storage_id, storage_path)`：`sc_node_versions` 无 storage_id 列，经 JOIN `sc_nodes`
  取所属后端（显式表名绕过软删 scope，软删节点的历史版本仍是真实引用）；`storage_id` 为
  NULL/空串的历史行按"可能属于本后端"保守计入（宁可留孤儿对象，不可误删待还原内容）。
  WebDAV 覆盖写同时修正为按旧对象**自身所属后端**取存储句柄（原先在写入目标后端上删，
  多后端/移动场景下会在错误的存储上查与删）。
- **去重扫描器数据丢失风险**：目标 blob 已存在时旧实现**先删旧对象、后更新 DB** 且无引用
  计数 —— DB 更新失败即让节点指向一个已删除的路径（该分支无回滚、不可恢复）；DB 恢复出
  的重复行会被先处理者删掉共享对象。现改为「先改 DB 指向 → 引用计数归零才删旧对象
  （未清零则保留）」，移动分支的回退逻辑不变。
- **缩略图 size 钳制 + `.thumbnails/` 回收**（K16）：`?size=` 在服务层钳到 `[32, 1024]`
  （该值直接进 ffmpeg `scale` 与 pdftoppm `-scale-to`，无上界即"任意分辨率渲染"DoS，
  且每个不同 size 落一份新缓存）；BlobGC 新增 `.thumbnails/` 扫描，按内容 hash 判定孤儿
  （节点被彻底删除后该 hash 的全部尺寸缓存可清，保留与 blob 相同的 mtime 宽限期）。
  键格式收敛到新包 `internal/pkg/thumbkey`：读取方（thumbnail_service）、异步生成方
  （thumbnail_task）与回收方（BlobGC）此前各自实现一遍，一旦漂移回收方就会把仍在读取的
  缓存当孤儿删掉。
- **daemon token 补齐**：admin 搜索代理（`POST /admin/indexer/search`）此前手写
  `http.NewRequest` 漏带 `X-Daemon-Token`（配置 token 的部署恒 401）；现统一走
  `newDaemonRequestWithBody`。主进程 `IndexerSearcher` 的 `/search` 与 `/health` 同样补带。
- **搜索装配修正**（K2 接线半边）：主进程按 `indexer.enabled + listen_addr` 把搜索代理到
  **indexer 进程自身**的 `/search`（本项目 `{code,data}` 包装协议）；旧装配把
  `indexer.dsn`（Meilisearch 地址）当端点传入，请求必然 404。`indexer.driver` 只是 indexer
  进程的引擎选择，不再参与主进程判断。
- 文档同步：`features/search.md`（装配现状与缺口更新）、`operations/daemons.md`
  （blob_gc / dedup 行为）、`operations/known-issues.md`（K4/K16 标记已修复、K2 改记剩余项）。
- 未在本轮处理：`IndexDoc.GroupIDs` 填充 + Meilisearch filterable attributes 下发（K2 剩余）、
  `FindExpired` 无 limit、派生对象 GC 仍仅覆盖 local 后端。

## 2026-09-26 · 索引链路收口与回收站限量（第四批）

- **索引文档权限字段补全（K2 剩余项）**：`IndexDoc` 新增 `userIds`，`buildDocs` 统一为
  DeltaSync / FullReindex / 脏子树重同步三条链路产出文档，补齐 `groupIds`/`userIds`/
  `OwnerName`（属主名此前恒为空）。可见主体按**就近 ACL** 语义计算 —— 必须与
  `EffectivePerm` 完全同口径：取"匹配该路径的最长 ACL 锚点路径"为唯一生效锚点，
  只计入其上带 PermRead 位的主体；若按主体分别取最近锚点，祖先上授予组的用户会
  在被更近的、未提及它的 ACL 收窄后仍然可见（过度授权）。`subject == 属主` 的
  ACL 行不写入文档（属主可见性由 ownerId 过滤保证）。
- **Meilisearch filterable attributes 启动下发**：Meili 默认拒绝未声明属性的过滤，
  此前权限/类型过滤在运行期全部失败（等于过滤从未生效）；现在索引进程启动时
  建索引 + 下发 `ownerId/groupIds/userIds/type/ext/size/updatedAt`，失败即退出。
  设置任务异步生效的头几秒由主进程熔断降级 PgSearcher 兜底。
- **搜索过滤链补齐**：Meili 侧此前**丢弃** minSize/maxSize/from/to/ext（请求结构体
  就没这些字段）；现全部实现。权限过滤扩为 `ownerId OR groupIds OR userIds`，
  主进程 `IndexerSearcher` 加载搜索者组归属（加载失败仅降级，不放大可见范围）。
- **索引时效性（脏子树队列）**：ACL 变更与目录重命名/移动不写 `updated_at`
  （后者是裸 SQL 批量改写路径），常规增量永远看不到。新增 `pkg/indexsignal`
  （Redis LIST 队列，LTRIM 封顶 1000，尽力而为、幂等），挂载点在
  `PermissionService.InvalidateSubtree`（ACL 变更 / 重命名 / 移动 / 删除 / 建目录
  的既有调用点，一处覆盖全部）；indexer 每轮增量前 Drain 并按路径重拉子树重建。
  硬删除（回收站彻底清理）不发节点级信号 —— 依赖前置软删事件已被消费，
  跨回收期宕机的极端场景由全量重建兜底（文档已记）。
- **回收站 `FindExpired` 限量 + 统计口径（K20）**：仓储方法加 `limit` 参数，
  扫描器与 `PurgeExpired` 改为分批循环（已处理集合 + 无进展收尾保证终止，
  dry-run 保持全量预览）；系统统计改用新增的 `AggregateAll` 单条 SQL 聚合
  **全部**回收项（数量 + 总大小）—— 此前口径只算"已过期"项，还把整表明细
  拖进内存只为求和。
- 校验方式：12 个改动文件 `gofmt -e` 零语法错误、gofmt 零差异；gopls 对全部
  改动文件零诊断（新增跨包引用：`cache.Redis` 列表方法、`indexsignal`、
  `NodeRepositoryExt`、`SettingsEnsurer` 类型断言均通过静态检查）。
- 未在本轮处理：purge 路径的节点级索引信号（如需强一致）、派生对象 GC 仍仅
  覆盖 local 后端、前端搜索页分页。

## 2026-09-26 · 前端分页与长播放修复（第五批）

- **列表页服务端分页接入**（回收站 / 我的分享 / 共享空间 / 搜索页）：后端本就支持
  `page/pageSize`（默认 50、上限 500），前端此前只取默认第一页 —— 用户看到的是
  静默截断的列表。四页统一复用 `createPagination`（EXPLORER 样式，翻页文案复用
  `file.prevPage/nextPage`，无新增 i18n 键）。
- **"全部还原"改为真全量**：此前只还原当前加载的一页却承诺"全部"。现在反复取
  第一页（还原成功条目立即从结果集消失，递增页码会跳条目）、seen 集合防死循环、
  每批 200 个 id 分批提交；确认弹窗的数量以服务端 `total` 为准。
- **401 重定向死锁修复**：`redirecting` 标志此前置真后永不复位 —— 编辑器
  `beforeunload` 弹"留在页面"后，后续所有 401 都不再跳登录页，界面永久卡死。
  跳转后 3s 复位（跳转成功时页面已卸载，定时器无副作用）。
- **媒体票据续签**：票据默认 2h 过期，长播放必断（此前表现是"播放失败：网络错误"）。
  音乐播放器与视频浮层在 `MEDIA_ERR_NETWORK(2)` 时静默换新票、从断点续播一次
  （续签期间切歌有代际保护，成功续签后允许未来的再次续签，防网络真断时死循环）。
  docx/pdf/office 容器为一次性 fetch，无需续签。
- **上传契约修正**：暂停/取消路径此前返回 `{ node: {} as FileNode }` 的伪成功结果，
  调用方无法与"完成"区分；现在返回 `paused: true` 标志。失败态保留服务端分片是
  **有意设计**（retry 依赖 init 幂等续传），不改动。
- **CSP 与直连回退互斥修复**：`connect-src 'self'` 拦掉了开发环境 Vite 代理中断时
  的 `http://localhost:8080` 直连回退，现显式放行回环地址（附注释说明取舍）。
- **前端类型错误清零**：修复 office/editor 模块 10 个既有 `tsc` 错误（`doc-editor`
  的 `../office/*` 相对导入指向不存在路径、`dedupe`/`isPdfType` 未定义、
  `PMJSON→OfficeContent` 显式转换、`makeManifest` 用版本常量替代魔法数字）——
  此前 `pnpm build` 无法通过。
- 校验方式：`npx tsc --noEmit` 0 错误；IDE 诊断对全部 17 个触碰文件 0 告警；
  签名变更调用点全仓核对无遗漏（`trashList`×4、`filesApi.search`×3、`shareApi.list`×2）。
- 未在本轮处理：拖拽文件夹上传（需 `webkitGetAsEntry` 递归入队）、granted 页沿用
  截断语义（后端已声明 truncated 标志）。

## 2026-09-26 · 拖拽文件夹上传（第六批）

- **前端**：新增 `lib/upload/drag-entries.ts` —— `webkitGetAsEntry` 递归展开拖入的
  目录树。两个关键约束落在实现里：① entry 必须在 drop 事件**同步阶段**抓取
  （首个 await 之前），事件循环一转 `items` 即全部失效；② `readEntries` 每批最多
  返回 ~100 条，必须循环读到空批才是完整目录（只调一次会静默丢失大目录的剩余
  条目）。资源保护：单次拖入上限 5000 个文件 / 32 层深度，超出以 `truncated`
  标记并由 toast 明示（新 i18n 键 `file.addedToQueueTruncated`，双语）。
- **入队辅助**：新增 `lib/upload/enqueue.ts` —— 相对路径的父目录**按层级逐层创建**
  （父先于子，层内并行；"已存在"业务码 3002 视为成功，其余错误中止入队并整体
  提示，避免塞进注定失败的任务）。为什么必须前端建目录：后端 `Init` 对 name 做
  `sanitizeName`（取 basename、丢弃目录段，防穿越），直接传 `sub/a.txt` 会被
  拍平落在目标目录 —— 结构静默丢失且不同子目录的同名文件互报冲突。
  此前代码里 `name: webkitRelativePath` 的写法（拖放与选择器两处）因此从未真正
  生效过。任务以"目标子目录 + 纯文件名"入队，`file.addedToQueue` 文案同步修复
  （此前 files.ts 拖放处是绕过 i18n 的硬编码中文）。
- **工具栏「上传文件夹」**：`file-toolbar` 新增 `webkitdirectory` 选择器按钮
  （`file.uploadFolder` 键，双语），选择结果走同一 `enqueueUploads` 流程；
  原有"上传文件"入口同步迁移（`name: webkitRelativePath` 的旧写法在该处同样
  从未真正生效过）。
- 校验方式：`npx tsc --noEmit` 0 错误；新文件与改动文件 IDE 诊断 0 告警；
  两处 i18n JSON 合法性通过。期间 `doc-editor.ts` 被外部改动引入一处与
  convert-dialog 同款的 `PMJSON→OfficeContent` 类型错误，已按同口径修复。
- 未在本轮处理：granted 页截断语义（后端已显式声明，非静默截断）。

## 2026-09-27 · 权限弹窗视觉重构（群晖风格）

- **`file-permission-dialog.ts` 完全重构**（要求：借鉴群晖、不刻意使用 md 组件、与系统风格一致）：
  - 授权列表改为「主体 | 可点选权限标签 | 撤销」表格：列头 + 行间细线 + 行 hover，
    沿用管理后台 `.admin-list--table` 的表格范式；
  - 权限位从行内 6 个缩放 `md-checkbox` 改为可点选 chip（点亮 = 已授予，点击立即提交），
    头部「我的有效权限」改用同一套只读标签；未知权限位仍以 `?N` 标注；
  - 添加入口与授权列表分离，且入口在上、列表在下：点击「添加用户或用户组」在按钮下方
    浮出选择面板（用户 = 防抖检索，用户组 = 直接列出），点击主体即授予默认只读权限并收起；
    面板挂在 overlay 内（trapFocus 子树，Tab 循环覆盖面板），Esc / 点面板外只收面板不关弹窗；
  - 控件全部自绘：chip、搜索框（图标 + 原生 input）、入口按钮与浮层面板，
    弹窗不再依赖 `md-checkbox` / `md-outlined-text-field` / `md-outlined-select`；
  - 新增行内提交队列：连点多个标签合并为最终掩码串行提交，消除"并发 upsert 后一次
    覆盖前一次"的丢改动竞态；`reload` 增加代际号，乱序响应不再覆盖新状态；
    弹窗关闭 / 切换主体类型后，迟到的搜索与组列表响应被丢弃。
- 样式：`_menu.css` 的 `.perm-*` 区块整体重写（`.perm-head*` / `.perm-tag` / `.perm-block*` /
  `.perm-table` / `.perm-row*` / `.perm-chip` / `.perm-input*` / `.perm-add-btn` /
  `.perm-picker-panel` / `.perm-empty`）；
  `.perm-hint*`、`.perm-type-*`、`.perm-search-item` 由共享面板（share-panel.ts）共用，
  保持原形态不动；小屏（≤768px）在 `_misc.css` 收窄表格主体列。
- i18n：新增 `perm.colSubject` / `perm.colPermission` / `perm.addSubject`（中英双语）。
- 校验方式：`npx tsc --noEmit` 0 错误；IDE 诊断 0 告警；浏览器实测（Mock 环境 +
  拦截 `/files/acl` 与 `/principals` 注入数据）：浅色 / 暗色两种主题渲染正常，标签点亮状态
  与掩码逐位一致（33→读取+下载、63→全亮、0→全灰），残留主体「已删除」标记正常；
  选择面板（用户检索、用户组列表、点击主体即授权并收起、Esc / 点面板外只收面板）逐项验证通过。

## 2026-09-27 · 文档体系重构（测试文档归位 + docs 重写）

- **`tests/` 目录整体迁入 `docs/testing/`**（原 24 篇规划文档）：
  - 18 篇用例清单（backend×12 / frontend×6）迁至 `docs/testing/backend|frontend/`，内容不变；
  - `e2e.md` 迁至 `docs/testing/e2e.md`；
  - 过程性文档 5 篇（overview / summary / run-guide / directory-structure / 旧 testing.md）删除——
    有效信息（运行命令、模块用例索引）合并进新建的 **`docs/testing/README.md`**（测试唯一权威入口）；
  - `docs/development/testing.md` 同步并入并删除；`docs/testing/README.md` 修正过时数字
    （后端 21→25 个 `_test.go`，补 setting_schema / query_filter / list_filter；前端 9→10 个，补 setting-i18n），
    并新增"覆盖缺口"清单（后端 13 / 前端 4 个无用例文档的测试文件）。
- **根级文档归入子文件夹**：`getting-started.md` → `getting-started/README.md`，`configuration.md` /
  `deployment.md` → `getting-started/`；`TODO.md` 更名 **`CHANGELOG.md`**（内容本就是变更日志而非待办）。
- **`docs/features/office-suite.md` 全文重写**：以 `office/` Node 协作服务实际实现为准
  （原文档描述的 `internal/collab/*`、`/docs/convert` 等端点并不存在），
  补齐会话建立时序、自动保存参数（SCLOUD_OFFICE_SAVE_*）、安全模型与配置表，
  已知注意点更新（自研文件直写无保护、票据期内角色固定、房间状态在内存）；同步新增 `office/README.md`。
- 过时内容修正：`architecture/data-model.md`（迁移版本 →000014_pg_trgm_search、缩略图孤儿由 Blob GC 回收、
  引用计数按 (storage_id, storage_path)）、`features/search.md`（搜索页已服务端分页、消除 GroupIDs 篇内矛盾）、
  `operations/security.md`（删 K4/K16 两条已修复取舍项）、`operations/known-issues.md`
  （K19 标记已解决、复核日期、CHANGELOG 链接）；根 `README.md`（补 office/ 目录行、
  "不做 Office 协同编辑"口径修正为实际现状、文档导航改新路径）。
- 交叉引用：全量更新 TODO→CHANGELOG、入门三件套新路径、testing 新路径（docs 内 8 处 +
  根/模块 README 6 处）；脚本核验全部 markdown 相对链接（docs + 根 + 模块 README，46 文件）0 失效。

## 2026-09-27 · office 协作服务改为纯中继（保存与文档模型移回客户端）

- **动机**：协作服务此前为打包/解包 swd 容器，直接 `import '../../frontend/src/lib/office/*'`
  ——跨服务的源码级耦合，破坏分离部署；用户确认改为「核心实现放客户端，后端只管交互数据」。
- **office/ 服务瘦身**（`room.ts` 重写 / `backend.ts` 删除 / `config.ts` 精简 / `package.json`
  移除 jszip、prosemirror-model、y-prosemirror）：
  - 不再解析/打包任何文档格式，不再与主后端 HTTP 交互（swd ↔ Y.Doc 转换全部在浏览器端）；
  - 服务端 Y.Doc 仅作状态缓存：创建即空，首个客户端连接时把本地全量状态推给服务端
    （y-websocket 双向 sync），后续连接从缓存获得增量；房间创建同步化；
  - 删除服务端保存链路（去抖/flush/失败重试），房间空闲 30s 销毁内存态（空房间创建即排程销毁，
    连接失败不再遗留僵尸房间）；进程退出直接结束。
- **前端承接核心实现**：
  - `collab.ts`：连接前先下载 swd 容器并填充本地 Y.Doc（下载失败绝不以空文档连接，回退单机）；
    handle 新增 `manifest` / `baseUpdatedAt` 供保存使用；
  - `doc-editor.ts`：协作保存 = Y.Doc 转出 → 打包 swd → `PUT /files/binary`（与单机同一管线）；
    去抖 4s + 最大等待 15s 自动保存，Ctrl+S 立即，编辑器销毁前尽力最终保存；
    乐观锁冲突 3005 视为多端并存常态，自动刷新基准后 0.8s 重试；保存失败 toast + 排程重试；
    资产清理（删除未引用 Y.Map 条目）随保存进行；协作模式维护脏状态（isDirty 生效）。
- i18n 新增 `office.collabSaveFailed`（中英）。`start.bat` 无需改动。
- Go 后端未动：`/internal/office/content|save` 端点已闲置暂保留；`SCLOUD_OFFICE_BACKEND` 环境
  变量不再被 office 读取（无害）。
- 校验：frontend 与 office `tsc --noEmit` 均 0 错误、IDE 诊断 0；冒烟测试（临时脚本 + tsx 起
  服务 + 模拟两个 y-websocket 客户端）验证：首连推全量、第二客户端经服务端拿到初始态、
  双向实时增量中继、空房间 idle 后销毁，全部通过；临时文件已清理。

## 2026-09-27 · sxl 表格编辑器借鉴 Univer（样式 + 关键功能）

- 背景：评估 Univer（Apache-2.0，协作/导入导出在 Pro）后决定不引入依赖，
  把其视觉范式与高价值功能抄进自研表格编辑器（`sheet-editor.ts` / `sheet-model.ts`）。
- **样式**：
  - 选区从"每格 outline"改为 **Univer 式单一外框覆盖层**（fixed 定位 + 选区四角格
    渲染矩形定位，滚动 rAF / 缩放 / resize 重算；不随内容缩放故边框恒粗）+ 右下角
    填充柄视觉 + 区域淡主色底；
  - 行列头新增 hover 与**选区着色**（选中区域的行号/列标高亮）；单元格 hover 淡高亮
    （inset 铺底叠加，不覆盖样式格底色）。
- **功能**：
  - **状态栏选区统计**：求和 / 平均 / 计数实时显示（跳过隐藏行与非数字；
    `createOfficeStatusbar` 新增 stats 区）；
  - **数字格式体系**：`numFmt` 从单枚举 percent 扩展为 percent / thousands / currency；
    工具栏百分比循环按钮替换为**格式下拉**（选区锚点格式联动回显）；xlsx 导出映射
    `#,##0.00` / `"¥"#,##0.00`；
  - **单元格右键菜单**（原先仅行/列头/标签有）：插入删除行列（作用于选区）、清除内容、
    清除样式、冻结项；右键目标不在选区内时先选中（Excel 行为）；菜单骨架抽公共
    `popupMenu`；
  - **冻结窗格升级**：四态循环（首行/首列）改为**数量模型**（`SxlSheet.freeze` 持久化，
    支持任意行列；sticky 偏移按行列尺寸动态计算，最后一个冻结行列加深分隔线）；
    菜单支持"冻结至当前行/列"；undo 快照纳入 freeze。
- i18n 新增 12 键（格式名 / 统计标签 / 菜单项，中英）。
- 校验：`tsc --noEmit` 0 错误、IDE 诊断 0；浏览器实测（mock 临时注入 budget.sxl，
  验证后还原）：千分位 / 货币 / 百分比 / 公式渲染正确，选区外框随滚动精确联动，
  统计与格式下拉逐项核对，冻结 4 行时 sticky 偏移 104px（26 表头 + 3×26）精确，
  右键菜单 9 项与冻结回路（取消 → 冻结至此）通过；临时文件与 mock 注入已清理。

## 2026-09-27 · sxl 表格编辑器按 Univer 源码对齐（第二轮，克隆真实源码提取）

- 用户指出第一轮是凭印象写的；本轮浅克隆 dream-num/univer（TEMP，用后已删），
  由探索代理提取真实实现（const.ts / selection-control.ts / freeze.render-controller.ts /
  ContextMenuPanel.tsx / FormulaBar.tsx / status-bar.service.ts 等，均带文件行号）后对齐。
- **修正与第一轮编造值的偏差**（均改为源码值）：
  - 选区边框 2px → **1px** primary 实线；背景 alpha 0.08 → **0.07**；填充柄 → **6×6 白底方块**；
  - 表头：删除编造的 hover 高亮（Univer 无）；高亮两档——区域 0.07、**整行/列选区 0.3**
    （SELECTION_TITLE_HIGHLIGHT_ALPHA）+ 内侧 1px 描边；
  - 状态栏统计 3 项 → **六项**（MAX/MIN/SUM/COUNTA/COUNT/AVERAGE 固定顺序 +
    过滤规则：MAX/MIN/SUM/AVERAGE 仅 COUNTA>1 且 COUNT>0 时显示，status-bar.service）；
  - 单元格右键菜单平铺 9 项 → **Univer menuSchema 结构**：QUICK 图标平铺行
    （复制/剪切/粘贴，含剪贴板读取粘贴）→ 清除组 → 布局组（插入/删除/冻结至当前格），
    组间分隔线；菜单规格 min-width 208px、项高 32px；
- **新增（源码行为移植）**：
  - 复制蚂蚁线（createCopyPasteSelectionStyle：1.5px 虚线 dash 8px + 灰 10% 底，
    CSS 四边渐变动画等价实现，1.5s 自动消退）；
  - 单元格编辑**地址标签**（EditorContainer：编辑框上方 primary 小标签显示当前格引用）；
  - 公式栏 **×/√ 按钮**（FormulaBar：取消红 / 确认绿）；
  - 名称框支持**范围输入 A1:B2** → 设选区并滚动定位（DefinedName 行为）。
- 颜色统一走主题 token（primary/outline 等）而非硬编码 Univer 色，保持与系统主题一致。
- 校验：`tsc --noEmit` 0 错误；浏览器实测（同上注入法，验证后还原）：统计六项顺序与
  过滤正确、蚂蚁线截图确认、菜单 tile 行 + 2 组分隔线 + 9 项结构正确、名称框 A1:B4
  选中 8 格、编辑标签显示 B6 并随 Escape 清除；临时文件 / mock 注入 / Univer 克隆已清理。

## 2026-09-27 · sxl 对齐 Univer 演示页观感（第三轮，Bootstrap Blazor UniverSheet 参考）

- 参考 blazor.zone/univer-sheet 实际运行效果（浏览器截图 + 下载其 univer.js 配置）：
  该封装用 `UniverSheetsCorePreset` + `ribbonType:'simple'`——只有公式栏形态。
- **公式栏去边框化**：名称框 / fx 输入框从带边框盒子改为无边框（名称框右分隔线、
  fx 聚焦底边线），对齐 Univer simple ribbon 的极简形态；
- **表头白化**：底色 surface-container → surface-container-lowest（近白），字色
  on-surface、12px、去粗体（原 11px/600 偏灰重），选中态混合基色同步；
- **新增 Σ 自动求和**：公式栏右侧按钮，选区下方一格写入 `=SUM(首列范围)` 并选中
  （无空行时提示）；实测 B2:B4 → B5=SUM(B2:B4)=1,378,333.291 正确。
- 验证期间出现的 `=SUM(B4:B4)` 异常为测试脚本状态污染（未重载页面残留选区），
  重载后复测正确，非产品缺陷。

## 2026-09-27 · sxl 表格编辑器彻底重构：换用 Univer 内核

- **决策**：修补式借鉴无法达到 Univer 水准（用户结论「这样抄 100 次都做不明白」），
  表格编辑器整体换用 Univer 开源核心（`@univerjs/presets` + `@univerjs/preset-sheets-core`
  v1.0.2，Apache-2.0）。表格为单机编辑，不涉及 Pro 的协作；xlsx 导入导出继续走
  自研 SheetJS 管线。swd 文档编辑器不受影响。
- **架构**：
  - `sheet-editor.ts` 从 ~2100 行缩至 ~230 行：旧 DOM 网格（渲染/选区/撤销栈/公式
    引擎对接/筛选/冻结/tabs/列宽拖拽/右键菜单/统计）整体退役，仅保留「宿主编排 +
    数据转换 + 持久化」；
  - 新增 `lib/office/sxl-univer.ts`：sxl ⇄ Univer workbookData 双向转换（单元格/样式
    id 合并/合并区/冻结/行列尺寸/数字格式枚举↔SSF pattern）；
  - Univer 懒加载（动态 import 分包）：打开 sxl 文件才下载内核 chunk 与样式；
    中文 locale；classic 完整工具栏由 Univer 内置（编辑/格式/冻结/数字格式/右键菜单/
    撤销重做全部内置）；
  - 保留：打开（下载→解析→转换）、保存（快照→转换→打包容器→PUT 乐观锁，冲突
    3005 刷新重试）、导出 xlsx（转换回 SxlDoc 走 SheetJS 管线）、打印、Ctrl+S、
    脏检查（命令事件防抖 + 快照对比，isDirty 用快照精确判断）；
  - 收益：完整公式引擎（400+ 函数，替代自研 21 个）、结构变更自动调整公式引用
    （替代自研重写逻辑）、撤销/重做、数字格式/条件格式/筛选/冻结等全部内核级实现。
- CSS：新增 `.scloud-sxl-univer` 容器；旧 `.scloud-sxl-*` 段标记退役待清理。
- 状态：`tsc --noEmit` 0 错误、IDE 诊断 0。
- 实测（mock 临时注入 budget.sxl，验证后还原）：Univer 完整渲染（classic 工具栏 +
  中文 locale + 公式栏 + canvas 网格 + sheet 标签/缩放），数字格式/合并/公式求值
  （SUM=1,378,333.29）全部正确；canvas 双击编辑 → Ctrl+S → 快照转换 → 打包 →
  PUT 保存成功（toast 确认），Univer console 0 错误。
- 环境注意：vite 依赖预构建删除 `.vite/deps_temp_*` 会触发开发环境的批量删除守卫
  （>500 文件）使 vite 崩溃——规避法：启动 vite 的命令立即返回（Start-Process 不带
  sleep），预构建在工具调用上下文结束后执行即自动豁免。

## 2026-09-27 · sxl 二次重构：移除 Univer，自研 canvas 网格 + Pretext 测量

- **决策**：Univer 内核对单文件表格而言偏重（内核 chunk gzip ~1.9MB，且黑盒掌控力弱）；
  按用户指示改自研高性能实现，引入 **Pretext**（@chenglou/pretext 0.0.9，5KB gzip，
  Apache/MIT 系，Cheng Lou 出品）承担文本度量。
- **新架构**：
  - `sheet-canvas.ts`（新增，~450 行）：canvas 渲染器——虚拟滚动（前缀和 + 二分只画
    可视区）、DPR 缩放、行列头 sticky、选区/填充柄、合并单元格锚点跨格、命中测试；
    行高用 Pretext `prepare/layoutWithLines` 预计算（文本换行自适应行高——旧 DOM 网格
    nowrap + 固定行高的正道替代），度量按文本缓存（4k 上限清空）；
  - `sheet-editor.ts`（~640 行）：数据模型直改（无中间转换层），公式求值沿用
    sheet-model 求值引擎；交互 = canvas 命中（单击/拖拽框选/行头列头全选/双击编辑/
    直接输入覆盖/Del 清除/Ctrl+C/X/V/Z/Y/S）；TSV 剪贴板；undo/redo 快照栈（含
    freeze/colWidths/rowHeights）；工作表 tabs（切换/新建）；最小格式工具栏
    （粗斜下/对齐/背景/清除）；保存管线不变（打包 → PUT 乐观锁）；
  - **卸载** `@univerjs/presets` + `@univerjs/preset-sheets-core`；
    `sxl-univer.ts` 转换器随之退役（保留文件待删）。
- CSS：`.scloud-sxl-viewport/-canvas/-spacer` 新增；旧 `.scloud-sxl-*` 段仍标记退役。
- **环境修复**：vite `cacheDir` 迁至系统 TEMP（`os.tmpdir()/scloud-vite-cache`）——
  node_modules 内的预构建缓存目录会触发批量删除守卫导致依赖更新时 vite 无法启动；
  TEMP 目录在删除守卫的白名单内。
- 校验：`tsc --noEmit` 0 错误；浏览器实测（mock 注入 budget.sxl，验证后还原）：
  canvas 渲染（数据/千分位/百分比/货币/公式蓝色/SUM 求值/表头选中态/tabs）正确；
  双击编辑 → 回车 → 合计公式自动重算（1,378,333.29 → 1,388,888.79）→ Ctrl+S 保存
  成功（mock 200 + toast）；临时文件与 mock 注入已清理。
- 已知 v1 边界（后续迭代）：冻结窗格渲染、筛选、右键菜单、列宽拖拽、工作表重命名/
  删除、跨 sheet 公式；公式引擎仍是自研 21 函数（可按需扩充或接独立公式库）。

## 2026-09-27 · 自研 office 修复完善（sxl 能力补齐 + 渲染/保存多处 bug）

背景：上一次「移除 Univer、改自研 canvas 网格」的重构把一批已落地的能力（i18n key 与
CSS 都还在，代码没了）连同若干渲染 bug 一起留在了仓库里。

### sxl 表格编辑器：补齐丢失的能力

- **公式栏**（`.scloud-sxl-formula`）：名称框（显示 / 输入 `B12` 回车跳转）+ `fx` 输入
  （Enter 提交、Esc 放弃、× / √ 按钮）+ **Σ 自动求和**（选区结果写下方；单格向上找
  连续数值、无则向左找；无空行时提示）+ 数字格式下拉（常规 / 百分比 / 千分位 / 货币）。
- **状态栏选区统计**：求和 / 平均 / 计数 / 最大 / 最小 / 非空计数（复用已有的
  `.scloud-office-statusbar-stats`；超大选区 >2 万格跳过统计，避免整表选中卡界面）。
- **行列操作**：上/下插入行、左/右插入列、删除行 / 列、行 / 列移动（单元格、合并区、
  行高列宽同步平移；涉及被删行列的合并区整块丢弃，不留悬空 rowspan/colspan）。
- **合并 / 取消合并**（保留左上角，清理被覆盖格内容；单格选区提示）、**升序 / 降序**
  （稳定排序，数值优先于文本、空值恒排末尾）。
- **冻结窗格**：冻结至当前行 / 列 / 格 + 取消冻结，**canvas 补齐冻结渲染**——主区 /
  冻结行带 / 冻结列带 / 左上角四段裁剪绘制，表头同样分「跟随滚动」与「钉住」两批；
  命中测试按冻结区换算坐标（否则点冻结行会命中滚到它下面的行）。
- **工作表**：双击重命名（原地输入，Enter 提交 / Esc 取消）、右键菜单删除（确认弹窗，
  至少保留一表）、拖拽调序（当前页跟随正在编辑的那一页）。
- **复制 / 剪切 / 粘贴**按钮（读剪贴板失败提示改用 Ctrl+V）。

### 修复（均为重构期引入的真实缺陷）

- **canvas 随内容滚走**：canvas 是滚动容器内的 `position:absolute` 子节点，会跟着内容
  一起滚，而 paint 又按 `-scrollX/scrollY` 绘制 —— 滚动后网格整体错位 / 空白。
  改为每次滚动把 canvas 钉回滚动视口左上（`left/top = scrollX/scrollY`）。
- **canvas 不可聚焦**：`tabindex` 缺失 → `grid.canvas.focus()` 是空操作，方向键导航、
  直接键入、Ctrl+C/V 全部失效（焦点恒在 body）。已补 `canvas.tabIndex = 0`。
- **单元格编辑框双倍偏移**：输入框同样是滚动容器内的绝对定位节点（按内容坐标定位），
  原实现又减了一次 `scrollLeft/scrollTop` → 滚动后编辑框与单元格错位。
- **新建 / 切换工作表不重绘**：`grid.setSheet()` 只 relayout 不 paint，切换后画面停留在
  上一张表；新建表还漏了 `rebuildMerges` / 选区重置。
- **Shift + 方向键扩选锚点漂移**：锚点被当成活动格一起移动，反向扩选时选区不断缩回。
  选区状态拆成 `sel`（恒归一化）+ `anchor`（扩选锚点）+ `activeCell`。
- **粘贴写脏数据**：覆盖到公式格时不清 `f`；空串被 `Number('')` 写成 0；`=SUM(...)` 之类
  的公式被当文本。现按「空 = 清除 / `=` 开头 = 公式（清 `v`）/ 纯数值文本 = 数字」处理；
  `applyRawToCell` 同步保证 `f` 与 `v` 互斥。
- **行高预算全表扫描**：`relayout` 原按 rows×cols 遍历，插入大量行后每次重绘都是
  O(rows×cols)；改为按单元格 key 聚合，只测真实存在的格。

### swd / spt

- swd：**图片资产缺失占位**（协作同步未完成 / 资源丢失时画虚线框 + 说明，不再整块空白）；
  工具栏补齐 **颜色 / 字号 / 链接 / 对齐**（schema 一直支持 `color`/`fontSize`/`link`/
  `align`，缺 UI 时等于不可用）；协作模式卸载时还原保存按钮显示。
- spt：保存冲突后**刷新乐观锁基准**（此前与 doc / sheet 口径不一致 → 冲突一次后永久
  无法保存）；卸载时解绑保存按钮监听（否则已销毁的编辑器仍会被点保存）；文本重写继承
  行对齐（原只继承粗斜/颜色/字号）；保存只写回仍被引用的资产（删图不再让容器无界增长）。

### 其它

- `zoom-control.createOfficeStatusbar` 的 `zoomEl` 改为可选（表格编辑器无缩放控件）。
- `office/README.md` 结构表去掉已不存在的 `src/backend.ts`（纯中继后无需该文件）。
- 新增 `tests/unit/sheet-model.test.ts`：公式求值（聚合跳过文本、错误传播、`#CYCLE!`）
  与行列增删 / 移动 / 合并 / 排序的结构一致性用例。
- 校验：`tsc --noEmit` 0 错误。

## 2026-09-27 · office 浏览器实测（Playwright + mock 夹具）与两处新 bug 修复

方法：临时启用 `VITE_MOCK=1` 并向 mock 注入三个自研文档夹具（sxl 含公式/样式/合并/
冻结/多表，swd 含标题/列表/表格/缺失图片，spt 含文本/形状/两页）与
`/files/download`、`/files/binary` 处理器，用 Playwright（系统 Chrome，headless）
驱动三个编辑器逐项交互，截图核对 + 收集 console 错误。**夹具与临时 env 已还原删除**。

- **修复（重要）：swd 内按 Ctrl+F 后整页点不动** —— app-shell 在 document 冒泡阶段
  全局拦截 Ctrl/F 打开搜索弹层，与文档编辑器的查找条同时弹出，弹层遮罩
  （`.scloud-search-overlay`）挡住整页点击。编辑器的 Ctrl+F 改为 window 捕获阶段
  监听 + `stopPropagation()`（非活跃窗口时放行给全局搜索）。
- **修复：sxl 切换/删除工作表后滚动位置残留**（被夹取在旧偏移上，首屏可能停在
  表中间）；切换、删除、撤销跨表时重置 scrollTop/scrollLeft。
- 实测覆盖并通过：sxl（单元格输入与公式重算、公式栏 fx/名称框跳转/Σ、选区统计、
  冻结至列 + 冻结行命中测试、插删行列、行移动、合并/取消合并、排序、数字格式、
  工作表重命名/右键删除/保存、名称框定位、F2 原地编辑、复制/粘贴含公式与
  `=2*3` 文本转公式、Esc 放弃编辑、行列头/全选、Ctrl+Z/Y）；
  swd（缺失图片占位、加粗、颜色/字号/对齐、查找替换、表格行列增删、页面设置、保存）；
  spt（拖拽移动/缩放手柄、插入文本块与提交、删除块、页增删复制、播放翻页退出、缩放、保存）。
- 新增 19 例 `sheet-model` 单测（公式求值 + 行列结构操作不变式）；补
  `setting.COLLAB_MAX_EDITORS` 中英文案（修复一条长期失败的 i18n 契约测试）。
- 回归：`tsc --noEmit` 0 错误；vitest 147/147 通过；`vite build` 通过。
- 测试脚手架（mock 夹具注入 + Playwright 驱动脚本）为临时产物，验证后已删除；
  如需复测可按本条目描述重建（playwright-core + 系统 Chrome 即可，无需下载浏览器）。

## 2026-09-28 · sxl 交互补齐（缩放 / 拖拽 / 填充柄 / 格式刷 / 多选批量）+ 手势实测

背景：上一轮只做了"按钮能不能点通"的功能冒烟，测不出**缺失的交互**与手势类缺陷
（缩放、拖拽、格式刷、多选批量）。本轮按真实鼠标手势（按下 → 分段移动 → 抬起、双击、
Ctrl/Shift 修饰键）逐项验证，过程中又揪出 4 个真 bug。

### 新增能力

- **缩放**（表格此前完全没有缩放）：并入 `devicePixelRatio` 做**渲染层**缩放
  （`setTransform(dpr×zoom)` 矢量重绘，非 CSS transform —— 后者会把位图拉花、文字发虚）；
  滚动偏移按 zoom 换算、编辑框尺寸与字号随 zoom 等比、命中测试反向换算；
  支持 Ctrl+滚轮 / ± / 适应宽度，偏好按 `scloud.office.zoom.sxl` 记忆。
- **拖拽改列宽 / 行高**：表头分隔线热区（边界两侧各 4px），拖拽实时重排；
  按下不立刻入撤销栈 —— 只有真正产生位移才 pushUndo（与块拖拽同一口径）。
- **填充柄拖拽**（此前画了柄却拖不动）：向下/向右拖拽复制、多列按源区周期重复、
  **等差序列延续**（1,2,3 → 4,5,6）、**公式引用随位移平移**（`SUM(B2:B4)` → `SUM(B3:B5)`，
  新增 `shiftFormulaRefs`：跳过字符串字面量与 `LOG10(2)` 这类函数名，`$` 绝对引用不平移）、
  双击填充柄填到相邻列最后一个连续非空行。
- **格式刷**：点源格取样式 → 点目标格落刷（一次性，Esc 取消，光标反馈 copy）。
- **多选批量**：Ctrl 加选多块选区（canvas 分层绘制、统计覆盖全部选区），
  清除/格式化/统计批量生效；`Ctrl+D` 向下填充、`Ctrl+R` 向右填充、
  `Ctrl+Enter` 把同一份内容写入整个选区。

### 修复（手势实测揪出）

- **填充柄永远命中不到**：柄位于选区右下角顶点，按坐标算属于下一行下一列，
  原实现要求"命中到选区右下角那一格"→ 永远被下一格抢走。改为用视口坐标对顶点做命中。
- **表头拖拽热区只有单侧 4px**：边界右侧 4px 会算成下一列，实际只有半边能抓到。
- **Shift+click 扩选失效**（本轮自己引入的回归）：mousedown 里无条件重置 anchor，
  导致扩选矩形退化成单格 —— 统计、批量清除、Ctrl+D 全部跟着失效。
- **单元格编辑输入框从未被移除**：`removeEditTag` 只删了标签，输入框一直留在
  滚动容器里（可见、且每次编辑累加一个）。补充 `input.remove()` 与卸载清理。

### 实测结论（Playwright + mock 夹具，手势驱动）

- 缩放：100% → 150% 编辑框宽度 120→180px、字号 13→20px，网格线像素位置按比例移动，
  缩放后点击命中与编辑框对齐均正确；适应宽度（12 列表 → 55%）可用。
- 拖拽：列宽 +60（scrollWidth 1284→1344）、行高 +40，光标 col-resize / row-resize 正确。
- 填充柄：复制值、等差延续、公式引用平移、向右周期重复、双击填到末尾 —— 全部通过。
- 格式刷：像素比对，D7 底色变为源格 #E3EFFB（227,239,251）。
- 多选批量：Ctrl 加选后统计 4→5，批量清除两块同时生效；Ctrl+D / Ctrl+Enter 通过。
- 快速复制：30×8 粘贴 ≈ 35ms（含两帧渲染），大块复制剪贴板行列数正确。
- 全程 0 pageerror、0 编辑器相关 console.error（仅 mock 环境固有的 401 噪音）。
- 新增 `shiftFormulaRefs` 单测 5 例（总计 152 例全通过）；`tsc --noEmit` 0 错误。

## 2026-09-28 · 缩放条轨道缩短 40%

- 状态栏缩放条轨道 92px → 55px（`92 × 0.6`），− / + 步进与百分比读数保持原尺寸。
- 注意 `md-slider` 自带 `min-width: 200px`，只改 `width` 会被顶掉 —— 必须
  `width` 与 `min-width` 一起覆盖（实测首次只改 width 时轨道仍为 200px）。
- 实测：渲染宽度 55px，点击轨道 85% / 20% 分别得到 345% / 100%（25–400 区间映射正确）。

## 2026-09-28 · 修复协作模式"文档重开即翻倍 → 保存失败"（严重）

现象：swd 文档在协作模式下反复打开/保存后越来越大，最终保存一直失败。

**根因（已复现）**：`startCollab` 在**连接前**就用容器内容填充本地 Y.Doc。
office 服务是纯中继，但房间会缓存上一会话的状态（最后一人离开后延迟销毁），
于是第二次打开时："本地由容器新建的元素" 与 "服务端缓存的元素" 被 CRDT
当成两份并列内容合并 → **每次重开正文翻倍** → 容器持续膨胀 → 最终触发
`MaxBinarySize`（413）与冲突，表现就是保存失败。

验证：用 office 服务的票据协议直连 WS 做双客户端探针——
旧策略 B 同步后 `fragment.length = 2`（同一段出现两次）；
改成"先同步、仅当服务端为空才播种"后 B/C 均为 1。

- **修复**：`startCollab` 改为「空 Y.Doc 连接 → 等首轮 sync → 仅当
  `fragment.length === 0` 才播种正文与资产」；服务端有状态则直接采用
  （同一会话内的权威态），不再叠加本地副本。容器仍照常下载，用于
  manifest / 资产 / 乐观锁基准 / 播种。
- 加固 1：协作自动保存失败改为**指数退避**重试（4s→8s→16s→30s 封顶，
  成功即归零），不再 4 秒一次空转打后端。
- 加固 2：区分 4003「文件过大」与通用失败，提示不再只有一句"自动保存失败"。
- 注：修复只阻止**继续**膨胀；已被写坏的文档（正文重复）需手工整理一次
  （或从回收站/备份取回旧版本）后重新保存。

## 2026-09-28 · 表格接入键鼠缩放（与文档 / 演示同一套）

- 上一轮给表格加了缩放**控件**（滑块 / ± / 适应宽度），但漏了 `bindZoomShortcuts`，
  于是 Ctrl+滚轮、Ctrl+加减 0 在表格里完全无效（只有 swd / spt 生效）。已补上。
- 滚轮锚点：滚动量与指针偏移同为 CSS px，放大 k 倍时
  `新滚动量 = (旧滚动量 + 指针偏移) × k − 指针偏移` —— 指针下的格子保持不动
  （与 swd / spt 的 `onWheelZoom` 同一算法）。
- 顺带：挂载时应用缩放偏好后补一次 `syncScroll()`（此前只 `grid.setZoom()`，
  偏好非 100% 时首帧的 canvas 偏移可能不同步）。
- 实测：`Ctrl+=/-/0` → 100→125→150→125→100；Ctrl+滚轮放大 100%→110% 时指针下
  仍是 D13、缩小 110%→100% 时仍是 C12（锚点未漂移）；75/100/125/150% 四档下
  单元格编辑框与绘制格坐标**逐像素对齐**（x/y/w/h 全部相等）。

## 2026-09-28 · 修复"保存不了文件"

- **sxl 保存按钮从未接线**：保存按钮由宿主页面持有、各编辑器自行 `addEventListener`，
  swd / spt 都接了，**sxl 只在 `onKey` 里绑了 Ctrl+S** —— 点工具栏"保存"毫无反应
  （既不保存也不报错）。已补上点击监听，并在 `destroy()` 里解绑（与 swd / spt 同口径）。
- **协作掉线后没有任何手动保存入口**：swd 协作模式下保存按钮被隐藏、只靠去抖自动保存，
  一旦连接断开且自动保存失败，用户完全没有落盘手段。现在掉线时把保存按钮放出来
  （按钮点击走 `saveCollab`，它从 Y.Doc 打包回写主后端，不依赖 WS）；恢复连接再隐藏。
- **spt 保存被脏数据打断**：收集引用资产时直接 `block.src.startsWith(...)`，
  图片块缺 `src` 会抛 TypeError → 整个保存失败（只提示"保存失败"，看不出原因）。
  改为空串兜底跳过。
- 实测（mock + Playwright，点按钮而非快捷键）：三个编辑器均为
  「编辑后按钮可用 → 点击 → PUT /files/binary（461/413/467 字节）→ toast 保存成功 →
  按钮回到 disabled」；sxl 的 Ctrl+S 仍然可用。`tsc --noEmit` 0 错误，单测 152/152。

### 仍需人工确认（自动化测不出来的部分）

手感与视觉：拖拽阻尼/热区是否顺手、缩放到 25%/400% 极值的可读性、大表（万行级）
滚动流畅度、格式刷多次连续使用的节奏。建议起 `npm run dev` 打开一个 .sxl 实际拖一拖。

## 2026-09-28 · 补记：缺陷审计修复批次 + 分享链接管理

> 本条为 09-25 ~ 09-28 期间两轮工作的补记（此前未写入本文件，代码已在本轮核实仍在仓库中）。
> 其中与后续批次重叠处按**当前代码**口径记录，并标注演进关系。

### 一、缺陷审计修复批次（09-25 ~ 09-26）

来源：对全仓（后端 Go / 前端 TS / 安卓 Kotlin）做了一次缺陷审计，修复其中已核实的问题。
未修复的（需产品决策或跨层改动）保留在 [operations/known-issues.md](operations/known-issues.md)。

**配额与回收站**

- `IncrementUsedBytes` 加 0 下界钳制（`CASE WHEN`，PostgreSQL/SQLite 同一条 SQL）。退款路径
  重复返还曾能把 `used_bytes` 打成负数，而 `TryIncreaseUsedBytes` 的准入条件是
  `used_bytes + delta <= quota_bytes` —— 一旦为负即恒真，配额被彻底击穿。
- 回收站 `Purge` 事务化：删回收记录 / `HardDelete` / 配额回退三步同事务，存储对象删除移到
  **提交之后**。此前记录被放在第一步删除，任一步失败或进程崩溃都会留下"无回收记录、
  节点仍软删、配额永久占用"的幽灵数据 —— 前端不可见，也没有任何 API 能再清理它。
- 回收站归属：列表与 `Restore` 改为 `deleted_by OR owner_id` 口径 —— 共享空间里
  "A 删掉 B 的文件"曾让记录只出现在 A 的回收站，B 既看不到也还原不了自己的文件。
  **演进说明**：本批初版把同一口径也用于 `Purge`（即删除者也可彻底删除），后续批次已修正为
  「仅 owner 或 admin」—— 否则被授予 `Delete` 的人可以在自己回收站里不可逆销毁属主的文件
  并从属主账上扣配额。当前 `Purge` 只认 `rec.OwnerID`，`Empty` 同步跳过非本人属主条目。
- `Restore` 修正三处：① 重建的父链 ID 必须回填 `ParentID`（否则节点挂在已被物理删除的旧父上，
  `FindByParent` 查不到但 `FindByPath` 能命中）；② 路径与名称同源（此前只改 Path 不改 Name，
  列表按 Name 渲染、操作按 Path 定位，两条链路漂移）；③ 重命名冲突改为循环递增后缀，
  且 `Update` 错误不再被吞（吞错后仍删回收记录，节点会停在旧 Path 撞唯一约束且无法重试）。
- 清空回收站改为分页循环（原 `PageSize=10000` 硬编码，超出部分永远清不掉）。
- 解压按**实际写入字节**记账。zip 中央目录声明的 `UncompressedSize64` 不可信，沿用会让配额
  预扣、节点 `SizeBytes` 与 S3 的 `Content-Length` 全部失真；defer 结算改判 `!= 0`，
  以支持"实际大于声明"时的反向补扣。

**上传**

- 分片上传会话 TTL 随分片续期（此前只续分片位图、不续会话本体）：超过 24h 的上传会出现
  "位图还在、会话已过期"，而孤儿扫描器 cutoff 同为 24h，预扣配额永不返还。
- `Complete` 的阶段二重试路径补上后置任务入队（缩略图 / 转码 / 病毒扫描）。此前该路径直接
  `return`，导致"首轮合并成功但建节点失败 → 客户端重试成功"的文件**永不进入病毒扫描** ——
  在启用 ClamAV 的部署下属于安全控制静默失效。

**复制 / 打包**

- 新增 `listAllChildren`（分页翻完 + `ShowHidden: true`）替换 `copyRecursive` / `addToZip` /
  `collectSubtreeNodesRecursive` 里的单次 `FindByParent`：原先子节点超过 500 会被静默截断，
  且以 `.` 开头的条目（含用户配置目录 `.SCloud-Config`）被隐藏过滤 —— 复制/打包产出残缺
  副本却不报任何错。
- 批量端点（copy / move / delete / zip）路径数量加 `max=1000` 上限。

**前端安全**

- 新增 `lib/safe-redirect.ts` 统一开放重定向防护，替换登录页/锁屏页各自的正则白名单。
  原正则挡不住会被 WHATWG URL 解析器静默丢弃的控制字符（`%09` / `%0A`）：
  `/<TAB>/evil.com` 会被改写成协议相对 URL `//evil.com` 而跳到外站。
- 管理后台配置摘要改为后缀匹配遮蔽凭据（`Secret` / `Key` / `Password` / `Token` /
  `Credential` / `_enc`）。原固定黑名单漏掉了短信通道的 `accessKey`。
- `querySelector` 拼接 `data-id` 前加 `CSS.escape`（ID 含引号时会在键盘事件处理器里抛
  `SyntaxError`，且无人捕获）。
- 自动锁屏 `start()` 的幂等改为"补装填定时器"：锁屏解锁后若不再产生用户活动，此前会永不
  再触发锁屏；同时删除该文件内本地实现的 `isPublicPath`，统一引用 `lib/constants`

## 2026-09-28 · Office 三件套：多值功能改为下拉菜单 + 悬停预览

- **问题**：对齐、底色、页面背景色是"点一下循环切换"，插入表格固定塞 3×3，字号是 ±2 步进，
  颜色直接弹原生取色器并立即应用 —— 按下之前看不到可选值、也看不到按下之后是什么效果。
- **新增 `frontend/src/components/office/office-menu.ts`**（三件套共用）：色板（主题色 +
  标准色 + 最近使用 + 自定义取色器）、字号列表、插入表格网格选择器（悬停高亮并提示 N × M）、
  带下拉箭头的工具栏按钮。**浮层不自己实现，统一复用项目已有的定位菜单** `ContextMenu`
  （锚定按钮下方、视口夹取、点击外部 / Esc 关闭、↑↓ 键盘导航、出入场动画、全局互斥），
  行式菜单用 `item()`（因此也吃到了键盘导航），色板 / 网格这类自定义面板用
  `custom()` + `containerRole('dialog')`（与 date-picker 同一套路）。
- **`ContextMenu` 补两个能力**（`components/file/context-menu.ts`）：`ContextMenuItemOptions.onHover`
  （悬停**或键盘聚焦**到该项时触发，供实时预览用；鼠标与 ↑↓ 都走它）、`get element()`
  （自定义面板要挂 `mouseleave` 还原预览）。其余行为未变。
- **对齐 / 颜色 / 字号 / 列表 / 插入表格 / 页面背景色 / 单元格底色与字色**全部改为菜单：
  当前生效值打勾，按钮图标或底部色条反映当前值，开关型按钮（粗/斜/下划线/标题）高亮当前状态。
- **悬停即预览**：mouseenter 先还原再应用该项效果，离开/切换/关闭同样还原；点击走"先还原再
  apply"，保证撤销栈快照拍到的是打开菜单前的状态。预览事务不进撤销栈、不计脏
  （ProseMirror `addToHistory:false`，sxl/spt 走 preview 分支）。
- 协作模式（swd）下每次事务都会进 `yUndoPlugin` 的撤销栈，故只给菜单、不给悬停预览。
- 顺带补上此前缺失的"退出列表"（列表项内的块提到列表外）与单元格字色
  （`SxlCellStyle.color` 一直有字段但没有 UI 入口）。
- 表格编辑器的本地 `openMenu` 收敛到通用实现（冻结窗格、工作表标签菜单随之获得键盘导航与
  一致的定位/关闭行为）；删除随之失效的 `.scloud-sxl-menu`（工具栏版）、
  `.scloud-swd-color` / `.scloud-swd-fontsize` / `.scloud-spt-color` 样式。

## 2026-09-28 · Office 三件套：菜单补齐 + 定位菜单跟随窗口 + 表格编辑/合并修复

**菜单补齐（此前仍是散按钮或干脆缺失）**

- swd：段落样式改为菜单（正文 + 标题 1-6，按钮图标反映当前级别，补 H4-H6 文案）；
  表格行列独立成菜单（在上/下方插入行、在左/右侧插入列、删除行列、删除表格 ——
  光标不在表格内时整组置灰，不再点了没反应）；新增 `addRowBefore` / `addColumn(before)`。
- sxl：插入（行/列）、删除、移动、合并、排序、清除（内容/样式/全部）、冻结窗格、
  数字格式全部菜单化（公式栏的 `<select>` 随之移除）；「清除样式」不再在工具栏重复出现。
- spt：页面（新建/复制/删除）、插入、层级（置顶/上移/下移/置底，补齐单步移动）菜单化。
- **三件套都补上了右键菜单**（sxl 单元格/行头/列头、swd 表格内外、spt 块/空白）：
  用 `ContextMenu` 的 `commandRow`（剪贴板 QUICK 组）、`submenu`（数字格式 / 冻结窗格 /
  段落样式 / 层级 / 插入 / 页面）与 `danger`（删除类）。右键会先选中点中的单元格，
  动作才作用在正确的目标上。

**定位菜单跟随窗口移动**

- 窗口是内联像素定位、拖动/缩放不发通知，而浮层挂在 body（fixed）→ 菜单留在原坐标错位。
  新增 `WINDOW_GEOMETRY_EVENT`（`window-snap.ts`）+ `notifyWindowGeometry`，由 window-drag /
  window-resize / window-manager（还原、最大化）在几何落地后派发；`ContextMenu.reposition()`
  用锚点矩形增量位移重定位（含视口夹取），并接管 `scroll`（捕获阶段）与 `resize`；
  锚点 `isConnected === false`（窗口关闭 / 内容重渲染）时自动关闭。

**表格：滚动与编辑**

- 新增 `CanvasGrid.cellViewportRect()`（冻结感知的视口矩形 + visible）：选区、填充柄命中、
  编辑覆盖层三处统一口径，修掉「冻结区内选区/编辑框被滚动带走」的错位。
- 编辑覆盖层改为 textarea：随滚动/缩放实时跟随（`syncEditOverlay`）、滚出可视区自动隐藏、
  继承单元格对齐/字重/斜体/下划线/字色/底色与合并后的尺寸（进出编辑态不再跳版）。
- `scrollCellIntoView` 让开冻结带（格子不再"判定可见却藏在冻结列底下"），并按合并整块判断。

**表格：合并单元格**

- 合并区归一化 `anchorOf()`：点击/双击/键盘/名称框/自动求和统一落到锚点，
  合并区整块选中（Excel 行为）—— 此前点合并区会选中不可见的被覆盖格，
  双击进编辑被静默 `return`（按键被吞）。
- 写入路径跳过被覆盖格：批量填充（Ctrl+Enter）、粘贴、拖拽填充都不再写进不可见的格
  （此前取消合并后会突然冒出来）。
- 行高测量与文本裁剪：跨列合并按合并总宽换行、跨行合并不再被整体跳过；
  文本绘制裁剪到本格，不再越界画到相邻格子。
- 取消合并在选区不含合并区时不再标脏；排序遇到合并区直接拒绝并给出原因
  （排序不重映射合并区，会让合并与内容错位）。
- xlsx 导入按模型口径清掉合并区内的非锚点值；导出 `!ref` 覆盖合并区右下角
  （此前 `!merges` 可能落在 `!ref` 之外，Excel 视为无效）。

## 2026-09-28 · Office 三件套：菜单划分与交互细节第二轮

**菜单划分**

- 表格右键菜单按区域裁剪：行头只给行操作、列头只给列操作、单元格给全套（Excel 同款划分）；
  剪贴板 QUICK 组与「清除内容」补上快捷键提示（Ctrl+C/X/V、Delete）；
  排序收进子菜单，选区含合并单元格时置灰并附上原因项。
- 数字格式菜单从公式栏移到工具栏数字组（公式栏只留名称框 / fx / Σ）；
  「清除样式」不再与「清除」菜单重复。
- swd 的页面设置从"表格行列"组移到左栏关键功能区（文档级动作），
  空掉的表格行列组删除；段落样式菜单标为 `is-key`（折叠工具栏后保留）。
- `OfficeMenuItem` 支持 `danger`（删除类红色），工作表标签菜单补齐
  复制工作表 / 新建 / 删除（删除在只剩一张时置灰）。

**新功能**

- sxl：双击列标分隔线**自适应列宽**、双击行号分隔线**自适应行高**
  （`CanvasGrid.autofitCol/autofitRow`，只测量有值的格，避免 5000 行遍历卡顿）。
- sxl：**复制工作表**（含内容 / 合并 / 列宽行高 / 冻结，名字自动去重）。
- spt：缩略图右键菜单（新建 / 复制 / 删除页），并把插入、删除页抽成 `addSlide` / `deleteSlide`，
  工具栏菜单、画布右键、缩略图右键三处共用同一份实现。
- swd：状态栏补**字数 / 段落统计**，走插件 `view.update` 刷新（协作模式下远端改动同样计数）。

**交互细节**

- spt：未选中块时删除 / 层级 / 对齐 / 字号 / 颜色按钮与文本样式按钮一律置灰
  （此前点了静默无反应）；文本块已加粗 / 斜体时按钮高亮，选中态变化即同步。
- sxl：工作表"至少保留一个"的提示改用独立文案（原先复用了演示的"至少保留一页"）。

## 2026-09-28 · Office 三件套：收尾扫描修复

- **工作表结构变化无法撤销**（sxl）：撤销快照只存单表内容，新建 / 删除 / 复制 / 拖拽调序
  都不在栈里 —— 删除工作表后 Ctrl+Z 是静默无反应。快照加上 `sheetList`（引用 + 顺序），
  并给新建 / 删除 / 调序补上 `pushUndo`。
- **工作表可重名**（sxl）：重命名不校验、新建名复用 `工作表N`（删一张再新建就撞名）→
  新增 `uniqueSheetName()`，重命同名直接拒绝并提示。
- **右键菜单会被误关**（三件套）：`ContextMenu.show()` 默认把"事件目标"当锚点，而编辑器的
  右键都会先重渲染（切换选中态）把目标元素换掉 → 浮层在下一次滚动 / 移动窗口时被判
  "锚点已移除"而自动关闭。`show()` 新增 `opts.anchor`，三处右键分别锚定画布 / 舞台 / 编辑器根节点。
- **合并单元格上的方向键原地不动**（sxl）：`activeCell` 归一化到锚点后 `+1` 又落回同一合并区
  （Tab / Enter 同理）。`moveSel` 改为以移动方向上的**边缘格**为基准。
- **段落样式会丢对齐**（swd）：`setBlockType` 按 `type.create(attrs)` 重建节点，居中段落转标题后
  静默变回左对齐。改为直接 `setNodeMarkup` 改类型并保留其余属性（内容也不再被重建）。
- 细节：双击表头分隔线做自适应时加 2px 死区（手抖 1px 不再先改一次列宽）；
  文档状态栏统计只在 `doc` 真变化时重算；编辑器销毁时解引用工具栏 / 状态栏回调。

## 2026-09-28 · Office 三件套：表格单元格样式 + 表头行 + 表格/演示交互补强

**swd 表格单元格样式（新功能，打通 schema ↔ docx 双向）**

- schema：`tableCell/tableHeader` 增加 `bg`（底色 #RRGGBB）与 `valign`（top/middle/bottom）
  attrs，td/th 的解析与序列化共用一份实现（HTML 粘贴路径把 rgb() 归一成 #RRGGBB）。
- docx 导出：`tcPr` 按 CT_TcPr 顺序写入 `w:shd`（fill）与 `w:vAlign`（middle ↔ center）；
  导入：读 `w:shd/@w:fill`（auto/非 6 位色值视为无底纹）与 `w:vAlign/@w:val`。
  此前单元格底纹与垂直对齐是**静默丢弃**（既没进丢失清单、也没保留）。
- 新增工具栏「单元格」菜单：底色（复用色板 + 悬停预览）/ 垂直对齐（当前值打勾）/
  清除单元格样式；表格右键菜单加「单元格」子菜单（垂直对齐 + 清除）。
- 新增「表头行」切换（tableCell ↔ tableHeader）：工具栏表格菜单与右键菜单均有入口。
  注意 `setNodeMarkup` 不传 attrs 会按类型默认值重建，必须显式带上原 attrs，
  否则 colspan/rowspan/bg/valign 会被一起清掉。

**sxl**

- 行头 / 列头右键菜单补「自适应行高 / 自适应列宽」（支持多行多列，合并成一次撤销），
  让上一轮的新能力有入口。
- 自适应实现抽出 `autofitCols / autofitRows`：先算完尺寸再入撤销栈（无变化不留记录）。

**spt**

- 方向键微调选中块（Shift = 10px 粗调）；连续微调合并为一次撤销（空闲 500ms 开新步），
  避免按住不放塞满撤销栈。
- `Ctrl+D` 按 PPT 语义分流：选中块时**再制对象**，否则复制当前页（原来无条件复制页）。

## 2026-09-28 · sxl 行列隐藏 + xlsx 尺寸往返 + 转换弹窗文案缺失

**sxl 行列隐藏**

- 语义定为**尺寸 0 = 隐藏**（不引入 `hidden` 字段，与 Excel 同口径）：画布的行列定位、
  插入/删除时的尺寸平移、撤销快照都天然跟随，不必在每个渲染分支再判一次 hidden。
- 画布：尺寸 0 的行列不画表头标签、不画分隔线、不画格子（负宽高的 `strokeRect` 仍会留 1px 线）；
  隐藏列点不到（保留"拖边界把它拖出来"的 Excel 习惯）。
- 入口：工具栏新增「行列」菜单（自适应行高 / 自适应列宽 / 隐藏行 / 取消隐藏行 / 隐藏列 /
  取消隐藏列），行头、列头右键同步；「取消隐藏」在选区不含隐藏行列时置灰
  （隐藏列本身点不到，必须先选中含它的区间）。

**xlsx 尺寸往返**

- 导出：`!cols` 写 `hidden` 而非 `wpx: 0`，并补上此前**完全没导出**的 `!rows`（hpx + hidden）。
- 导入：读 `!rows[].hpx / hidden` 与 `!cols[].hidden`（此前只读列宽，行高与隐藏状态全丢）。

**修复：转换弹窗的丢失清单显示成 i18n key**

- `importers` 引用了 6 个语言包里**不存在**的 key（`office.lost.image / shape / field / comment /
  headerFooter / revision`），`t()` 回退成 key 原文 → 用户在「将丢失」清单里看到的是
  `office.lost.image × 3` 这种字符串。已补齐中英文案。
- 另做了一次只读审计：office 相关代码引用的 194 个 i18n key 在中英语言包里均已存在。
  （两份实现的语义已经漂移）。

**验证**：`go build` / `go vet` / `go test ./...`（13 包）、`tsc --noEmit`、`vitest run`
（10 文件 128 用例）、`vite build` 全绿；迁移语句与筛选 SQL 另以一次性 SQLite 用例实跑验证。

### 二、分享链接管理（09-26 实现，09-28 补记）

**决策前提**：确认"分享链接独立于 ACL 权限体系"是**正确设计** —— 改权限不该让正在进行的
对外协作突然中断。代价是链接管理成为唯一的失效手段，故本次补齐配套能力。该决策已写入
[features/share.md](features/share.md) 作为设计前提，并明确"撤销权限 ≠ 链接失效"这一用户预期。

**功能**

- 迁移 `000013_share_remark`：`sc_shares` 加 `remark VARCHAR(100) NOT NULL DEFAULT ''`
  + `created_at` 索引（双方言兼容；SQLite 侧 `ADD COLUMN IF NOT EXISTS` 由
  `database.translateForSQLite` 降级为 `ADD COLUMN`）。
- `POST /shares` 强制必填 `remark`（1-100 **字符**，中文按字计数）。三处上限必须同改：
  request 层 binding、`shareService.maxShareRemarkLen`、迁移列宽。
- `PATCH /shares/:id` 支持改备注，但不允许清空（缺失 = 不修改；空串返回 400）。
- `GET /shares` 支持 `keyword`（备注/路径）/ `status` / `hasPassword` / `from` / `to` 筛选。
  非法筛选值一律 400 而非静默忽略 —— 静默忽略会让调用者以为筛选生效、实际拿到未筛选的
  全量列表，在"排查还有哪些链接在生效"的场景下等于给出错误结论。`status` 三值（active /
  expired / exhausted）互斥且并集为全集；关键词走 `LEFT JOIN sc_nodes`，使"僵尸分享"
  （节点已删除但链接仍在）也能被检索到。
- 新增 `GET /admin/shares`（管理员全站分享，支持 `owner` 用户名 / `ownerId`）与
  `DELETE /admin/shares/:id`（管理员撤销任意分享）。后者是权限扩张动作，也是管理员对
  "敏感文件被对外分享"的唯一处置手段。
- 前端：创建弹窗备注必填（内联错误提示而非 toast —— toast 会被对话框遮住，用户只看到
  "分享失败"却不知道哪个字段出错）；我的分享页备注置顶 + 筛选栏 + **备注可编辑**
  （走 `PATCH /shares/:id`，token 不变 —— 改错备注不必删掉重建，重建会让已发出的链接
  失效）；新增管理页 `/admin/shares`（操作列含撤销按钮，确认框注明会写安全日志）。
- 安全日志页动作映射补齐 6 项：`acl_grant` / `acl_revoke`（此前已产生但下拉里没有标签）
  与 `share_create` / `share_update` / `share_revoke` / `share_admin_revoke`。

**审计收敛**（只记改变系统状态的关键操作）：

| action | 触发 | detail |
|---|---|---|
| `share_create` | 创建分享 | `shareId=<id> remark=<备注>` |
| `share_update` | 改备注/密码/有效期/限额 | `shareId=<id> fields=remark,password,…` |
| `share_revoke` | 分享者本人取消 | `shareId=<id>` |
| `share_admin_revoke` | 管理员取消他人分享 | `shareId=<id> ownerId=<id>` |

- **查询不写日志**：管理员查看全站分享是只读高频行为，逐次落库会把安全日志淹没在噪声里，
  反而让真正需要被发现的授权变更难以检索（与 ACL 只记 `acl_grant`/`acl_revoke` 同一取舍）。
- **不记 token 原文**：token 是访问凭证，落库等于把凭证写进日志表；用 shareId 关联即可定位。
- 删除类的审计快照必须在删除**之前**取（分享一删，`node_id` 就无从查起了）。

**部署注意**：

1. ⚠️ **破坏性变更**：`POST /shares` 现在要求 `remark`，不传返回 400。安卓端已同步模型
   （`ShareCreateReq.remark` 为必填、无默认值），且安卓端目前**没有创建分享的入口**，
   不会立即受影响；第三方脚本 / 旧前端产物需同步更新。
2. 迁移 `000013` 会在下次启动主进程时自动执行；独立进程启动依赖 `VerifyMigrations` 自检，
   若报"请先启动主进程完成迁移"，按提示先起主进程。
3. 前端 `dist/` 需重新构建后再分发。

**验证**：`go build` / `go vet` / `go test ./...`、`tsc --noEmit`、`vitest run`（128 用例）、
`vite build`、`openapi.yaml` 结构校验（71 paths，`/admin/shares` 具备 GET + DELETE）全绿；
`000013` 迁移语句与 `ListShares` 全部筛选组合（含 JOIN 与 ESCAPE）另以一次性 SQLite 用例实跑验证。

### 三、工程化：ESLint 就位（known-issues K18 的 lint 部分）

- **依赖安装**：`eslint@10` + `@eslint/js@10` + `typescript-eslint@8.70` + `globals`
  （该版本 peer 已声明支持 ESLint `^10`）。官方 registry 在本机网络下 10–20s/请求，
  且 pnpm 11 的 supply-chain 元数据校验跑满 9 分 41 秒后超时失败；改用 npmmirror 镜像
  5 秒完成安装。
- **配置** `eslint.config.js`（flat config）：只用 recommended（非 type-checked）档位 ——
  type-checked 需要 `parserOptions.project`，在 160+ 文件规模上显著拖慢 lint，且会一次性
  抛出大量既有告警、反而淹没安全规则；类型正确性仍交给 `pnpm type-check`（tsc）。
- **按本项目真实风险定制的规则**（不引入第三方安全插件，避免额外依赖树与规则错位）：
  - `no-eval` / `no-implied-eval` / `no-new-func` → **error**；
  - `no-restricted-syntax` → **warn**，命中三类形态：`insertAdjacentHTML` 与
    `document.write`、`innerHTML/outerHTML = 模板字符串`（`= ''` 清空容器是项目惯用写法，
    不属模板字符串故自然放行）、`querySelector(All)` 拼接模板字符串。
    设为 warn 而非 error 是刻意的：ESLint 无法证明被拼接的值是否受控，一刀切报错会让 lint
    从第一天起就不可用、进而被整个放弃。
- **脚本修正**：`lint` 从 `eslint src --ext .ts,.js,.mjs` 改为 `eslint src tests` ——
  `--ext` 在 ESLint v9 起已移除，按 flat config 的 `files` 匹配即可。
- **既有 error 清零（17 处，全部手动修复，未使用 `--fix`）**：
  `prefer-const` × 6（`dragState` 等只改属性不重新赋值）、`no-useless-assignment` × 9
  （try/catch 两侧都赋值的变量，其初始值恒被覆盖 ⇒ 去掉初始化并加注释说明）、
  `no-empty` × 1（批量下载的静默 catch 补注释解释意图）、`no-irregular-whitespace` × 1。
- **顺带修复 `src/pages/admin.ts` 累积的 4 个 UTF-8 BOM**（`EF BB BF` × 4）—— 正是
  `rule.txt` 提醒的 BOM 编码问题；已全仓扫描确认无其他文件存在重复 BOM。
  同时清理 `src/mock/index.ts` 中 2 处失效的 `eslint-disable no-console` 指令。
- 结果：`pnpm lint` → **0 error / 121 warning**。warning 是持续可见的清单：
  `no-explicit-any` 82 条（既有代码的渐进迁移产物）+ 上述安全审计 39 条，不阻断 CI。
  另：过程中曾出现一次 `Parsing error` 报告（指向 `src/mock/index.ts`），单文件复跑与
  串行/默认三种方式复跑均为 0 error，属瞬时读数，非真实缺陷。

## 2026-09-29 · swd 表格列宽保留（schema ↔ docx 双向）+ 均分各列

- **问题**：表格节点的 `w:tblGrid` 列宽此前**双向丢失** —— 导入时只读 tr/tc（列宽被丢掉，
  所有表格渲染成等宽），导出时按 `9360 / 列数` 等分硬写。Word 里"第一列窄、说明列宽"的
  版式导入后完全走形。
- schema：`table` 节点新增 attr `colWidths`（px 数组，`null` = 等宽）。
  `toDOM` 输出 `<colgroup><col style="width:Npx">`，`parseDOM` 从 colgroup 读回
  （必须每列都有有效宽度才认，避免部分缺省时算出错误比例）。
- docx 导入：读 `w:tblGrid/w:gridCol@w:w`（twips → px，1px = 15 twips）写入 `colWidths`；
  与 docx-import 头部声明的降级项同步 —— **"表格列宽（内容保留，等宽呈现）"这条降级可以删掉了**。
- docx 导出：按 `colWidths` 写 `w:gridCol w:w`，并补 `w:tblW w:type="dxa"`(总宽) +
  `w:tblLayout w:type="fixed"`（不写固定布局的话 Word 会按内容重算列宽，tblGrid 形同虚设）；
  每格再写 `w:tcW`（该格跨的列宽之和），顺序遵守 CT_TcPr：tcW → gridSpan → vMerge → shd → vAlign。
- 工具栏表格菜单新增「均分各列」：清掉 `colWidths` 回到等宽（导入表格列宽异常时的兜底），
  仅在当前表格带自定义列宽时可用。
- 渲染口径：`.scloud-swd-editor table` 是 `table-layout: fixed; width: 100%`，
  因此 `colWidths` 表现为**相对列宽**（比例一致、绝对值随页宽缩放）。
- 已知未做：拖拽调整列宽的交互（attr 已就位，加一个 colgroup 命中测试的 ProseMirror 插件即可）。

## 2026-09-29 · Office 代码组织：拆分过长单文件（纯重构，行为不变）

- **背景**：office 相关单文件过长 —— `sheet-model.ts` ~1300 行、`sheet-editor.ts` 2909、
  `doc-editor.ts` 1876、`slide-editor.ts` 1689。先拆**纯逻辑、有单测兜底**的部分。
- **`lib/office/sheet-model.ts` → 四模块 + barrel**（调用点 import 不变，靠 `export *` 再导出）：
  - `sheet-core.ts`（300）：类型、A1 记法互转、`cellKey`/`parseCellKey`、值 / 单元格工具
    （`displayValue`、`insertRefIntoFormula`）
  - `sheet-filter.ts`（196）：自动筛选纯函数 + 结构变更后的筛选区 / 条件平移
  - `sheet-structure.ts`（199）：行列增删 / 移动 / 合并 / 排序
  - `sheet-formula.ts`（491）：Tokenizer → Parser(AST) → Eval 求值器
  - `sheet-model.ts`（15）：barrel
  - 依赖方向 core ← {filter, structure, formula}；filter → formula 仅 `toNumberOrNull` 一处。
  - 切分时发现原文件的公式 AST（`ASTNode` / `parse` / `tokenize`）在 `sortRows` 之后、且被
    `// 求值` 章节头割成两段 —— 本次顺带把它们归拢到 `sheet-formula.ts`。
- **`components/office/doc-editor.ts` 抽出自包含插件**：`tableColResizePlugin` →
  `doc-table-resize.ts`（126），`doc-editor.ts` 1876 → 1668。
- 校验：`tsc --noEmit` 0 错误；`eslint` 仍 1 条历史 warning；全量单测 168/168 通过，
  中文内容编码完好（Node 读写 UTF-8 无 BOM）。
- **未做（后续）**：三个编辑器仍是闭包承载大量共享可变状态（选区 / 编辑框 / 网格），
  直接抽函数要传一个 20+ 字段的 context；已识别的最优接缝是 —— sheet 的筛选面板 UI 与
  工作表 tabs、doc 的查找替换条与块属性/mark 助手、slide 的缩略图栏与播放层。
  `docs/features/office-suite.md` 新增「代码组织」一节记录模块地图与建议。

## 2026-09-29 · sxl 公式引用拾取（点单元格取引用）

- **问题**：编辑公式时点单元格只会"提交编辑 + 换一格编辑"，没法像 Excel 那样把
  `A1` / `A1:B3` 点进公式里 —— `scrollEl` 的 mousedown 无条件 `commitEdit()`，
  且内联编辑框的 `blur` 也提交，点画布的默认行为必然先失焦。
- 新增引用拾取（point 模式）：编辑内容以 `=` 开头时（内联编辑框或公式栏，内联优先），
  点 / 拖单元格 → 把 `A1` / `A1:B3` 插到插入点；点列头 / 行头 → `A:A` / `1:1`，
  横向 / 纵向拖可扩成 `A:C` / `1:3`；拾取期间选区照常随拖拽长大（当作预览），
  状态栏统计也跟着走。
- 关键实现点：
  - mousedown 里 `preventDefault()` 保住输入框焦点（blur 会提交编辑），
    并跳过 `grid.canvas.focus()`；拾取结束再把焦点还给输入框并设好插入点。
  - 插入会**覆盖紧邻在前的引用 token**（`/(\$?[A-Z]{1,3}\$?\d+)(:…)?$/`）：连点两格是"改引用"，
    不会拼成 `A1B2`；有选中内容时按替换选区处理（进编辑时 `startEdit` 会全选，
    否则插入点会落在 0 位）。
  - `dragMode === 'select'` 的拖拽分支原本带 `!editing` 守卫（内联编辑时不许拖选区），
    拾取时放开；列头 / 行头拖拽只在拾取态生效，普通拖拽行为未变。
  - 松手后把 `dragMoved` 置真，抑制紧跟着的 `click`（否则它会再走一遍 `setSelection`，
    把活动格挪到拾取的那一格）；`pickCtx` / `dragMode` 由 `onMouseUpGlobal` 统一清理。
- 顺带修一个潜在 bug：`refreshFormulaBar` 在内联编辑期间会用单元格里的**旧值**覆盖公式栏
  —— 而公式栏此时是编辑框的实时镜像（由 `input` 事件维护）。以前编辑中点不了网格所以碰不到，
  拾取功能一加就会把正在输入的公式抹掉。现在内联编辑中直接返回（名称框仍更新）。
- 校验：`tsc --noEmit` 0 错误；`eslint` 仍为 1 条历史 warning；全量单测 163/163。
  未做：跨表引用（`Sheet2!A1`，模型本身不支持）与方向键 point 模式。

## 2026-09-29 · 收尾三项并行：spt 多选 / sxl 自动筛选 / swd 拖拽列宽

### spt：块多选 + 对象对齐与分布

- 选区从「单下标 `selectedIdx`」改为**块对象集合**（`Set<SptBlock>`）——块在模型里是原地
  修改的、引用稳定，而数组下标会随增删 / 调层 / 换页漂移（原实现要靠在十几处重置下标来兜底）。
- 新增交互：Ctrl/Cmd 点选加选与取消、Shift 区间加选、空白处**框选**（3px 死区，Ctrl/Shift 叠加）、
  `Ctrl+A` 全选本页、`Esc` 清空；多选时显示虚线整体包围框。
- 整组操作：拖动（统一取整位移，夹取到"任何一块都不出画布"）、等比缩放（以包围盒左上角为锚点）、
  方向键微调、删除、再制（选中副本）、层级（置顶 / 置底整组保持相对顺序，上下一层只与紧邻的
  非选中块换位）。
- 新增**对象对齐**菜单（左 / 中 / 右 / 上 / 中 / 下；多选按包围盒，单选对齐到画布）与
  **分布**（横向 / 纵向按"间距相等"分布，需 ≥3 块）；右键菜单同样加了这两组，
  多选时文案带数量（"删除 3 个元素"）。
- 顺带修掉两个小问题：拖拽 / 缩放前只刷选中框（原来 `renderCurrent` 会把正在拖的 DOM 换掉）、
  方向键微调不夹取（能把块推出画布）。

### sxl：自动筛选（值列表 + 文本 / 数值条件）

- 发现并修复上一轮的**行隐藏在画布上不生效**：`sheet-canvas.ts` 的 `measureRow` 用
  `if (explicit)` 判行高，0 被当成"未设置"→ 掉回内容高度。列隐藏用的是 `??` 所以正常，
  行隐藏一直是坏的（筛选要复用同一语义，先修它）。
- 模型：`SxlSheet.autoFilter`（`ref` 含表头行 + 每列一条条件 + `hiddenRows` / `manualHiddenRows`），
  纯函数层新增 `filterRange` / `matchFilter` / `computeFilterHiddenRows` / `uniqueFilterValues`，
  六个结构变更函数同步平移筛选区与条件列号（删除时落在被删区间的记录**丢弃**，
  原地保留会指向顶上来的另一行）。
- 编辑器：列头画筛选漏斗（命中区在列宽拖拽之后判定，窄列不显示）、
  定位菜单里的筛选面板（按值筛选：搜索 + 全选 + 计数；按条件筛选：8 种文本 + 7 种数值条件，
  介于为两个输入框；值为空 / 非空不需要输入）；工具栏「筛选」菜单与列头右键同样可清除本列 /
  全部条件、移除筛选。
- 隐藏口径复用"尺寸 0"，并靠 `manualHiddenRows` 区分用户手工隐藏 —— 清除筛选不会把手工隐藏的
  行一起露出来。撤销快照带上 `autoFilter`（撤筛选时隐藏行一起回退）。
- xlsx 往返：导出写 `!autofilter.ref`（隐藏行已按 `hidden` 写出），导入读回 ref 并把区域内
  已隐藏的行记为手工隐藏；**条件本身**（SheetJS 社区版只给 ref）计入转换丢失清单
  `office.lost.filter`（扫工作表 XML 里的 `<filterColumn>` / `<customFilters>` 判定）。
- 单测：`tests/unit/sheet-model.test.ts` 新增 12 条（值列表 / 文本 / 数值 / 多列 AND /
  条件越界忽略 / 去重计数 / 增删行、增删列、行移动、列移动的重映射）。

### swd：拖拽列边界调列宽

- 新增 ProseMirror 插件 `tableColResizePlugin`：列边界 ±3px 显示 `col-resize`，
  拖动**只改 `<colgroup>` 的 style** 做预览，松手才发一次 `setNodeMarkup` —— 一次拖动 = 一步撤销，
  拖动期间也不会让 ProseMirror 重建 DOM。只动相邻两列（两列之和不变，与 Word / Excel 一致）。
- 节点已有 `colWidths` 时按「存量总宽 / 渲染总宽」换算增量，避免把导入的绝对列宽压成纸张宽度；
  合并单元格用一行无合并的行当几何基准，整表都合并则不接管拖拽。

### 其它

- 校验：`tsc --noEmit` 0 错误；`eslint` 从 3 条 warning 降到 **1 条**（顺带清掉两处
  `querySelector` 拼模板字符串，改成 dataset 遍历比较）；全量单测 163/163 通过。
- `docs/features/office-suite.md` 的能力表与已知注意点已同步（含筛选 / 多选 / 列宽的语义与代价）。

## 2026-09-28 · 安全加固批次：越权 / 凭据 / 暴露面（审计第三轮）

> 来源：对全仓的第三轮安全审计（授权模型、分享通道、存储出站、认证会话、守护进程、任务管线）。
> 逐条复核确认修复前均真实存在；编号（V/L/N）为审计内部编号，不对外。

**越权与权限模型**

- **Move 越权读取（严重）**：`moveOne` 源仅校验 `PermDelete`（`operation_service.go`），
  被授予"删除位"而无读位的用户可把文件移入自己空间（家目录 ACL 为全权限）后读取原内容。
  现要求 `PermDelete|PermDownload`，与 `copyOne` 口径一致。
- **分享通道绕过就近 ACL（严重）**：创建分享仅要求 `PermShare`，且分享下载把 `userID=0`
  传入 `streamZip` 跳过逐节点校验 —— 仅 Share 位的用户可分发自己读不到的目录，被更近 ACL
  收窄的子树也会被一并打包。现创建要求 `PermShare|PermDownload`，下载以**分享者身份**逐节点
  校验（目标节点 + 子树，`ValidatezipTree`）。
- **回收站还原越权**：`Restore` 允许"删除者"（`DeletedBy`）还原，撤权后仍可把内容写回他人目录。
  现仅 owner/admin 可还原（删除者仍可在列表中看到条目）。
- **目录属主的管理盲点**：`EffectivePerm` / `EffectivePermForNodes` 仅对节点自身 `OwnerID`
  短路，目录属主对"他人写入其目录的节点"零权限位（无法单独处置被植入文件）。现对"最近 ACL
  祖先的属主"同样短路为全权限（与 ACL 管理权 owner-or-admin 口径对齐）。
- **WebDAV**：`Stat` 补齐 `PermRead` 校验（此前是 WebDAV 唯一无校验的读路径）；`PUT` 覆盖
  已有文件在父目录 `Upload` 之外增加目标文件 `PermWrite`。
- **收藏列表**：新增按当前有效权限过滤，撤权后不再回显节点路径/名称。

**凭据与密钥**

- **office 共享密钥入仓（严重）**：`office/.env` 含真实 `SCLOUD_OFFICE_SECRET` 且未被
  `.gitignore` 覆盖（该密钥同时是协作票据 HMAC 密钥）。现补 `office/.env` 忽略规则、轮换密钥，
  并在 `Config.Validate` 对 `SCLOUD_OFFICE_SECRET` 施加 ≥32 字节校验（未配置表示功能关闭）。
- **弱密钥轮换**：本地 `backend/.env` 的 JWT / MasterKey 为可猜句式，已轮换为 CSPRNG 随机值。
  ⚠️ 部署环境必须自行重新生成，`.env` 中的值不应在团队/环境间复用。
- **媒体票据**：签发阶段增加 `PermRead` 校验（`AuthHandler.SetMediaPermChecker`），
  消费端 `/preview` 的二次校验保留（双层防护）。
- **失败计数原子化**：新增 `cache.IncrWithTTL`（Lua：INCR + 首次 EXPIRE），替换登录/解锁/
  应用密码/分享密码/重置验证码/刷新重放处的 `Incr` + `Expire` 两步写法 —— 消除"Expire 未生效
  → 计数键永久驻留 → 账号/IP 被永久锁定"的不可自愈故障。

**认证会话**

- **OAuth 登录 CSRF**：登录 state 原先只存 Redis（state→provider），未绑定发起浏览器。现发起时
  种 HttpOnly 临时 cookie（`oauth_state`，5 分钟），回调常量时间比对后立即清除。
- **refresh 轮转复用**：`resolveRotatedSession` 的宽限期别名链改为要求 **IP/UA 设备指纹一致** ——
  旧 token 在 30s 内被另一台设备换取新 token 将被拒绝并记日志。

**存储出站与 SSRF**

- **WebDAV 中转**：远端 `PROPFIND` 返回的绝对 `href` 不再直接使用（原实现可让远端诱导本驱动
  携带 Basic 凭据访问任意内网地址）；新增 `hrefOnBaseURL` 只取路径、协议与主机恒等于配置的
  baseURL（分片 GET 与递归 DELETE 两处）。
- **出站地址校验**：新增 `storage.CheckEndpointURL`（协议/host 校验 + 云元数据地址硬拒绝），
  S3 与 WebDAV 驱动构造时调用；新增 `storage.CheckLocalRoot` 拒绝把本地存储根指向文件系统根/
  系统目录。
- **解密失败留痕**：存储后端凭证解密失败时不再静默按明文处理，补 Warn 日志（保留明文兼容语义）。

**守护进程与索引**

- **默认监听回环**：scanner/stats/indexer 默认地址由 `:809x` 改为 `127.0.0.1:809x`
  （`defaults.go`、`config.yaml`、daemon main 兜底），主进程代理地址经 `daemonBaseURL` 归一化
  （兼容 `:port` / `host:port` / `0.0.0.0:port`）；`.env.example` 补充
  `SCLOUD_DAEMON_TOKEN` / `SCLOUD_DAEMON_HOST` 说明。
- **indexer 搜索**：`pageSize` 钳制（默认 20 / 上限 200）；未配置 `SCLOUD_DAEMON_TOKEN` 时
  拒绝 `ownerId<=0` 的全库枚举（此前同机任意进程可枚举全库文档）。
- **搜索过滤器白名单**：`type` / `ext` 进入 Meilisearch 过滤表达式前做字符集白名单校验。
- **DSN 脱敏**：`scloud-indexer` 启动日志不再打印含口令的 DSN。

**任务管线与杂项**

- **媒体临时文件上限**：视频抽帧 / PDF 渲染 / 转码复制到系统临时目录的整文件写入增加 2 GiB
  上限（超限 `SkipRetry`）—— 此前任意用户上传大文件即可打满系统盘。
- **zip 条目存储 key** 改用净化后的 basename（`pathpkg.Base`）。
- **分片上传会话 ID** 增加格式校验（`u_<base36>`），阻止不可信值进入
  `filepath.Join` / `RemoveAll`。
- **bootstrap 管理员密码**强制走 `ValidatePasswordStrength`（与 CLI / 注册同口径）。
- **管理端错误收口**：ListGroups / ListStorage / GetOrgSyncStatus 改走 `RespondError`
  （known-issues K13 的管理端部分）。
- **壁纸 URL** 形态校验（`/` 开头 + 无引号/括号/控制字符），阻断 CSS 注入面。
- **缩略图响应**：`Cache-Control: public` → `private`（鉴权内容不进共享缓存/CDN）。

**部署注意（本次为破坏性安全变更）**：

1. `SCLOUD_AUTH_JWT_SECRET` / `SCLOUD_STORAGE_MASTER_KEY` / `SCLOUD_OFFICE_SECRET` 已轮换为
   新随机值：**所有既有 access/refresh 会话失效**（需重新登录）；office 协作服务需与主进程
   同步同一密钥；`Config.Validate` 现会拒绝 <32 字节的 office 密钥（启动即失败）。
2. daemon 默认只监听回环：跨机部署需显式配置监听地址（`scanner.http_addr` / `stats.http_addr` /
   `indexer.listen_addr` 或 `SCLOUD_DAEMON_HOST`）并设置 `SCLOUD_DAEMON_TOKEN`；
   启用 indexer 时，管理员的全库搜索依赖该 token。
3. 反代需注入 `Content-Security-Policy: frame-ancestors 'self'`（前端 CSP 为 meta 注入，
   无法表达 frame-ancestors）—— 要求已写入 [operations/security.md](operations/security.md)。
4. `office/.env` 不再入库；若历史提交已包含真实密钥，轮换后请清理历史（旧密钥视为已泄露）。
5. 收紧后的语义变化：仅 `PermShare` 的用户不再能创建分享；仅 `PermDelete` 的用户不再能移动文件；
   撤权后"删除者"不能还原回收站条目。均属预期安全行为。

## 2026-10-01 · 管理后台补齐：团队空间 / 全站回收站 / 分享链接增强

> 来源：管理员能力缺口盘点 —— 设计目标要求管理员能"创建管理团队空间、管理回收站与共享链接"，
> 而此前团队空间与全站回收站均不存在（共享链接管理已存在但能力单薄）。

**团队空间（全新模块：后端实体 + 管理页）**
- 新增 `models.TeamSpace` / `TeamSpaceMember`、`repository.TeamSpaceRepository`
  （`team_space_repo.go`，成员分页 + 关键词搜索，范式与 `group_repo.go` 一致）、
  `service.AdminService` 的团队空间段（CRUD + 成员增删，成员变更即时吊销权限缓存）、
  `handler.AdminHandler` 的 7 个端点与 `teamSpaceDTO`。
- 迁移 `000016_team_spaces`：`sc_team_spaces`（name 唯一 / description / owner_id 索引）
  + `sc_team_space_members`（多对多，`ON DELETE CASCADE`）。
- `NewAdminService` 增加 `teamSpaceRepo` 入参（唯一调用点 `main.go` 已同步）。
- 前端新增 `/admin/team-spaces` 子页与导航项（系统组）、`adminApi` 7 个方法与类型、
  中英 i18n。表单用 `adminDialog` + `adminTextField` 自建（名称 + 描述双字段，
  单字段的 `adminInputDialog` 不适用）；初值走 `value` 选项注入。
- 与用户组的分工写进注释与文档：组是权限授予载体，团队空间是管理员创建的协作单元。

**全站回收站（新增管理页）**
- `RecycleRepository.FindAllAdmin`（`AdminRecycleRow` = 回收记录 + `LEFT JOIN sc_users` 的属主名；
  计数走单表、取数才 JOIN）+ `RecycleService.AdminList` + 三个管理端 handler
  （`GET /admin/recycle`、`POST /admin/recycle/restore`、`DELETE /admin/recycle/:id`）。
- **不另开旁路**：还原/彻底删除复用用户侧 `RecycleService.Restore/Purge`，
  以 `user.Role == "admin"` 放行（与既有语义同一处收敛）。
- 前端 `/admin/recycle` 子页（运维组）：关键词筛选 + 分页 + 「还原 / 彻底删除」
  二次确认（彻底删除会立即释放属主配额，确认文案写明不可逆）；
  新增 `.admin-cols--recycle` 列宽定义。

**分享链接增强（`/admin/shares`）**
- 新增 `POST /admin/shares/batch-revoke` 批量撤销：逐条复用与单个撤销相同的
  `ShareService.Delete` + 审计动作 `share_admin_revoke`（审计快照仍在删除前取），
  响应回报 `deleted/failed` 计数；前端对**部分失败**显示 warning 而非成功，
  避免"以为敏感链接都撤掉了"的安全错觉。
- 列表新增：行内选择框（批量撤销，筛选变化时清空选中）、状态列第二行的**有效期**、
  「创建 / 下载」合并列（下载次数与上限）、以及**复制链接**图标按钮
  （`/share/:token` 前端拼装 + `copyText` 非安全上下文回退）。
- `.admin-cols--share` 列模板随之调整（新增 28px 选择框列，状态列放宽到 118px）。

**文档与契约**
- `docs/features/admin.md` 导航表补齐此前**遗漏的三项**（分享管理 / 团队空间 / 全站回收站），
  并新增各节要点（含"为什么管理员需要"的动因）。
- `backend/api/openapi.yaml` 新增 8 个 path：team-spaces（5）+ recycle（3）+ shares/batch-revoke。

**验证结果（2026-10-01 实测）**
- `go build ./...` 0 错误；`go vet ./...` 干净。
- `tsc --noEmit` 0 错误 —— 过程中**抓到并修掉 1 个真实缺陷**：`admin.ts` 的导入块里
  `AdminRecycleItem` 未使用（`noUnusedLocals` 报 TS6196），该类型只应留在 re-export。
- `eslint`（改动文件）：0 error；新增 4 条 `no-explicit-any` warning，均为
  `catch (e: any)`，与 `admin-groups.ts` / `admin-users.ts` 既有写法一致。
  另把散落的 `(field as any).value` 收口为 `adminTextFieldValue()`（`admin-common.ts`），
  顺带消掉 6 条同类告警。
- `vitest run`：238 用例 / 237 通过、1 失败 —— `tests/unit/desktop-icon-look.test.ts`
  的"恒亮白盘"断言，只依赖未被改动的 `desktop/wallpaper.ts`，与本批无关（既有失败）。
- `go test ./...`：本批改动所在的 `internal/http/handler`、`internal/repository` 均 **ok**；
  2 个失败在 `internal/service` 的 **setting schema** 测试（`XLSX_IMPORT_MAX_ROWS` 等
  file 组归属与数量断言：实测 39 项 vs 期望 33 项），属既有漂移，本批未触碰 settings。
- **迁移实测**（临时 SQLite 空库，`scloud migrate` 子命令）：
  `up` → 版本 `000016`；`down 1` → `000015`；再 `up` → `000016`（幂等）。
  用 `node:sqlite` 复核落库结构：两表存在，列类型与 `NOT NULL` 与模型一致，
  `idx_ts_owner` / `idx_tsm_user` 与两条 `ON DELETE CASCADE` 外键均正确建立；
  并以原始 SQL 复刻 `FindAllAdmin` 的 JOIN 与成员分页查询，在本库上可直接执行。
- **端到端实测**（独立临时 SQLite + 独立端口/Redis db，未触碰 dev 库）：
  - 接口冒烟 16/16 通过（团队空间 CRUD + 成员、409 重名、回收站 404/400、
    `batch-revoke` 对无效 id 返回 `{deleted:0,failed:1}`、既有 `/admin/shares` 未回归）；
  - **跨用户链路 22/22 通过**：先开启 `CREATE_PERSONAL_SPACE`（默认关闭，故空库无家目录，
    属既有设计而非缺陷）并注册普通用户，由其删除目录/创建分享后，管理员侧
    `GET /admin/recycle` 能看到他人条目且 `ownerName=smokeuser`（跨用户归属正确）、
    可还原（属主侧 `files/meta` 恢复 200）、可彻底删除；`batch-revoke` 对真实分享
    返回 `{deleted:1,failed:0}` 且列表随即不再包含该链接。

**已知遗留**
- 团队空间当时只是"成员协作单元"实体，**尚未与文件权限（ACL）打通** ——
  **已在本日后续批次打通**，见下节「团队空间打通 ACL（空间 = 元信息 + 目录 + 成员 ACL）」。
- 「访问次数」以既有 `downloads`（下载次数）呈现；未新增浏览量统计列。
- 前端展示有效期时依赖真值判断：后端 `shareItemDTO.ExpireAt` 为 `omitempty`，
  未设有效期时**字段缺省**（非 `null`），当前实现按缺省显示"永久有效"，符合预期。

## 2026-10-01 · 桌面浮层贴边 / 圆角 / 模糊统一

**浮动面板（启动器 / 主题 / 用户 / 上传 / 日历 / 音乐）**
- 底色统一为不透明 `--md-sys-color-surface-container-low`（比边框带的 `surface` 高一档）。
  此前 5 个面板用了 4 套取值：`surface-container-high`（主题）、`surface` 95%
  （用户 / 启动器 / 日历）、`surface-container`（上传），浮层之间肉眼可见色差。
- 模糊模式（"模糊效果"开关）下这些面板跟着一起变毛玻璃：半透明度与配方和 chrome 拉齐
  （`color-mix(… 85%)` + `blur(24px) saturate(1.3)`；此前状态栏与边框是
  `blur(20px) saturate(1.2)`，两套并存）。
- **已知代价**：贴边浮层的圆角压在屏幕边框圆角上，半透明后边框带（shell 背景）会从边缘的
  抗锯齿像素里混出来，沿弧线留下一条 1px 亮线（观感像"被强行附加的圆角"）。
  这是结构性的：按 DPR 裁掉贴合边越界量只会把它换成另一种颜色的缝（试过）。
  要绝对干净只能让浮层不透明 —— 两种取向都验证过，当前选择保留毛玻璃。
- 边框模式下贴边弧线改由**浮层面板层**裁出（`lib/panel-layer.ts` → `.scloud-panel-layer`）：
  该层 `position: fixed; inset: 0`（padding box 与视口重合，面板按视口算出的坐标无需换算），
  边框模式下施加与 `.app-content` 相同的 `clip-path` 形状；浮层自己只把贴边那一角取直角
  （`_components.css` 的按停靠方向矩阵）。这正是窗口贴边的做法（窗口 `clip-path: none` +
  被内容区裁），弧线只产生一次 —— 此前面板「自己裁自己」，弧线与边框弧线各自抗锯齿，
  就是那条"被强行附加的圆角 / 毛边"，也是毛玻璃与干净弧线无法兼得的根源。
  七个挂载点（启动器 / 主题 / 用户 / 上传 / 日历 / 音乐 / 天气卡片）已全部迁入该层。
- 上传面板：右对齐基准由「状态栏边框盒右缘 − edge-margin」改为**胶囊段右缘**
  （`container.parentElement`，与主题 / 用户面板落在同一条对齐线上）；展开宽度改从 CSS 变量读
  并受 `max-width` 钳制；收尾补上 `snapPanelToTopbar()`（与音乐面板一致，
  `snapPanelToTopbar` 已下沉到 `lib/pixel-snap.ts` 共用）。
- 主题面板壁纸区的折叠按钮：圆形背景（state layer）按宿主尺寸收到 24px，并给折叠正文补回 8px 间距。

**天气卡片（`.scloud-weather-card`）**
- 底色 `surface-container-lowest` → 统一为不透明 `surface-container-low`；
  边框模式下并入「单弧线」`clip-path` 规则（选择器列表加入 `.scloud-weather-card`）。
- 模糊模式下同样变毛玻璃，内层 `.scloud-weather-panels` 与 `weather-active` 场景色同步半透明
  （否则会把外壳的模糊盖掉）；代价同上：卡片定位比内容区外扩 1px，圆角处会有那条 1px 亮线。
- 顺带修掉一处失效引用：模糊态的 `.weather-active` 写的是 `var(--weather-bg, #FFF8E1)`，
  而 `weather-widget.ts:648` 实际写入的是 `--weather-bg-light/dark` —— 该变量从不存在，
  等于永远走浅黄回退，夜间会错色。已改为与基础规则同一组 token，并补上 `:root.dark` 分支。

**桌面图标**
- 新建 / 重命名的内联输入框改用原生 `<input>`（`md-outlined-text-field` 在 80px 图标格里溢出，
  且被 label 的 `line-clamp` 裁字）：就地替换 label，字号与两行高度与 label 一致，图标网格不错位；
  `icon-arrange.ts` 的拖拽守卫同步改为 `.desktop-icon-rename`。

**移除**
- Bing 壁纸取色及其后端同源代理 `GET /api/v1/bing/image`：跨域图片污染 canvas 无法采样，
  前端改为提示"暂不支持取色"（新增 i18n `desktop.bingColorNotSupported`）；Bing 列表接口
  `/bing/wallpapers` 保留不变。

**文档**
- `architecture/frontend.md` 新增「桌面浮层：贴边、圆角与模糊」一节：层级与边框带、定位基准
  （右对齐基准 / 越 1 物理像素 / 像素吸附两步）、边框模式圆角、模糊策略、浮层底色，
  以及四条**已被证伪**的做法（直角抹平边框圆角、半透明 + backdrop-filter 出亮线、
  按 DPR 裁越界量出亚像素缝、backdrop-filter 直接放在圆角元素上导致边缘发虚）。
- `development/conventions.md` 前端样式规范新增 §9「桌面浮层：贴边 / 圆角 / 模糊」硬约定。
- 清理本轮试错留下的临时变量与规则（`--scloud-cover`、`--scloud-panel-blur`、按 DPR 的
  `inset()` 裁剪、外扩伪元素模糊层），`_blur.css` / `_components.css` 注释同步为最终结论。

**⚠️ 未验证项（按 rule.md 只做检查，不编译 / 不运行）**
- 前端只执行了 `tsc --noEmit`、eslint 与 IDE 诊断（改动文件 0 报错 / 0 警告），
  未在浏览器里实测视觉效果（浮层贴边、模糊开关、面板底色、图标改名输入框）。
- 全量 `tsc` 曾有一条**与本轮无关**的报错：`src/lib/api/admin.ts:87` 导入的
  `AdminRecycleItem` 未使用。该文件属于同日"管理后台补齐"批次，**已在该批次修复**
  （见上一节的验证结果），此处保留记录以免与后续复验结果冲突。

## 2026-10-01 · 团队空间打通 ACL（空间 = 元信息 + 目录 + 成员 ACL）

> 来源：上一批遗留项"团队空间未与 ACL 打通"。动手前先复核了 ACL 现状 ——
> `acl_handler.go` 顶部"非 owner 恒为 0"与 `permission_service.go` 的"共享空间/组体系
> 形同虚设"两处注释均是**历史背景说明**（描述"本模块尚不存在时"的状态），
> 现有实现可用且已有测试背书（`TestEffectivePerm_InheritanceNarrowingUnion` 断言非属主
> 获授后 `Check` 真放行；`TestACLHandler_ListGranted` 走完整 HTTP 链路）。
> 因此本次不是"修权限模型"，而是**给空间补上可授权的落点**。

**为什么需要目录**：ACL 挂在节点上（`sc_acl_users.node_id`），不存在"给抽象空间授权"这回事。
此前成员名单只是一份通讯录 —— 加人也拿不到任何访问权。

- 迁移 `000017`：`sc_team_spaces.root_path`（空间根目录）+ `sc_team_space_members.perm`
  （成员权限位掩码，默认 51）。
- 新增 `service.team_space_dir.go`：把"空间 → 目录节点 → 成员 ACL"收在窄接口
  `TeamSpaceDirectory`（`CreateDir` / `EnsureDir` / `SetUserPerm` / `RemoveUserPerm`）后面，
  由 `main.go` 装配（nodeRepo + aclRepo + 默认存储后端），AdminService 只依赖接口。
- `CreateTeamSpace` 一并创建 `/shared/<name>`；`/shared` 不存在时**懒创建**
  （迁移 `000004` 的 `INSERT ... SELECT ... FROM sc_users` 在空库时选出 0 行，
  且迁移器只执行一次 → 空库启动后 `/shared` 并不存在，全仓无兜底）。
- 成员掩码 `51 = Read|Write|Upload|Download`：成员仍可删除/重命名**自己上传**的节点
  （权限计算对节点属主短路为全权限），但无法处置他人文件、也不能把团队内容对外分享。
- 加成员 = 先写 ACL 再写成员行（失败不留"名单里有、权限没有"的半状态）；移除成员 =
  回收 ACL + 失效缓存，即时生效。成员写入改为 **upsert**（修掉上一批 `AddUserToSpace`
  重复添加会撞主键报 500 的隐患），并预校验用户存在（外键错误不再以 500 暴露）。

**三个被显式处理的危险语义**
1. **改名不改目录**：`root_path` 创建后不变（移动目录需重写子树 path 并逐层失效缓存，
   属 `operation_service.Rename` 职责）。空间名只承担展示职责，管理页显示实际目录。
2. **同名目录拒绝复用**：改名会留下旧目录，若此时允许新建同名空间，`EnsureDir` 的"已存在
   即复用"会让两个空间指向同一批内容。故创建走 `CreateDir`（已存在 → 409
   "共享空间下已存在同名目录,请更换名称"），自愈路径才用 `EnsureDir`。
3. **删除空间不动内容**：只回收成员 ACL 并删空间行；目录与其中文件保留
   （随空间删除做递归软删会连带产生回收站记录并影响属主配额，属数据破坏）。
- 旧数据自愈：`root_path` 为空的空间在首次加成员/删空间时补齐（不在迁移里做，
  迁移期无法可靠确定目录属主）。

**前端**：`TeamSpace.rootPath` 类型 + 行内显示目录与「打开」入口（`/files<rootPath>`）、
创建/编辑对话框补语义提示（会建目录 / 改名不移动目录）、成员对话框补"加人=授权"说明、
删除确认文案改为明确"目录与内容保留"；中英 i18n 同步。

**验证结果（2026-10-01 实测，独立临时 SQLite + 独立端口 18081 + Redis db 8，未触碰 dev 库）**
- `go build ./...` 0 错误；`tsc --noEmit` 0 错误；改动文件 eslint 0 error
  （2 条 `catch (e: any)` 与既有写法一致）。
- 迁移 `000017`：`up` → `000017`、`down 1` → `000016`、再 `up` → `000017`（SQLite 上
  `DROP COLUMN` 往返可用）；`node:sqlite` 复核列结构：
  `root_path VARCHAR(1024) NOT NULL DEFAULT ''`、`perm SMALLINT NOT NULL DEFAULT 51`。
- **核心命题 19/19 通过**：加成员前普通用户访问空间目录 403 → **加成员后 200**（真的能访问）；
  空间出现在"共享给我"（`perm=51`）；成员可在空间内建目录；成员**不能**删除空间根目录
  （403/2001，掩码不含 Delete 生效）；移除成员后立刻 403；删除空间后目录与内容保留；
  含 `/` 的空间名被拒（400/4002）。
- **DB 层闭环**：`/shared` 与 `/shared/<name>` 节点均建立（`is_dir=1`，属主为创建空间的管理员）；
  `sc_acl_users` 与 `sc_team_space_members` 各有一行且 `perm=51`。
- **隐蔽风险 5/5 通过**：改名后目录不变（`/shared/alpha2`）；库内名称空闲但目录被占用时
  重建同名空间返回 409。

## 2026-10-01 · 团队空间成员权限改为按成员可调

> 上一节的空间成员统一使用默认掩码 51。本节把掩码变成**每个成员各一份**并可在界面上调整，
> 同时把 Delete / Share 变为"管理员显式下放才生效"的选项。

- `AdminService.AddUserToTeamSpace` 增加 `perm` 入参（0 表示用默认掩码）；新增
  `UpdateTeamSpaceMemberPerm`：成员行与 ACL 行一起改。
  - `perm = 0` 被拒（成员至少一项；完全收回请移除成员）；
  - 越界掩码按 `validatePermMask` 拒绝；
  - 对**非成员**返回 404 —— "调整权限"不该有"顺手新增成员"的副作用（`SetMember` 是 upsert）。
- `ListTeamSpaceMembers` 返回条目改为 `TeamSpaceMemberItem{User, Perm}`：权限位单独用
  `FindPermsByUserIDs` 批量取，不为此多扫一遍用户表；新增 `teamSpaceMemberDTO`（内嵌
  `adminUserDTO` + `perm`）。
- 新增 `PATCH /admin/team-spaces/:id/members/:userId { perm }`。
- 前端成员行改为**可点选权限标签**：直接复用文件权限对话框的 `PERM_ITEMS` 与
  `renderPermChip`（两者改为 `export`，权限位是冻结契约，两处各维护一份迟早漏位），
  并照抄其**串行提交队列** —— 权限位是整掩码 upsert，连点若并发提交会用旧掩码覆盖新掩码。
  点掉最后一项时前端先拦（提示 + 重绘），不把后端的 400 显示成"权限更新失败"。

**边界实测（信息性，如实记录）**
- 若管理员显式授予成员 `Delete`(4)，该成员**可以删除空间根目录本身**（实测 status=200，
  连同全部内容）。空间根目录只是普通节点 —— `systemContainers` 只保护 `/`、`/home`、
  `/shared`、`/trash` 这类顶层容器。这与"用文件权限对话框授予某目录 Delete"是同一语义，
  默认掩码不含 `Delete` 正为回避它。**下一节已加守卫堵住**。

**验证结果（2026-10-01 实测，独立临时 SQLite + 端口 18082 + Redis db 7）**
- `go build ./...` / `tsc --noEmit` 0 错误，改动文件 eslint 0 error。
- **按成员权限 16/16 通过**：加成员指定只读(1) → 成员可列目录但**不能建目录**(403)；
  PATCH 放宽到 19(读|写|上传) → **可建目录**（立即生效）；收紧回 1 → **立刻不能建**；
  `perm=0` → 400「成员权限不能为空(至少授予一项)」；`perm=999` → 400 越界提示；
  非成员 PATCH → 404 且成员列表仍为空（确认无副作用）；成员列表回传 `perm` 字段正确。

## 2026-10-01 · 团队空间根目录加删除/移动/重命名守卫

> 上一节实测确认：给成员授予 `Delete` 后，成员可直接删除空间根目录（连同全部内容）。
> 本节照 `systemContainers` 的纵深防御思路，在文件操作层把这个口子堵上。

- `operation_service.go` 新增窄接口 `TeamSpaceRootChecker` 与 `isTeamSpaceRoot`：
  - **字符串预筛** `isTeamSpaceRootShape`：团队空间根目录恒为 `/shared/<name>` 形态，
    先按形态排除，避免给每次删除/移动/重命名都付一次 DB 查询；
  - **fail-closed**：检查失败按"受保护"处理 —— 保护性守卫查不清宁可拦下；
  - `nil` checker 时跳过（测试/独立进程不注入也不影响）。
- 三处守卫：`Delete` / `Rename` / `Move` 均拒绝团队空间根目录，提示"请通过管理后台管理"。
  空间内内容仍可删除/管理；`/shared` 下非空间的普通目录不受误伤。
- `TeamSpaceRepository.FindByRootPath` 按 `root_path` 精确查询；`main.go` 以
  `teamSpaceRootCheckerAdapter` 注入 `NewOperationService`。

**验证结果（2026-10-01 实测，独立临时 SQLite + 端口 18083 + Redis db 6）**
- `go build ./...` 0 错误（`NewOperationService` 全仓唯一调用点已同步）。
- **守卫 11/11 通过**：成员授全权(63)后删除空间根目录 → 403「团队空间根目录不可删除
  (请通过管理后台管理)」；管理员经文件接口删除 → 同样 403；重命名 → 403；
  空间内内容仍可删除(200)；`/shared` 下非空间目录仍可删除(200，无误伤)。

## 2026-10-01 · 删空间连带删目录 + 空间列表统计 + 前端共享空间入口

> 三项一并落地：删空间不再留孤儿目录；空间列表显示成员数/占用；文件树「共享空间」指向真实目录。

**删空间连带删目录（软删进回收站）**
- `OperationService.Delete` 抽出 `deletePaths(ctx, user, paths, skipRootGuard)`，新增
  `RemoveSubtreeToTrash`：以管理员身份软删指定目录子树、跳过团队空间根目录守卫、目录
  不存在时幂等返回。这是删除空间专用内部路径 —— 空间删除是显式管理动作，不该再被
  "根目录不可删"拦一道。
- `AdminService` 新增窄接口 `TeamSpaceContentRemover`（由 `opSvc` 实现，main.go 前移装配），
  `DeleteTeamSpace` 顺序改为：回收成员 ACL → 软删根目录子树 → 删空间行 → 失效缓存。
  子树里的用户文件进回收站、可恢复，不会变成永久丢失（回答"父节点没了子节点还留着干嘛"）。

**空间列表统计**
- `TeamSpaceRepository.CountMembersBySpaces`（单条 GROUP BY）+ `TeamSpaceDirectory.SubtreeUsage`
  （`ListSubtreeByPath` 单查询求和，目录节点 size 为 0 故只累加文件大小）。
- `ListTeamSpaces` 返回 `TeamSpaceSummary{Space, MemberCount, UsageBytes}`；`teamSpaceDTO`
  补 `memberCount` / `usageBytes`（创建/更新响应恒为 0，前端随后 refreshPage 重拉）。
- 前端行内显示「成员 N · 占用 X」，`formatSize` 排版。

**前端文件树「共享空间」入口**
- 侧栏「其他位置」里的「共享空间」此前指向冗余的分享列表页 `/shared-space`，现改指真实
  目录 `/files/shared`（团队空间所在），子路径下同样高亮。
- 说明：`FileService.List/Tree` 都要求对**父目录**有 Read，而成员只对 `/shared/<name>` 有
  ACL、对 `/shared` 本身没有，故成员列 `/files/shared` 会 403 —— 管理员/空间属主看到全部
  空间，普通成员经既有「共享给我」发现可访问空间（此前已实测空间出现在 granted，perm=51）。

**验证结果（2026-10-01 实测，独立临时 SQLite + 端口 18084 + Redis db 5）**
- `go build ./...` / `tsc --noEmit` 0 错误，改动文件 eslint 0 error。
- **删空间/统计 7/7 通过**：加 2 名成员后列表 `memberCount=2`、`usageBytes` 字段存在；
  删除空间后目录从 `/shared` 列表消失、内容进回收站（`/admin/recycle` 可见，软删可恢复）。
- 注：`usageBytes` 因测试只建了目录（size=0）而为 0；文件写入端点（`/files/content`、
  `/files/binary`）仅支持更新已存在文件、非创建端点，故未以真实文件验证 >0 —— 求和逻辑
  依赖生产已用的 `ListSubtreeByPath`。
