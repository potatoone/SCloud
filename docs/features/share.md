# 外链分享

领域代码：`internal/service/share_service.go`、`internal/service/download_service.go`；handler：`share_handler.go`。

## 设计前提：链接独立于权限体系

分享链接是**独立凭证**：创建时校验一次 `Share` 权限，此后不再回头看 ACL。
用户改目录权限、把人移出组、调岗，**都不会让已发出的链接失效**。

- 为什么这样设计：通行证跟着门禁走，会让外部协作随时中断（对方正在下载或演示时突然
  403）。链接承诺的是"token 有效、未过期、密码正确即放行"。
- 代价：**链接管理成为唯一的失效手段**。因此两项配套能力缺一不可 ——
  - `remark`（备注）**必填**：没有备注的列表只剩文件名与过期时间，用户无从判断
    "这条链接给谁、为何发"，最终只能全撤或都不撤；
  - 列表多条件筛选：按备注/路径检索、按日期与状态收窄，否则链接越多越不可管。
- 用户预期提示：**撤销权限 ≠ 链接失效**。要让链接失效只有一个办法 —— 删掉该分享。

## 创建与管理

| 接口 | 说明 |
|---|---|
| `POST /shares` | 创建分享：`path` + **必填 `remark`（1-100 字符）** + 可选 `password` / `expireAt` / `maxDownloads`；需对目标具备 `Share + Download` 权限（目录可分享） |
| `GET /shares` | 我创建的分享列表；支持 `keyword`（备注/路径）/ `status` / `hasPassword` / `from` / `to` 筛选 |
| `PATCH /shares/:id` | 更新备注/密码/过期时间/次数上限；**仅修改密码（`password` 非 null）时吊销既有 verify session** |
| `DELETE /shares/:id` | 删除分享；同时吊销该分享的全部 verify session |
| `GET /admin/shares` | **管理员**：全站分享列表，额外支持按 `owner`（用户名）/ `ownerId` 筛选 |

- token：32B `crypto/rand` → base64url。注意两种链接不同：
  - **API 基址**（接口返回的 `url` 字段）：`PublicURL + /api/v1/s/<token>`，供脚本/客户端调用；
  - **页面链接**（用户实际复制分享的）：`PublicURL + /share/<token>`，前端路由直接渲染分享页。
- 密码以 bcrypt 存储；`hasPassword` 只回布尔值。
- 备注长度上限 100 为**字符数**（非字节，中文友好），三处必须同改：`request` 层 binding、
  `share_service.maxShareRemarkLen`、`000013_share_remark` 的列宽。
- 备注不可清空：`PATCH` 只允许"缺失 = 不修改"，传空串返回 400。

### 筛选语义

- `status` 三值**互斥且并集为全集**：`active`（未过期且次数未用尽）/ `expired`（已过期）/
  `exhausted`（未过期但次数已用尽）。
- 非法筛选值（未知 `status`、`from > to`）一律 **400**，不静默忽略 —— 静默忽略会让调用者
  以为筛选生效，实际拿到未筛选的全量列表，在"排查还有哪些链接在生效"时等于给出错误结论。
- 时间参数与安全日志页同一约定：纯日期按 UTC 日解释，`to` 自动含当天。
- `keyword` 同时匹配 `remark` 与分享节点路径；节点已被删除的"僵尸分享"同样能被检索到
  （`LEFT JOIN sc_nodes`），否则管理员无从发现并清理它。

### 管理端全站分享

查看"谁把什么文件分享出去了、还有哪些链接在生效"是高度敏感的操作，因此路由挂在
`admin` 组（`RequireAuth` + `RequireAdmin`）。

- **查询不写安全日志**：只读且高频，逐次落库会把日志淹没在噪声里，反而让真正需要被
  发现的授权变更难以检索。
- **`DELETE /admin/shares/:id` 可撤销任意分享**（token 立即失效 + 吊销 verify session）——
  这是管理员对"敏感文件被对外分享"的唯一处置手段；若只能看不能撤，全站视图就失去了意义。
- `owner` 指定的用户名不存在时返回**空列表**而非报错 —— 报错会让该接口变成一个可逐个
  探测用户名是否存在的枚举器。

## 公开访问流程

```
GET  /s/:token                → 分享信息(名称/是否目录/是否需密码/过期时间),不校验密码
POST /s/:token/verify {password}
      ├─ 无密码分享 → 直接成功(空 session)
      ├─ 有密码 → 失败 5 次 / 15 分钟锁定(L1,scope=share-pass, key=<token>:<clientIP>)
      │            另有 L2 全局兜底:同一 token 不区分 IP 累计失败 100 次 / 15 分钟也锁定
      │            (分布式换 IP 撞库由 L2 兜住,阈值高到不会误伤共用出口的正常用户)
      └─ 成功 → 生成 session(Redis scloud:share:session:<session>, TTL 30min)
               并下发 httpOnly cookie scloud_sp_<token>(Path=/s/, SameSite=Lax, Secure 取决于 PublicURL)
GET  /s/:token/list?path=     → 目录浏览(需 cookie session)
GET  /s/:token/download?path=&as=  → 下载(需 cookie session)
```

- **凭证只认 verify cookie**：`?password=` 查询参数通道已移除（避免密码进日志/Referer，并确保爆破面收敛在 `/verify`）。cookie 缺失/失效时 handler 返回空凭证（提示需要密码，引导重新 `/verify`），该路径不计入失败；直接向服务层 `VerifyAndGet` 传入裸密码的路径会走密码比对并与 `/verify` 共用同一失败锁定计数。
- **团队空间边界**：团队空间内节点禁止普通成员对外创建分享（admin 与空间属主除外）。

## 次数与过期

- 下载次数用条件 UPDATE 原子占用：`UPDATE … SET downloads=downloads+1 WHERE max_downloads IS NULL OR downloads<max_downloads`，按 `RowsAffected` 判定；**先占名额再开始流式输出**（防并发击穿）。
- 过期：访问信息/浏览/下载任一环节检查 `expire_at`，过期返回 `3003`（HTTP 410）。

## 目录分享与路径安全

- 浏览与下载都要求目标路径位于分享根子树内（路径规范化后前缀校验），防 `../` 与绝对路径逃逸。
- 目录列表面向匿名访客：内部以**分享者身份**执行 `FileService.List`，但返回项的 `perms` 已被**遮蔽为只读掩码**（`Read|Download`），不会把分享者本人的权限掩码（63）泄露给访客。

## 下载通道细节

- 单文件：流式输出（支持 Range）。
- 目录/`as=zip`：流式打包（不落盘），条目上限 10000。
- **权限边界**：分享下载以**分享者身份**（`userID = share.OwnerID`）对目标节点与整棵子树逐节点校验 `Download`，被更近 ACL 收窄的子树不会再经分享暴露。
- 分享下载错误经脱敏处理（内部错误不向匿名访问者暴露细节）。

## 审计

**关键操作写安全日志**（只记改变系统状态的动作，与 ACL 只记 `acl_grant`/`acl_revoke` 同一取舍）：

| action | 触发 | resource / detail |
|---|---|---|
| `share_create` | 创建分享 | resource = 被分享路径；detail = `shareId=<id> remark=<备注>` |
| `share_update` | 修改备注/密码/有效期/限额 | resource = 被分享路径；detail = `shareId=<id> fields=remark,password,…` |
| `share_revoke` | 分享者本人取消 | resource = 被分享路径；detail = `shareId=<id>` |
| `share_admin_revoke` | 管理员取消他人分享 | resource = 被分享路径；detail = `shareId=<id> ownerId=<id>` |

- 刻意**不记录列表查询**：只读且高频，逐次落库会把安全日志淹没在噪声里。
- 刻意**不记录 token 原文**：token 是访问凭证，落库等于把凭证写进日志表 —— 用 `shareId` 关联即可定位。
- 写入尽力而为：失败只告警，不回滚已生效的业务操作（与 `ACLHandler.auditACL` 同策略）。
- 每次成功占用下载名额写 `sc_share_visits`（share_id / ip / ua / visited_at），默认保留 90 天（`SHARE_VISIT_RETENTION_DAYS`，由 cleanup 任务清理）。
- 分享密码错误、过期等事件按通用安全日志路径记录。

## 已知注意点

- 访客侧目录列表的 `perms` 已被**遮蔽**为只读掩码（`PermRead|PermDownload` = 33），不会暴露分享者的完整权限位。
- ~~创建分享未校验"整棵子树可下载"（权限收窄场景可能被分享暴露，见 [permissions.md](permissions.md#已知注意点)）~~（2026-09-28 已修复）：创建要求 `Share + Download`，且分享下载以**分享者身份**对目标与子树逐节点校验 `Download` —— 被更近 ACL 收窄的子树不会再经分享暴露。
- `max_downloads` 为 0 或未设置时视为不限；达到上限后返回 `3004`（HTTP 410）。服务端会把 0 **归一化为 NULL**（否则 `downloads(0) >= max_downloads(0)` 会让首次下载即报"次数已用尽"）。
