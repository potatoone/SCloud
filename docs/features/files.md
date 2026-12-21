# 文件与目录

领域代码：`internal/service/file_service.go`（浏览）、`operation_service.go`（写操作）、`recycle_service.go`（回收站）、`version_scanner.go`（版本清理）。权限模型见 [permissions.md](permissions.md)。

## 虚拟路径与挂载点

- 每个节点有全局唯一的虚拟路径（如 `/home/alice/docs/a.txt`），与存储后端解耦。
- 挂载点由后端 ID 推导：`personal → /home`、`shared → /shared`、`recycle → /trash`，其他 `/<id>`。
- 个人空间根为 `/home/<username>`（建号时创建，受 `CREATE_PERSONAL_SPACE` 控制）。
- WebDAV 侧 `/dav/<user>` 映射到 `/home/<user>`（见 [webdav.md](webdav.md)）。

## 浏览与元信息

| 接口 | 权限 | 说明 |
|---|---|---|
| `GET /files?path=&page=&pageSize=&sort=&dir=&view=&showHidden=` | `Read` | 分页列表；每项带 `perms`；`pageSize` 上限 500（默认 50） |
| `GET /files/tree?path=` | `Read` | 只返回直接子目录（惰性展开）；handler 额外标注 `hasChildren` |
| `GET /files/meta` / `GET /files/properties?path=` | `Read` | 元信息 / 详细属性（目录附子项数量与合计大小） |
| `GET /files/recent` | — | 最近文件：仅本人、过滤目录 |
| `GET/POST/DELETE /favorites[...]` | `Read` | 收藏；重复收藏 409；列表项字段为 `nodeId` / `path` / `name` / `isDir` / `createdAt` |

## 写操作

| 操作 | 接口 | 权限 | 关键行为 |
|---|---|---|---|
| 新建目录 | `POST /files/mkdir` | 目标目录 `Upload` | 名称禁含分隔符；同名 409；创建后失效该路径权限缓存 |
| 重命名 | `POST /files/rename` | `Write` | 事务内更新节点 + 子树 `path` 前缀；禁止系统容器（`/`、`/home`、`/shared`、`/trash`）与 `.SCloud-Config`；同名 409 |
| 复制 | `POST /files/copy` | 源 `Download` + 目标 `Upload` | **逐节点校验**（子树内任一节点无下载权限即整体失败）；同存储复用 `storage_path`，跨存储 `Get+Put`；新节点 `OwnerID=复制者`；配额原子预扣，失败回滚节点 |
| 移动 | `POST /files/move` | 源 `Delete + Download` | 防循环（目标不得为源自身/子目录）；跨存储先拷贝 blob、提交后异步删源（引用计数归零才删）；源需**同时**具备下载权限，防止"仅删除位"被用于把不可读内容移入自有空间 |
| 删除 | `POST /files/delete` | `Delete` | 软删节点 + 写 `sc_recycle` 快照（默认 30 天到期）；**不释放配额**；按子树逐节点入回收站 |
| 压缩 | `POST /files/zip` | 源逐节点 `Download` + 目标目录 `Upload` | `dstName` 必须是纯文件名（自动补 `.zip`，防路径逃逸）；边压缩边计算 SHA；配额预扣失败回滚对象与节点 |
| 解压 | `POST /files/unzip` | zip 文件 `Download` + 目标 `Upload` | 防 zip-slip（含 `..`/越界条目跳过）；按中央目录声明的解压总量**原子预扣配额**，中途失败按剩余量返还 |

## 内容寻址与去重

- 内容对象路径固定为 `blobs/<sha[:2]>/<sha>`（sha256 前两位分桶）；同一内容多节点共享同一 `storage_path`。
- 秒传与去重扫描依赖该规则；节点级 sha 唯一约束已在迁移 `000010` 移除（见 [data-model](../architecture/data-model.md#节点与存储)）。
- 物理删除 blob 之前必须通过引用计数（存活 + 软删节点 + 版本 + 回收站），见 [data-model](../architecture/data-model.md#数据一致性机制)。

## 配额规则（`sc_users.used_bytes`）

| 时机 | 变化 |
|---|---|
| 上传 Init（含秒传） | 原子预扣（条件 UPDATE，失败即拒绝） |
| 上传失败/Abort/哈希不符 | 成对返还 |
| 复制 / 压缩 / 解压 | 预扣；失败回滚 |
| 文本编辑 | 按新旧大小差值调整 |
| **删除（进回收站）** | **不变**（保留占用） |
| 彻底删除 / 回收站到期清理 | 按快照大小返还 |
| 病毒隔离（软删） | **返还**配额：同一事务内软删节点 + 退配额 + 写 `virus_quarantine` 安全日志（不写 `sc_recycle`） |

## 回收站

- 列表：`GET /trash`（`deleted_by` ∪ `owner_id`，即"我删的"与"别人删了我的"都能看到）；恢复：`POST /trash/restore`；彻底删除：`DELETE /trash/:id`；清空：`POST /trash/empty`。
  - 前端 `/trash` 页面目前只提供「还原 / 全部还原 / 清空」；单条彻底删除 `DELETE /trash/:id` 已有后端接口但页面未提供入口。
- **恢复**：**仅 owner 或 admin**（删除者不再有处置权——否则撤权后"删除者"仍可把内容写回他人目录，使撤权无法止损）；原路径被占用时自动改名为 `<name>_restored`；父目录链缺失会逐级重建；目录按前缀恢复整棵子树；完成后删除回收记录。
- **彻底删除（Purge）**：**仅 owner 或 admin**——删除者（共享空间里被 ACL 授予 `Delete` 的人）可以把文件删进自己的回收站并还原，但不能替属主决定永久销毁（那会同时从属主账上扣配额）。流程：单事务内「删回收记录 → 物理删节点 → 按快照退配额」→ 事务提交后才删 blob（引用计数归零才删，计数失败保守跳过）。`POST /trash/empty` 跳过非本人属主的条目并返回实际清理数。
- **到期清理**：由 scloud-scanner 的 recycle 扫描器执行，语义与 Purge 一致；节点用 `HardDelete`（物理删除），失败条目保留到下一轮重试。
- **保留期只看入回收站时写入的 `expire_at`**：入回收站时按设置 `RECYCLE_EXPIRE_DAYS`（默认 30）计算 `expire_at`；扫描器以 `expire_at <= now` 判定到期，**不读取** `SCANNER_RECYCLE_EXPIRE_DAYS` 决定清理范围（该键仅用于日志展示）。日常调整保留期改 `RECYCLE_EXPIRE_DAYS`。

## 版本控制（文本编辑历史）

| 项 | 说明 |
|---|---|
| 开关 | `versioning.enabled`（代码默认 **true**；设置 KV `VERSIONING_ENABLED` 的 schema 默认 false，首建库会种子写入 true；实际读取优先级为 KV → config） |
| 触发 | 文本编辑保存时：先存旧内容为新版本，再写新内容 |
| 白名单 | `versioning.whitelist_ext`（共 16 项：`md/txt/py/js/ts/go/json/yaml/xml/sql/sh/conf` + `swd/sxl/spt`） |
| 存储 | `.versions/<nodeID>/<sha256>`（写入节点所属存储后端） |
| 保留 | 每节点最多 `max_per_node`（默认 5）；过期 TTL 由扫描器的 `scanner.version_ttl_hours` 决定（0=不限），不在主进程配置 |
| 清理 | scloud-scanner 的 version 扫描器：TTL 过期 + 超出保留数裁剪；**只删版本记录**，对象删除交给 Blob GC（Blob GC 当前仅在 local 驱动下实现） |

> 版本回滚接口：`GET /files/versions`、`POST /files/versions/restore`；回滚鉴权要求 `PermUpload`，回滚改大小/SHA 后**不调整**用户配额。

## 保留文件 `.SCloud-Config`

任何深度路径段命中 `.SCloud-Config` 的删除/重命名/移动一律拒绝（403），用于保护桌面/目录配置对象。重命名与移动还会额外拒绝系统容器目录、个人主目录根 `/home/<user>` 与团队空间根目录。

## 已知注意点

- `Recent` 与收藏列表的语义是"本人可见文件"，不涉及共享空间聚合。
- 文本编辑与二进制编辑（`PUT /files/content`、`PUT /files/binary`）产生的配额差额记在**编辑者**名下（而非文件属主）。
- Zip 打包生成的对象路径为 `<nano>/<name>.zip`（不是内容寻址 blobs）；打包下载会过滤 `.` 开头的隐藏项。
- 目录级"逐节点权限"已覆盖复制/移动/压缩/打包下载，以及**分享创建与分享下载**（创建要求 `Share + Download`，下载以分享者身份逐节点校验）。
- 大目录 zip 打包上限 10000 条目（超出报错），见 [download-preview.md](download-preview.md)。
