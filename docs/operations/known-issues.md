# 已知问题与未接线项

本清单汇总**当前代码中已核实、尚未修复**的缺口（2026-10-15 复核）。已修复项见 [CHANGELOG.md](../CHANGELOG.md) 的历史轮次。每条给出影响、证据与建议，修复后请从此处移除并记入 CHANGELOG。

> **R7 修复说明（2026-10-15）**：原 K1（统计面板键名错配/死键）已修复，但**原条目低估了影响面** ——
> 除它列出的 `users|storage|status|trend` 外，`/admin/stats` 与 `/admin/stats/system`
> **同样是死键**，且根因不是单纯键名错配，而是 `internal/stats/stats.go` 的**分布式锁键
> 与 system 收集器的数据键精确同名**，`runOnce` 收尾的 `Del(lockKey)` 会把刚写好的
> 统计数据删掉。修复方式是把锁键改为独立命名空间 `scloud:stats:lock:<name>`。

## 影响功能正确性

### K1 统计面板键名错配 / 死键（已修复）
- ~~**现象**：`/admin/stats/users|storage|status|trend` 恒"暂无数据"。~~
- ~~**根因**：`internal/stats/stats.go` 的 `lockKey := fmt.Sprintf("scloud:stats:%s", c.Name())`
  与 `system_collector.go` 写数据的 `scloud:stats:system` **同名**，`runOnce` 收尾
  `Del(lockKey)` 把统计数据删除；另有 `users`/`status`/`trend` 全仓无写入方、
  `storage` 写 `:total` 而 handler 读 `scloud:stats:storage`。~~
- **修复**：锁键改 `scloud:stats:lock:<name>`；`storage_collector` 改写
  `cache.KeyStatsStorage`；新增 `writeStatus()` 与 `writeRanking()` 分别产出
  `stats:status` 与 `stats:users`（Top10 排行）。运行时已复测 5 个端点全部有数据。

### K2 搜索装配与索引文档能力（已修复）
- ~~装配不匹配~~：主进程按 `indexer.enabled + listen_addr` 把搜索代理到 **indexer 自身** 的 `/search`，indexer 搜索/健康检查与 admin 代理均携带 `X-Daemon-Token`。
- ~~GroupIDs 未填充~~：文档现按**就近 ACL** 语义（与 `EffectivePerm` 口径一致）填充 `groupIds`/`userIds`，属主显示名同步补齐；Meilisearch 启动时声明 filterable attributes（此前未声明，运行期过滤全部被拒）；主进程搜索者组归属与 userIds 随请求下发。
- **时效性**：ACL 变更与目录重命名/移动经 `pkg/indexsignal` 脏子树队列重同步（信号允许丢失，丢失时退化为"等节点变更或全量重建"）；**硬删除（回收站彻底清理）的节点文档不再由增量链路覆盖**——依赖其前置的软删事件已被消费，极端"索引进程长期宕机跨过整个回收期"场景需人工全量重建兜底。
- **建议**：保留 `POST /admin/indexer/reindex` 作为对账手段；如需强一致，可后续为 purge 路径补节点级信号。

### K3 病毒隔离不进回收站、不退配额（已修复）
- ~~**现象**：命中病毒后节点被软删，但用户在回收站看不到、`used_bytes` 永久占用；`QuarantineNode` 注释声称"落入回收站可恢复"与实现不符。~~
- **修复（R22）**：结论是**不能**走回收站 —— 病毒扫描已把内容搬到 `.quarantine/<nodeID>`，
  且源对象在引用计数归零后被物理删除（`virus_scan_task.go` 的 `moveToQuarantine`）。
  写 `sc_recycle` 等于给用户一个还原入口：还原出的节点要么指向已删除对象（又变神秘 404），
  要么在源对象因仍有其他引用而保留时，把带毒内容放回用户空间。因此改为：
  - `QuarantineNode` 在同一事务内**直接退配额**（`used_bytes` 复用 `usedBytesDeltaExpr`，
    `CASE WHEN` 下界钳制，SQLite/PG 双栈通用），不再依赖永远走不到的 Purge 退款路径；
  - **以软删除的 RowsAffected==1 作为退配额与写安全日志的唯一前提**，保证 asynq 重试
    不会二次退配额、不会重复记日志；
  - 同步修正三处声称"进回收站/可恢复"的误导注释（`node_repo.go`、`virus_scan_task.go`
    的接口与 `finalizeQuarantine`、`cmd/scloud/main.go` 的适配器）。
- **边界（已闭环）**：~~`.quarantine/` 下的副本无自动回收~~ —— 已随 BlobGC 一并回收，
  见下方"隔离副本保留期"说明。仍保留的一点：隔离后的节点行以软删状态留在 `sc_nodes`
  （回收站不显示、不占配额，属可接受的墓碑记录）。
- **验证**：新增 `TestNodeRepo_QuarantineNode`（SQLite 内存库）覆盖五条性质 ——
  节点不可见、配额归零、重试不退第二次、安全日志恰好 1 条、`sc_recycle` 为 0。

### K4 引用计数不含 `storage_id`（已修复）
- ~~只按 `storage_path` 匹配~~：`CountBlobReferences` 与扫描器 `isBlobUnreferenced`、WebDAV 覆盖写、病毒隔离的计数现已全部按 `(storage_id, storage_path)` 匹配（`sc_node_versions` 无 storage_id 列，经 JOIN `sc_nodes` 取所属后端）；`storage_id` 为 NULL/空串的历史行按"可能属于本后端"保守计入。WebDAV 覆盖写同时修正为按旧对象**自身所属后端**计数与删除。

### K5 Complete 不校验实际字节数（已修复）
- ~~上传合并后只比对 sha256，节点 `size_bytes` 用客户端声明值。~~ Complete 现在实测
  合并对象的真实大小并与会话声明值比对：不一致即删除临时对象、中止分片、回退预扣
  配额并以 400 拒绝（`upload_service.go:457-478`）。Stat 失败（驱动不支持）时保持
  放行，宁可放过也不阻断正常上传。

## 影响安全预期（多为"预期错位"而非直接可利用）

### K6 忘记密码无发送频率限制（已修复）
- ~~无 per-user/per-IP 计数，可反复触发向绑定邮箱发码（骚扰 + 覆盖旧码）。~~
- **修复**：`AuthService.allowPasswordResetSend` —— per-账号 60s 间隔（`SetNX` 占用键）
  + per-IP 每小时 30 次上限（`IncrWithTTL`）。两个键的顺序刻意安排：先判账号间隔，
  只有"确实要发"的请求才累加 IP 计数，避免攻击者刷单个用户名烧光整个 NAT 出口的配额。
- 节流在**查用户之前**执行，被拦截时响应与"已发送"逐字节一致：若只对已存在账号提示
  "发送过于频繁"，响应差异本身就是账号枚举 oracle。
- 验证：单测 `TestAllowPasswordResetSend_Throttle`（连本地 Redis）；
  运行时探针（作者本地一次性脚本，未入库）**4/4**（需带
  `SCLOUD_NOTIFICATION_EMAIL_ENABLED=true` 启动才走得到节流分支，邮件关闭时自动 SKIP），
  Redis 侧证实节流键 TTL 60s、IP 计数 TTL 1h、且第二次请求**没有**覆盖验证码键。

### K7 登录成功清零 per-IP 失败计数（已修复）
- ~~持任意有效账号者可循环"5 次猜 A → 自己登录清 IP 计数"做密码喷洒（单账号 5 次/15min 仍生效）。~~
- **修复（R11）**：登录成功对 per-IP 失败计数改为**衰减 1 次**（`ipFailDecayOnSuccess`，走
  `cache.DecayCounter` 的 clamp 到 0 的 Lua），不再清零；账号维度仍直接清零（本人登录成功
  即证明不是爆破）。
- 为什么衰减量取 1：每 IP 限流已封顶请求预算 R， Sustained 猜测速率 G = R×delta/(delta+1)，
  delta=1 时猜测只占一半预算，delta=5 时仍占 83% —— 最小衰减量防护最好，对 NAT 最温和。
  它把攻击成本提高约一倍；真正给"总猜测量"设天花板的是下面的可选上限。
- **兜底层（可选，默认关闭）**：`auth.login_ip_hourly_cap`（环境变量
  `SCLOUD_AUTH_LOGIN_IP_HOURLY_CAP`）—— 单 IP 每小时登录尝试上限，成功+失败都计入，
  **成功登录也不重置**，只增不减。需按「出口并发用户数 × 每人每小时登录次数 × 安全系数」
  估算；NAT 出口下过小会误伤正常用户，故默认关闭。
- 验证：单测 `TestLoginIPFailureDecay_AndAttemptCap`、
  `TestDecayCounter`；运行时探针（作者本地一次性脚本，未入库）已证实
  3 次失败 + 1 次成功后 per-IP 计数 = 2 而非 0，且 cap=5 时第 6 次起 429。

### K8 设置键无后端消费者（已修复）
- ~~注册门禁只读 `auth.enable_register`；管理后台切换"允许注册"不会改变 API 行为。~~
- **同类的第二处（原条目漏登记）**：`VERSIONING_ENABLED` 同样无消费者 —— 版本控制
  只读 `main.go` 启动时固化的 `cfg.Versioning.Enabled`，后台开关写了 KV 也不生效。
- **修复**：新增 `internal/pkg/hotsetting` 接口，`AuthService` / `TextEditorService`
  通过 `SetSettingReader` 注入 `settingService`，二者改为以 `sc_settings` KV 为准、
  config 作兜底；启动时若 KV 与 config 不一致打 WARN（`hot setting drifts from config`）。
- ⚠️ **行为变更**：KV 现在**优先于** `config.yaml`。改了 config 而 KV 已有历史行时，
  实际生效的是 KV，需删除该行或改回后台开关。

### K9 防爆破 fail-open（设计取舍，已补日志）
- Redis 异常时 `CheckAuthLocked` / `shareLocked` 仍放行（可用性优先的取舍），且失败不计数；读取故障现已记 Warn（`auth_service.go` / `share_service.go`），排障可见。剩余风险仅来自运行期 Redis 抖动窗口。

### K11 锁屏 PIN 的系统级语义与哈希暴露（已修复）
- ~~PIN 为系统级单键（任一用户可设置/使用，多用户共用）；其 bcrypt 哈希经 `GET /admin/system/settings` 下发并写入日志。~~
- **已修复（R12，凭据暴露部分）**：schema 新增 `Sensitive` 标记，`LOCKSCREEN_PIN`（bcrypt 哈希）与
  `WEATHER_API_KEY`（第三方凭据）标记为敏感项：
  - 管理接口只下发占位符 `********`（读取侧 `GetString` 走内部缓存，不受影响）；
  - 写路径对占位符按「不修改」处理——管理页「拉取配置 → 原样保存」的往返不会毁掉真实值；
  - 敏感项的值不再入日志（`setting: updated` 记的是占位符）。
  - 前端渲染为密码框，提示「留空表示不修改」。
- **仍存在的产品层问题**：PIN 是系统级单键，任一用户都能设置/使用（多用户共用一个锁屏密钥）。
  这属于产品语义，需产品上明确归属；若要按用户隔离，需要改存储模型（每用户一个 PIN）。
- 验证：单测 `TestSettingSchema_SensitiveKeysExact`（SENS-001，正向+反向双断言）、
  `TestSettingSet_SensitiveMaskKeepsValue`（SENS-002，占位符不修改语义）；
  运行时探针（作者本地一次性脚本，未入库）**7/7**，日志实测 `value:"********"`。

### K12 移动端明文 HTTP 放行（仅 main/debug 变体）
- `app/src/main/res/xml/network_security_config.xml` 的 base-config 允许 cleartext（内网可接受）；**`app/src/release/res/xml/network_security_config.xml` 已置 `cleartextTrafficPermitted="false"`**，release 包强制 HTTPS。plaintext 只在 `main`/`debug` 变体生效，否则 Bearer/refresh 可被同网段截获。

### K13 管理端错误透传（已全部修复）
- ~~ListGroups / ListStorage / GetOrgSyncStatus 把 `err.Error()` 直接放进响应体~~：三处已统一改走
  `response.RespondError`（内部错误只写日志、对外通用文案）。
- ~~遗留：`acl_handler.go` 的 `ShouldBindJSON` 绑定错误仍直接回传文案（请求格式提示，低危）。~~
  **修复（R22）**：排查后发现这不是 ACL 一处的问题，而是散落整个 handler 层的**同构样板**
  （13 个文件 46 处调用点），且包含 `auth_handler.go` 的登录 / 注册 / 忘记密码等**未鉴权**端点 ——
  gin 的绑定错误原文形如
  `json: cannot unmarshal string into Go struct field setUserACLReq.perm of type int16`，
  匿名来访者可以零成本枚举出服务端的请求结构体名、字段名与字段类型。原先只登记 ACL 两处、
  且标为"低危"，低估了范围。
  已在 `response` 包新增统一出口 `BindJSON`（状态码 400 与业务码 `ErrCodeParamInvalid` 保持不变，
  详情只写日志），脚本批量替换全部 46 处。新增 RESP-001/002 锁定行为，其中 RESP-001 带**反向自检**
  （先断言原文确实含待屏蔽字符串，防止 gin 换了错误格式后断言退化成空断言）。

## 影响运维与文档可信度

### K14 SMTP 配置三处不一致（已修复）
- ~~① 文档/注释称 `SCLOUD_SMTP_PASSWORD`，实际自动映射生效的是 `SCLOUD_NOTIFICATION_SMTP_PASSWORD`；② `smtp_ssl`/`smtp_tls` 只在"测试邮件"路径生效，病毒通知与重置密码邮件忽略（465 部署必失败）；③ `bootstrap.admin_password` 注释称"只从环境变量读"，实际配置文件值也生效。~~
- **已修复（R13）**：
  - **统一发送实现**：新增 `internal/pkg/mailer`，三个调用方（管理后台测试邮件、病毒扫描通知、密码重置验证码）全部收敛到同一套连接策略 —— `ssl` → 465 implicit TLS；`tls` → STARTTLS；都关 → 明文。原先三份实现各自为政，465 部署下"测试邮件能发、重置密码邮件必失败"，而后者是用户自助找回账号的唯一通道。
  - **补漏字段**：`tasks.NotifyConfig` 增加 `SMTPSSL`，`main.go` 组装病毒通知配置时补传（此前漏传，等于 465 下该路径永远走明文）。
  - **环境变量别名**：`bindEnvVars` 显式绑定 `SCLOUD_SMTP_PASSWORD → notification.smtp_password`，文档里的名字现在也能生效，不再有"按文档配了密码却是空的"这种静默失败。
  - **注释修正**：`NotificationConfig`、`BootstrapConfig`、`config.yaml` 的误导性注释改正（含"bootstrap 密码只从环境变量读"这一不实表述）。
- 附带能力：`mailer.Config.RootCAs` 允许注入私有 CA 根证书（企业内网自签名 SMTP 的常见需求），只扩充信任集合、不提供跳过校验。
- 验证：单测 `internal/pkg/mailer` 5 个用例（含内存假 SMTP 服务器跑通明文与真实 TLS 两条路径）；`go test ./...` 18 包全绿。
- **建议**：抽一个统一 SMTP 发送器（三处共用），修正变量名与注释。

### K15 守护进程监听与注释不符（已修复）
- ~~默认监听 `:8090/:8091/:8092`（全部网卡），注释称"默认 127.0.0.1"~~：默认值已改为
  `127.0.0.1:8090/8091/8092`（`internal/config/defaults.go`、`config.yaml` 与 daemon main 的兜底），
  跨机部署需显式配置监听地址；主进程侧的 daemon 代理地址统一经 `daemonBaseURL` 归一化
  （兼容 `:port` / `host:port` / `0.0.0.0:port`）。`.env.example` 同时补充了
  `SCLOUD_DAEMON_TOKEN` 与 `SCLOUD_DAEMON_HOST` 的说明。
- 遗留：`indexer /search` 在未配置 `SCLOUD_DAEMON_TOKEN` 时已拒绝 `ownerId<=0` 的全库枚举
  （见新条目 K23），但"同机进程可读 daemon 状态类端点"仍属回环信任模型，按需配置 token 收紧。

### K16 缩略图/派生对象无回收（已修复）
- ~~`.thumbnails/` 无 GC、`?size=` 无上界~~：`?size=` 现在服务层钳制到 `[32, 1024]`（直接传给 ffmpeg/PDF 渲染的短边像素，防"任意分辨率渲染"DoS 与缓存基数无界）；BlobGC 新增 `.thumbnails/` 回收——按 `pkg/thumbkey` 统一派生的内容 hash 判定孤儿（节点被彻底删除后该 hash 的全部尺寸缓存可清），保留与 blob 相同的 mtime 宽限期，缩略图可按需再生成。剩余：GC 仍仅覆盖 local 后端（与 blobs/.versions 同一限制）。

### K17 部分配置项未接线（已修复）
- ~~`upload.temp_dir`、`upload.concurrency` 未被消费；`UploadService.SetTTL` 无调用方（会话固定 24h）；`storage` 为空时启动不失败（首个上传才报错）。~~
- **修复（R22）**：先用脚本把 config.go 里每个 mapstructure 字段与 `internal/config` 之外的引用做全量比对，
  再逐个精确核实（第一次静态扫描有假阴性：`os.TempDir()` 会被误判成"`Upload.TempDir` 有消费者"）。结论与处置：
  | 配置项 | 核实结果 | 处置 |
  |---|---|---|
  | `upload.temp_dir` | 分片经 `st.PutPart` 写入所选**存储后端**（`cache.UploadPendingPath`），本地磁盘全程不参与 | 移除 |
  | `upload.concurrency` | 服务端无限流，并发由前端 `UPLOAD.maxConcurrency` 控制 | 移除 |
  | `scanner.concurrency` | 各扫描器只收 `batchSize`/`dryRun`，一律串行批处理 | 移除 |
  | `versioning.ttl_hours` | 与 `scanner.version_ttl_hours` 重复，真正驱动清理的是后者 | 移除，并在配置注释里写明归属 |
  | `UploadService.SetTTL` | 有实现无调用方 | 新增 `upload.session_ttl`（默认 24h）并由 `main.go` 传入 |
  | `storage` 为空 | 注册循环一次都不执行，首个上传才以 500 暴露 | `Validate()` 新增三项校验（见下） |
- **`Validate()` 新增**：`storage` 至少 1 项且每项必须有 `id`/`driver`；`upload.session_ttl` 必须 > 0。
- ⚠️ **`session_ttl` 不得小于 24h**：孤儿会话扫描器的 cutoff 硬编码为 24h 且用 SCAN 遍历**现存** key
  （`scanner/orphan_scanner.go:62`），会话 key 若先过期，扫描器再也扫不到它 —— 被放弃的上传
  既不清理分片，也不返还 Init 原子预扣的配额。启动时低于 24h 会打 WARN。
  这是本轮新增旋钮与扫描侧之间的**真实耦合**，后续若要把 cutoff 也做成可配，两侧必须改成同一来源。
- **验证**：新增 CFG-016/017/018 三条（空 storage、缺 id/driver、session_ttl 非正），
  并保留正向断言避免把合法部署挡在门外；`go build`/`go vet`/`go test ./...` 19 包全绿。

### K28 `stats.snapshot_retention_days` 是残留项（已处置：移除）

> **更正**：本条目初版写的是"Redis 侧统计快照只增不减、需补按天清理"，**该判断是错的**。
> 逐条核实 `scloud:stats:*` 的写入方后确认：**每个键都带了 TTL**，不存在无限增长的数据，
> 也就没有需要"按天保留/清理"的对象。原判断源于只看了 `main.go` 的读取点、没追写入方。
> 教训：判定"某配置没接线"之前，要先确认它描述的对象是否真的存在 —— 否则容易凭空补一段
> 清理逻辑，去清理一堆本来就会自动过期的数据。

**核实结果**（逐一看写入方，而非只看配置读取点）：

| 键 | 写入方 | TTL |
|---|---|---|
| `scloud:stats:system` | `system_collector.go:102` | 2h |
| `scloud:stats:users` | `user_collector.go:136` | 2h |
| `scloud:stats:storage` | `storage_collector.go:99` | 2h |
| `scloud:stats:filetypes` | `filetype_collector.go:67` | 7h |
| `scloud:stats:trend:<type>:<days>` | `trend_collector.go:82` | 2h / 8h（按窗口长度） |
| `scloud:stats:user:<id>` | `user_collector.go:90`（`MSet` 带 TTL） | 2h |
| `scloud:stats:status` | `stats.go:247` | 24h |

另外 `internal/models` 下**没有任何统计快照表**，趋势数据是按节点创建时间实时聚合出来的
（`buildTrendPoints`），不落历史。所以"快照保留 N 天"这个概念在当前实现里没有承载体。

**处置**：整条链路移除 —— 配置字段、默认值、环境变量绑定、`config.yaml`、stats 进程的
读取与日志、热设置 `STATS_SNAPSHOT_RETENTION_DAYS`（含 min/max 定义与注入）、
前端 `HOT_KEYS` 映射、两个语言包的文案。留着只会让人以为清理已经生效。

**若将来真的要做历史趋势留存**：需要先有落库的快照表（或按天命名的 Redis 键），
那时再引入保留天数才成立。届时注意 stats 侧已有 `scloud:stats:lock:<name>` 分布式锁
（K1 修复引入），清理步要用独立锁键，不要把锁键与数据键写成同名。
- ~~`stats.snapshot_retention_days`：scloud-stats 启动时读取并写入日志，但尚无清理逻辑（读了不用）。~~（已随 K28 处置一并移除该键的读取：`cmd/scloud-stats/main.go` 现有注释说明"已移除，见 K28"，配置/环境变量/热设置中都不再有它。）

### K18 前端工程卫生
- ~~`pnpm lint` 不可用（脚本存在但未装 eslint、无配置文件）~~（2026-09-28 已修复）：eslint@10 + typescript-eslint@8 的 flat config 就位，`pnpm lint` → **0 error / 121 warning**（warning 为 `no-explicit-any` 与 innerHTML/querySelector 安全审计清单，不阻断）；脚本已从 v9 起移除的 `--ext` 改为 `eslint src tests`；顺带清零 17 处既有 error 并修复 `pages/admin.ts` 累积的 4 个 BOM。详见 [CHANGELOG](../CHANGELOG.md) 2026-09-28 第三条。
- **R7 文档纠正（2026-10-15）**：`docs/architecture/frontend.md:77` 与 `:209` 此前仍写
  "`pnpm lint` **当前不可用**"（与 `eslint.config.js` 实际存在矛盾）。根因是 K18 修复时
  只改了本文件，没回头改 architecture 文档。已改为实际状态。**教训**：修完"文档过期"
  这类问题时应同时 grep 同义表述。
- **R7 复核（2026-10-15）**：本条目原记载"0 error / **121 warning**"已**过期** —— 实测
  （283 个文件）为 **0 error / 0 warning**。源码中已无 `any`（7 处命中全在注释里，且注释
  是在说明"已不再需要 `as any`"），`innerHTML = \`模板串\`` 与 `querySelector(\`...\`)`
  均为 0。`eslint.config.js:78-110` 的 `no-restricted-syntax` 审计清单仍在生效且干净。
  XSS 面已逐点人工核查（161 处 `innerHTML` 赋值 / 36 处含插值），未发现可利用向量。
- **一个 lint 盲区**（记录备查，非缺陷）：`no-restricted-syntax` 选择器只匹配
  `right.type="TemplateLiteral"`，**不匹配字符串拼接**。本项目大量
  `iconHTML(...) + '<span>' + t(...)` 是安全惯例，扩展到 `BinaryExpression` 会显著误报，
  建议维持"拼接靠人工、模板串靠 lint"。
- `@playwright/test` 已在 devDependencies（E2E 用 `pnpm test:e2e:ui`，`channel: 'chrome'` 复用系统浏览器、不下载）；桌面壁纸在后端不可用时回退内置纯色壁纸，**不直连第三方图源**；CSP `img-src https:` + 任意头像 URL（可作追踪像素）；`window.open(app.url,'_blank')` 无 `noopener`/协议校验（`app-menu.ts:148-154`）；`escapeHtml` 不转义引号（**仅限元素内容使用**，勿用于属性值）；`components/file/context-menu.ts:114` 的 `iconArea.innerHTML = opts.prefix` 是**无调用方的死代码分支**，属潜在陷阱（将来若把文件名当 prefix 传入即成 XSS），建议删除该分支。
- ~~`tsc --noEmit` 报 office/editor 模块 10 个错误~~（2026-09-26 修复）：`doc-editor.ts` 的 `../office/*` 相对导入指向不存在路径（实为 `@/lib/office/*`）、`dedupe`/`isPdfType` 未定义、`PMJSON→OfficeContent` 缺索引签名转换、两处未用变量/常量。

### K23 协作房间并发播种未做服务端仲裁（已修复）
- ~~**现象**：多个客户端几乎同时打开同一自研文档时，可能各自都看到"房间无文字"，
  从而都执行播种，CRDT 把两份正文并列合并 → **正文翻倍**。此前只有 `200–700ms` 随机
  退避 + 二次确认（`collab.ts`），是概率缓解而非正确性保证。~~
- **修复（2026-10-18）**：改为**服务端仲裁**，新增两条消息（`frontend/src/components/office/seed-lease.ts`）：
  客户端 → 服务端 `[4]` 申请播种权；服务端 → 客户端 `[5, 0|1]` 裁定。同一房间同一时刻
  只签发一份租约（`office/src/room.ts` 的 `handleSeedRequest`）。`collab.ts`（swd）与
  `collab-model.ts`（sxl/spt）两处同步改造，只有拿到租约才写本地副本。
- **三条刻意守住的边界**（改这块时必须一并保留）：
  1. **租约带 TTL（30s）且持有者断开即释放**：拿到权的一端若崩溃/抛错没播种，租约不会
     自己消失 → 后续所有人被拒 → 房间永远空着，这正是"加锁"最典型的新毒态。TTL 让最坏
     情况变成"延迟 30s 自愈"；
  2. **版本错配安全**：旧版 office 只认消息类型 0/1，收到 `[4]` 静默丢弃 → 客户端等不到
     裁定判定 `unsupported`，退回随机退避，**绝不退化成"谁都不播种"**；
  3. **viewer 不申请租约**：它的写入本来就进不了房间（sync 分支已拒），给它权只会挡住
     真正的播种者；它本地播种对房间无影响，因此走旧路径（否则"viewer 先打开"会看到空白）。
- **验证**：新增 `frontend/tests/collab/seed-arbitration.test.ts` —— 并发申请**恰好一个
  granted / 一个 denied**、只有赢家播种且另一端只收到一份、租约期内第三个客户端拿不到权、
  播种者断开后租约立即释放。
- **仍未覆盖**：端到端"两个真实编辑器同时打开"没有自动化（需浏览器多上下文），
  协议级仲裁已确定，剩余是 UI 层回归。

### K24 HTTP 服务器曾无超时设置（已修复）
- ~~`internal/http/server.go` 的 `http.Server` 只设 `Addr`/`Handler`，
  `ReadTimeout`/`WriteTimeout`/`ReadHeaderTimeout`/`IdleTimeout` **全为零值**（永不超时），
  单个连接可无限期占用 goroutine 与文件描述符。~~
- **修复**：新增 `ReadHeaderTimeout: 15s` + `IdleTimeout: 120s`；**读写超时保持 0**。
  之所以不能全局设读写超时：`WriteTimeout` 会截断"报文小、耗时长"的响应
  （`/files/download` 流式下载、目录 zip 打包），`ReadTimeout` 会截断带停顿的
  WebDAV 分片 PUT，而 `maxBodyMiddleware` 恰恰对 `/dav` 豁免了请求体上限 ——
  一边豁免 body 限制、一边用全局读超时把截断重新引进来，机制上自相矛盾。

### K25 `/files/binary` 曾无扩展名白名单（已修复）
- ~~`PutBinaryContent` 注释自称"自研文档格式 `.swd/.sxl/.spt` 专用"，但实现不校验
  扩展名：任何有 Write 权限的用户可把 `.txt`/`.pdf`/`.zip` 等节点覆写成任意字节，
  且元数据随之更新、原内容不可恢复（版本控制此前还默认关闭）。~~
- **修复**：新增 `internal/pkg/officedoc` 作为扩展名**单一来源**（含 `NormalizeExt`
  归一化前导点），`isCollabExt` 与 `PutBinaryContent` 共用。
- ⚠️ **复用时注意**：`docs/testing/collab.md:54` 记录过 `isCollabExt` 未归一化前导点
  导致协作票据永远签不出来的真实缺陷。改动该白名单必须同时覆盖 `.swd`/`swd`/`SWD` 三种写法。

### ~~死脚手架：`frontend/tests/e2e/` 的 Playwright 配置跑不起来~~ **R21 已修（2026-10-21）**
- `tests/e2e/playwright.config.ts` + `smoke.spec.ts` 是 Vite 模板残留：`@playwright/test`
  **没有**进 `package.json`（spec 根本无法执行）、`webServer.command` 写的是 `npm run dev`
  而仓库用 pnpm、引用的 `docs/development/testing.md` 不存在、断言"欢迎回来"等文案未必与
  当前 UI 一致。
- **影响**：目录看起来像有浏览器端到端覆盖，实际一条都跑不了 —— 容易被误当成"已有 E2E 门禁"。
- **R21 修复**：装上 `@playwright/test`，并用 `channel:'chrome'` **驱动系统已装的 Chrome**
  —— `playwright install` 要访问 cdn.playwright.dev，本环境不可达（197.5MiB 停在 0%），
  改用系统浏览器即零下载。同时修掉模板错处（npm→不自动起前端、删不存在的文档引用、
  删"欢迎回来"文案断言）。新增 `seed-multitab.spec.ts`：同一 context 两标签页同时打开
  同一协作文档，断言"非空计数 = 1"（只播种一份）。**实跑 3/3 passed**。
- **遗留边界**：CI 的 `ui-e2e` job 会运行 `ui-data-closure.spec.ts`（3 例）；依赖整机栈与系统 Chrome 的 `smoke.spec.ts` / `seed-multitab.spec.ts` 仍定位为"排查时手动跑"（`pnpm test:e2e:ui`）。

### K23 补充（2026-10-20）：播种仲裁的两条性质此前从未被执行过
- R15 落地服务端仲裁后，`seed-arbitration.test.ts` 只覆盖了"并发互斥 / 断开释放"。
  **租约 TTL 到期自愈**与 **viewer 拿不到播种权**这两条一次都没真正跑过 —— 而 TTL 正是
  本条警告过的"房间永远空着"毒态的唯一解药。
-   **R19 修复**：对着真实 office 服务用真实 WS 验了 4 条性质（7/7 PASS），并把 TTL 与 viewer
  两条并进 `seed-arbitration.test.ts`（现 4 条，TTL 用例默认 skip、`SCLOUD_TEST_SEED_TTL=1` 启用）。
- **遗留**：两个真实浏览器（Playwright 多上下文）同时打开的用例仍缺（playwright 依赖已具备，缺的是进 CI 与多上下文 UI 回归）。
  未覆盖的是跨标签页 BroadcastChannel 路径与真实编辑器 UI 接线；协议与服务端仲裁已覆盖。

### K27 安全日志：保留策略已就位，管理端计数曾有界（已修复）
- ~~**管理端计数反噬**~~：`securityLogRepo.List` 每次调用先跑一次无界 `COUNT(*)`。安全日志只按保留期（默认 90 天）回收，2000 用户量级下轻松到千万行；管理端每翻一页、每改一次筛选触发一次，等于"翻一页 = 全表扫一遍"。
  **修复**：count 改为 `SELECT COUNT(*) FROM (SELECT 1 … WHERE … LIMIT 50000) t`，单次请求成本与表大小无关；触顶时 `total` 是下界，响应新增 `totalCapped`，前端显示 `50000+`。子查询复用同一个 `applyFilter` 闭包，Count 与 Find 的 WHERE 不可能漂移（`MaxSecurityLogCountScan`）。
- ~~**清理批大小沿用分享/会话的 100**~~：日志表是纯 DELETE、行又小，批 100 意味着清 100 万行要 1 万轮 RTT，首次接上保留策略时（存量可能已堆积千万行）逼近 asynq 1h 超时。
  **修复**：新增 `logCleanBatch = 1000` 专用于日志类表；`cleanByCutoff` 每轮前检查 `ctx.Err()`，被取消时立即收手并上报已删条数（删除幂等，剩余留给下一轮）。
- **复核结论（2026-10-18）**：R8 判定的"无任何清理任务涉及"**已不成立** —— `SECURITY_LOG_RETENTION_DAYS`（默认 90）在设置 schema 中，cleanup 任务按 cron `0 */6 * * *` 执行，`main.go` 已注入 `securityLogRepo`/`shareVisitRepo`/`setting`，000022 另建了 `(action, status, created_at, user_id)` 覆盖索引。本轮只补上了"计数反噬"这一半。
- ~~**遗留（未接线，非缺陷）**：`tasks.Client.EnqueueCleanup` 没有调用方，运维想立刻清理只能等 6 小时整点。~~
  **R18 修复（2026-10-20）**：新增 `POST /admin/system/cleanup`（管理员路由组内，非管理员 403）。实现要点：
  - **复用同一个 `CleanupHandler` 实例**（定时任务与手动触发同口径），由 `manualCleanupRunnerAdapter` 适配进 `service.MaintenanceService`；
  - **互斥**：Redis `SetNX` 锁 `maintenance:cleanup:lock`，TTL = 预算 + 10s 宽限，重复/并发点击返回 409（`ErrCodeCleanupRunning`，独立于 429 限流，避免客户端退避重试再次撞锁）；
  - **有预算**：单轮默认 30s、上限 5min（过大会变成"用 HTTP 跑批处理"），预算内没跑完返回 `interrupted: true` 的部分计数，剩余交给下一轮；
  - **可审计**：`system_cleanup` 安全日志条目含触发者、各子任务计数、`interrupted`、耗时、失败子任务名。
  - **端点未装配时返回 501**（`ErrCodeMaintenanceDisabled`）而非静默 200。
  - 单测 `internal/service/maintenance_service_test.go`（MAINT-001~008）覆盖互斥/预算/审计/子任务失败/未装配，不依赖 Redis/DB。
  - **诚实边界**：本环境无 Postgres/Redis/Docker，端点**未做实时联调**；`go test -race` 同样因 Windows 不支持竞态运行时未跑。实时验证待有完整栈时补做（`scripts/start-stack.ps1` 起栈后可手工点验）。

### K26 解压时恶意条目曾静默丢弃（已修复）
- ~~zip 内含 `..` 或绝对路径的成员被**静默跳过**，界面只显示"解压成功"，
  用户无从察觉少了内容。~~
- **修复**：`operation_service.go` 的 `Unzip` 记录被拒条目，部分被拒时打 WARN，
  **全部**被拒（一个都没解出来）时返回明确的 400 错误而非假装成功。


### K19 测试计划文档过时（已随 2026-09-27 文档重构解决）
- 原 `tests/` 目录 24 篇规划文档含大量过时表述（"后端 0 测试"、vitest 未安装等）。已整体并入 [testing/](../testing/README.md)：过程性文档（overview/summary/run-guide/directory-structure/旧 testing.md）删除；运行命令与两端现状合并进 [testing/README](../testing/README.md)（当前：后端 45 个 `_test.go`、前端 27 个单测 + 10 个协作测试；文中原记的 25/10 为历史数字）；18 篇用例清单迁至 `testing/backend|frontend/` 并由 README 统一说明清单性质。

### K20 其他
- ~~回收站统计只覆盖"已过期"项~~：已改为 `AggregateAll` 单条 SQL 聚合**全部**回收项（数量 + 总占用），顺带消除"载入整表明细只为求和"的内存开销（2026-09-26）。
- ~~`/s/:token/list` 把分享者（owner）的权限掩码（通常 63）回传给匿名访客~~（2026-09-28 已修复）：`ListSharedDir` 现在对访客统一回传只读掩码（`Read|Download`），前端不再据此渲染写/删入口；分享者 role 同步取真实值（与下载链路对齐）。

> 曾登记的 K21（被授权方无"共享给我"入口）与 K22（ACL 变更无审计）已于 2026-09-19 修复
> （`GET /files/granted` + 前端"共享给我"页；`acl_grant`/`acl_revoke` 审计），见 [CHANGELOG.md](../CHANGELOG.md)。
> 曾登记的 K10（`/preview` 的 Authorization 分支缺账号状态守卫）已于 2026-09-26 修复
> （`MediaAuth` 改用 `AuthorizeAccessToken`），K9 的日志缺口同时补齐，见 [CHANGELOG.md](../CHANGELOG.md)。

## 影响可维护性（结构性债务，不影响运行）

> 2026-11-01 复核。以下三条均为**分层/模块粒度**问题：无功能缺陷、无安全风险，
> 但会持续抬高改动成本。修复不涉及接口契约，可独立提 PR。

### K29 handler 层直接访问 repository（已修复）

- ~~**现象**：安全日志功能**没有 service 层**（`internal/service/security_log_service.go` 不存在），
  handler 直接持有并调用仓储：
  - `internal/http/handler/security_log_handler.go:78` —— `h.repo.List(ctx, page, pageSize, filter)`；
  - `internal/http/handler/acl_handler.go:280`、`internal/http/handler/share_handler.go:432` ——
    `h.secLogRepo.Create(ctx, entry)` 从 handler 直写审计日志。~~
- ~~**影响**：违反 [conventions](../development/conventions.md) 的 `handler → service → repository` 分层。
  安全日志的筛选参数校验、字段脱敏、权限约束无处收敛，出现第二个调用方时必然复制逻辑；
  handler 单测只能伪造 repo，而非伪造 service 行为。~~
- **修复（2026-11-01）**：按"谁需要谁定义"收敛两层依赖 ——
  - 新增 `service.SecurityLogService`（`internal/service/security_log_service.go`）承接查询：
    同时收下原泄漏到 handler 的领域知识 —— **"有界计数触顶时 total 是下界"**
    改由 `SecurityLogPage.TotalCapped` 表达（`repository.MaxSecurityLogCountScan` 不再出现在 handler 层）；
    对外暴露 service 自己的 `SecurityLogFilter`，避免 handler 反向依赖数据层类型。
  - 新增 `handler.auditSink`（`internal/http/handler/audit_sink.go`）：审计写入按 conventions 的
    "消费方定义接口 + `main.go` 装配"模式，handler 只声明"能写一条安全日志"，
    `acl_handler` / `share_handler` 的 `secLogRepo` 字段改为 `audit auditSink`
    （Go 接口隐式满足，`main.go` 无需适配器仍传 `NewSecurityLogRepository(db)`）。
  - 装配点：`cmd/scloud/main.go` 新增 `secLogSvc := service.NewSecurityLogService(secLogRepo)`。
- **剩余边界（未处理，属类型级耦合）**：`admin_handler` / `file_handler` / `favorite_handler` /
  `recycle_handler` / `share_handler` 仍 import `repository`，但**只引用列表查询的 Filter/DTO 类型**
  （如 `repository.ShareListFilter`），不含数据访问行为，不违反"SQL 只在 repository"的硬约定。
  如需彻底断开，做法是照 `service.SecurityLogFilter` 的模式在 service 层再定义一份转换类型。
- **验证**：`gofmt -l .` 干净；`go build ./...`、`go vet ./...`、`go test ./... -count=1` 全绿；
  重构前后 HTTP 响应契约不变（`items` / `total` / `totalCapped` / `page` / `pageSize`）。
- **性质说明**：`acl_handler.go:50` 的注释表明审计直连是**刻意设计**（`secLogRepo` 可为 `nil`，
  生产在 `cmd/scloud/main.go` 注入），属于约定外例外 —— 但例外本身未在 conventions 登记，
  后来者无法判断"能不能照着写"。
- **门禁缺口**：前端有 `scripts/check-arch.mjs` 强制分层依赖方向并进 CI；后端已补 `backend/scripts/check-arch.mjs`（handler allowlist），但**尚未接入 CI/README 自检命令**，这类违规仍主要靠人工审计发现。
- **建议**：按 conventions 的"消费方定义接口 + `main.go` 内联适配器"模式抽出
  `SecurityLogService` / `AuditSink`，逻辑下沉后 handler 只保留参数解析与响应收口；
  若决定长期保留审计直连，则在 conventions 中显式登记为例外并写明理由。

### K30 `auth_service.go` 单文件 2,802 行（已修复：已按域拆分）

- **原问题**：`internal/service/auth_service.go` 曾达 2,802 行、90 个函数，登录、refresh 轮转与重放防护、注册、OAuth、LDAP、PIN 锁定、应用密码、密码重置、失败锁定全部堆在单文件。
- **现状**：已按域拆分为 `auth_login.go`、`auth_session.go`、`auth_oauth.go`、`auth_ldap.go`、`auth_app_password.go`、`auth_password_reset.go`、`auth_lockout.go`、`auth_password.go`、`auth_pin.go` 等多个文件；`auth_service.go` 仅保留共享结构体/常量（约 236 行）。service 目录现有约 40 个文件，接口契约未变。
- **剩余**：纯文档/历史条目清理，无功能待办；下文原建议保留作历史参考（按域纯搬移，不改逻辑）。

### K31 前端超大单文件（未修复）

- **现象**：`components/office/sheet/sheet-editor.ts` 92KB、
  `components/office/doc/doc-editor.ts` 52KB、`components/office/office-menu.ts` 52KB、
  `pages/lockscreen.ts` 51KB。
- **影响**：单文件承载渲染、输入、选区、格式化等多重职责，评审困难、冲突面大，
  与 conventions 的模块化要求不符。
- **边界说明**：编辑器类文件的集中度有其合理性（canvas 渲染与输入状态天然耦合），
  项目也已有拆分先例 —— `lib/office/sheet-formula.ts`（39KB）即从编辑器抽出的纯逻辑。
- **建议**：继续把几何/格式化/选区等纯函数抽到同级 `-model.ts` / `-utils.ts`，
  组件文件只保留 DOM 装配与事件绑定；优先级：`lockscreen.ts` > `office-menu.ts` >
  两个 editor（editor 拆分建议与功能改造同批进行，避免纯搬移引出回归）。
