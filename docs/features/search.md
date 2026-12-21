# 搜索与索引

相关代码：`internal/service/search_service.go`（REST 搜索）、`internal/indexer/`（独立索引服务）、`frontend/src/pages/search.ts` 与 `components/topbar/search-popup.ts`。

## REST 搜索（主进程，始终可用）

`GET /api/v1/search?q=&type=&from=&to=&minSize=&maxSize=&ext=&ownerId=&page=&pageSize=`

| 项 | 说明 |
|---|---|
| `q` | 必填 |
| 过滤 | `type` 仅支持 `file` / `dir`（其它值被静默忽略）；`ext`、时间区间（`from`/`to`，RFC3339，非法直接 400）、大小区间 |
| 可见性 | 非 admin 范围为「自己拥有的节点 ∪ 被授予读权限的子树 − 被更近 ACL 收窄的子树（shadowed）」 |
| 排序/分页 | `updated_at DESC`；无相关度排序，`score` 恒为 1.0 |

实现（PgSearcher）：PostgreSQL 与 SQLite 均使用 `name ILIKE '%kw%' ESCAPE '\'`（PostgreSQL 侧有 `pg_trgm` 索引迁移 000014 加速），**不再使用** `to_tsvector/to_tsquery`。服务层会计算 `<em>` 高亮与分值，但 REST handler 只返回文件节点字段、**丢弃 highlight 与 score**。

### 共享可见性算法

搜索范围 = **自己的文件** ∪ **被授予读权限的共享路径前缀**（最多 200 条），再**减去**被更近 ACL 收窄的子树（`shadowedSubtrees`；解析失败时整体放弃共享范围，宁可搜不到不可越权）。

## Meilisearch 独立索引服务（可选）

`scloud-indexer` 进程维护 `index_name`（默认 `scloud_nodes`）索引，供大库检索：

| 机制 | 说明 |
|---|---|
| 增量同步 | 循环间隔 `indexer.sync_interval`（默认 30s）；分两条流拉取：存活流按 `updated_at > cursor`（新增/更新 upsert）、删除流按 `deleted_at > cursor`（含软删行，从索引移除）；两条流各自按 `(时间列, id)` **键集游标**分页（软删除不改 `updated_at`，合并排序会让删除行被永久漏读；键集分页也不受同步期间并发修改影响）；游标在整轮成功后写为**本轮开始时间**（Redis `scloud:indexer:cursor`，RFC3339Nano） |
| 全量重建 | `POST /trigger`（异步，1 小时超时，重复触发 409；未注入时 503）——主进程 `POST /admin/indexer/reindex` 代理至此；清空索引后按存活节点重建，也是清理历史僵尸文档的兜底 |
| 启动行为 | `indexer.full_reindex_on_start: true` 时启动即全量 |
| 检索过滤 | Meilisearch filter：`ownerId = me OR groupIds ∩ 我的组 ≠ ∅ OR userIds ∋ 我`（filterable attributes 由索引进程启动时下发），保证租户隔离；`pageSize` 默认 20 / 上限 200；未配置 `SCLOUD_DAEMON_TOKEN` 时 indexer 拒绝 `ownerId<=0` 的全库检索 |
| 熔断 | 主进程侧 indexer 搜索连续失败 **2** 次（`breakerFailThreshold`）进入熔断，熔断持续 60s，期间回退主搜索 |

主进程代理端点（走 daemon 代理，含 token 转发与错误归因）：

| 主进程 | indexer |
|---|---|
| `GET /admin/indexer/status` | `GET /health` |
| `POST /admin/indexer/reindex` | `POST /trigger` |
| `POST /admin/indexer/search` | `POST /search` |

## 装配现状与已知缺口（重要）

1. ~~**驱动选择不匹配**~~（2026-09-26 修复）：主进程现在按 `indexer.enabled + listen_addr` 决定是否把搜索代理到 **indexer 自身的 `/search`**（`{code,data}` 包装协议）；`indexer.driver` 只属于 indexer 进程的引擎选择，不再参与主进程判断。daemon token（`SCLOUD_DAEMON_TOKEN`）在主进程 → indexer 与 admin 代理两条链路上都会携带。
2. ~~**`IndexDoc.GroupIDs` 未填充**~~（2026-09-26 修复）：文档按**就近 ACL** 语义（与 `EffectivePerm` 一致：沿父链最近的"存在任意 ACL 的节点"整体决定可见主体）填充 `groupIds`/`userIds`，属主显示名同步补齐；Meilisearch 的 filterable attributes（`ownerId/groupIds/userIds/type/ext/size/updatedAt`）由索引进程**启动时自动下发**（此前未声明，任何过滤都会被 Meili 直接拒绝）；主进程搜索时携带搜索者的组归属与自身 ID，可见范围 = `ownerId = me OR groupIds ∩ 我的组 ≠ ∅ OR userIds ∋ 我`。
3. **索引时效性**：ACL 变更（含团队空间成员授权这一直写 `sc_acl_users` 的路径）与目录重命名/移动不写 `updated_at`，常规增量同步看不到——主进程经 `pkg/indexsignal`（Redis 队列）广播脏子树路径，indexer 每轮增量前按路径重拉子树重建文档（文档里的 `userIds/groupIds` 随新授权重算，撤权成员不会再从搜索里看到该空间内容）。信号允许丢失（Redis 清空/宕机），丢失时退化为"等节点下次变更或全量重建"。**硬删除（回收站彻底清理）的文档不单独发信号**：依赖其前置软删事件已被消费；索引进程跨整个回收期（默认 30 天）持续宕机的极端场景需人工 `POST /admin/indexer/reindex` 对账。
4. ~~**前端搜索页不分页**~~（2026-09-26 修复）：`/search` 页已接入服务端分页（与回收站/我的分享/共享空间共用 `createPagination`）；顶栏搜索弹窗 300ms 防抖、最多显示 50 条。
5. ~~**统计侧 Redis 键无写入方**~~（已修复）：统计键写入与读取方现已对齐。

## 前端入口

| 入口 | 行为 |
|---|---|
| 顶栏搜索弹窗 | 300ms 防抖实时搜索，最多 50 条 |
| `/search` 页 | 服务端分页；**当前 UI 只有关键字输入，没有 type/ext/from/to/minSize/maxSize 筛选控件**（API 已支持这些参数，`filesApi.search` 能力未被页面使用） |

> 建议：大库部署可直接启用 indexer；缺口 3 的索引时效性以"最终一致 + 全量重建兜底"为设计取舍，对一致性敏感的审计场景仍以目录树接口为准。
