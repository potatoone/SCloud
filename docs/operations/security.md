# 安全设计与加固

本篇是**清单式**总览：每项机制给出一行结论与代码位置，细节在各 feature 文档；未修复的已知缺口集中在 [known-issues.md](known-issues.md)。

## 安全机制清单（当前实现）

### 认证与会话

| 机制 | 结论 | 位置 |
|---|---|---|
| JWT | HS256；密钥只从 `SCLOUD_AUTH_JWT_SECRET` 注入（≥32B，配置文件值被忽略，启动强制校验） | `config/loader.go:64-66` |
| refresh token | 32B `crypto/rand`；Redis 主存 + DB 审计；httpOnly cookie（Web）/ `X-Refresh-Token`（App） | `service/auth_session.go` |
| 刷新轮转 | 每次刷新删旧建新；30s 宽限别名链（≤4 跳，要求 IP/UA 设备指纹一致）；同旧 token 重放 3 次吊销会话 | `service/auth_session.go` |
| OAuth 登录 | state 存 Redis + HttpOnly 临时 cookie 绑定发起浏览器，回调常量时间比对后清除（防登录 CSRF / 会话固定） | `auth_handler.go`、`service/auth_oauth.go` |
| 失败计数 | `cache.IncrWithTTL` 原子完成 INCR + 首次 EXPIRE，计数键必定带 TTL（防"永久锁定"） | `cache/redis.go`、`service/auth_lockout.go`、`service/share_service.go` |
| 凭证日志脱敏 | token/会话 ID 只记 sha256 前 12 位指纹 | `service/auth_session.go` |
| 密码 | bcrypt；强度 ≥8 位含大小写数字（注册/重置/CLI 共用） | `service/auth_password.go` |
| 账号枚举 | 登录失败统一文案；忘记密码在邮件启用后对"不存在/未绑邮箱"静默成功；`forgot-password` 有 per-账号 60s + per-IP 30/h 节流 | `service/auth_password_reset.go` |
| 注册边界 | 默认关闭；注册用户固定 `user`（不产生 admin）；初始管理员走引导/CLI | `service/auth_login.go` |

### 暴力破解与滥用

| 机制 | 结论 | 位置 |
|---|---|---|
| IP 限流 | 每 IP 令牌桶 **200** req/s（突发 **400**），16 分片；阈值可用 `http.rate_rps/rate_burst` 调整（代码默认已在 `config/defaults.go`） | `http/server.go` |
| **每用户限流** | 认证后按 userID 令牌桶 **100** req/s（突发 **200**）。IP 是共享维度，NAT/反代出口下数百用户共用一个 IP，只靠 IP 层会让少数人突发拖垮同出口所有人；该层保证"单用户突发只影响自己"。阈值 `http.user_rate_rps/user_rate_burst`，≤0 停用 | `http/server.go`、`router/routes.go` |
| 失败锁定 | **账号维度 5 次/15 分钟**、IP 维度 50 次/15 分钟：login(IP+用户)/unlock(IP+用户)/apppass(用户)/share-pass(token+IP)/pwdreset(用户)/pwdchange(用户)。IP 维度阈值放宽到 50（NAT 共享维度，低阈值等于把同出口所有账号锁死）。**账号维度锁定可被恶意触发**：知道用户名即可用 5 次错误密码锁该账号 15 分钟（锁定在密码校验前生效，正确密码也被拒）。补救通道：`POST /admin/users/:id/unlock`（管理员一键解锁，入安全审计），或开启 `auth.unlock_on_correct_password` 让正确密码自解锁（带节流） | `auth_service.go`、`admin_service.go` |
| 登录成功对失败计数的处理 | per-user 维度直接清（本人登录成功即证明不是爆破）；per-IP 维度**只衰减 1 次不清零** —— 清零会让"持任意有效账号者"循环「猜几次别人的密码 → 自己登录一次」把 IP 维度这道撞库兜底彻底绕开，从同一 IP 无限期喷洒。衰减把攻击成本提高约一倍（每 IP 限流已封顶请求预算， Sustained 猜测速率 = R×delta/(delta+1)，delta=1 时猜测只占一半预算） | `auth_service.go`（`decayIPLoginFailures`）、`cache.DecayCounter` |
| 单 IP 每小时登录尝试上限（可选） | `auth.login_ip_hourly_cap`（默认 0=关闭）：成功+失败都计入、**成功也不重置**，只增不减，给"单 IP 总猜测量"设天花板。放在 bcrypt 之前，超限直接 429（省一次 bcrypt + DB 查询）。需按出口并发用户数估算，NAT 下过小会误伤 | `auth_service.go`（`allowLoginAttempt`） |
| fail-open | Redis 读取故障时锁定检查放行（可用性取舍），读取故障记 Warn 以便排障；主进程启动强依赖 Redis，风险主要是运行期抖动 | `auth_service.go`、`share_service.go` |

### 授权

| 机制 | 结论 | 位置 |
|---|---|---|
| 权限位 | Read1/Write2/Delete4/Share8/Upload16/Download32；默认拒绝 | `permission_service.go:33-40` |
| ACL | 挂目录、子节点继承最近祖先、可就近收窄；admin / 节点 owner / **最近 ACL 祖先的属主**短路 | `permission_service.go:118-270` |
| 缓存与失效 | 权限缓存 5min；ACL 变更/目录操作/组成员变更均主动失效 | `permission_service.go:426-566` |
| 逐节点校验 | 复制/移动/打包对子树逐节点校验 `Download`；**分享下载以"分享者身份"校验**（目标节点 + 子树），不再例外 | `operation_service.go`、`download_service.go` |
| 变更与还原 | Move 需 `Delete+Download`；创建分享需 `Share+Download`；回收站还原仅 owner/admin；收藏列表按当前权限过滤 | `operation_service.go`、`share_service.go`、`recycle_service.go`、`favorite_service.go` |
| 管理端 | `/api/v1/admin` 整组 `RequireAuth+RequireAdmin`；读 DB 实时角色；错误统一 `RespondError` 收口 | `router/routes.go`、`admin_handler.go` |

### 内容与路径

| 机制 | 结论 | 位置 |
|---|---|---|
| 路径穿越 | 统一 `pkg/path` 规范化 + SafeJoin；存储层 `filepath.Rel` 校验；解压 zip-slip 防护 | `pkg/path/normalize_test.go` |
| 上传完整性 | Complete 流式重算 sha256 与声明比对，并 Stat 校验实际字节数，不符即清理对象/分片并退配额 | `upload_service.go`（Complete） |
| 秒传越权 | 跨用户命中需对命中节点同时具备 `Read + Download` 权限，否则回退普通上传；秒传成功同样投递扫描/缩略图/转码任务 | `upload_service.go`（`canInstantReuse`、`Init`） |
| 引用计数 | 删 blob 前 Unscoped 节点+版本+回收站计数按 `(storage_id, storage_path)` 归零校验 | `recycle_repo.go` |
| 媒体票据 | HMAC 绑定 userID+path+exp（2h），常量时间比较，票据仍过账号状态守卫；**签发时先校验 PermRead** | `media_ticket.go:36-87`、`auth_handler.go` |
| 协作会话撤销 | 票据 TTL 15min；ACL 降权/撤权与账号级吊销写 `scloud:office:revoke:<uid>`（TTL 15min），office 每 5s 轮询并关闭该用户连接（4403）且拒绝重连；无 Redis 时主后端用进程内 map 兜底（单实例） | `handler/office_handler.go`、`service/permission_service.go`、`office/src/revoke.ts` |
| Redis 故障降级 | 锁定计数、权限缓存、媒体票据黑名单 fail-open（记 Warn）；`/health` 与已登录请求不依赖 Redis；登录在会话写入失败时降级为「只发 access token、无 refresh token」，不返回 500 | `service/auth_login.go`、`service/auth_lockout.go`、`scripts/verify/verify-redis-outage.mjs` |
| 存储出站 | S3/WebDAV 地址做协议 + host 校验、云元数据地址硬拒绝；WebDAV 远端 `href` 只取路径（禁跨 host）；local root 拒绝文件系统根/系统目录 | `storage/manager.go`、`storage/webdav_proxy/webdav.go`、`storage/local/local.go` |
| 敏感凭证 | 存储后端凭证/OAuth secret AES-GCM 加密落库（密钥 `SCLOUD_STORAGE_MASTER_KEY`）；解密失败记 Warn 不再静默降级 | `storage/manager.go` |
| 病毒扫描 | ClamAV INSTREAM；命中隔离 + 引用计数保护 + 安全日志 + 邮件 | `tasks/tasks/virus_scan_task.go` |
| 媒体任务 | 抽帧/渲染/转码复制到临时目录的整文件写入有 2 GiB 上限（超限跳过重试） | `tasks/tasks/thumbnail_task.go`、`transcode_task.go` |

### Web 层

| 机制 | 结论 | 位置 |
|---|---|---|
| 错误收口 | `RespondError` 唯一出口；内部错误只写日志、对外通用文案 | `http/response/respond.go:19-37` |
| 安全响应头 | nosniff / X-Frame-Options / Referrer-Policy；HSTS 仅 HTTPS | `http/server.go`（`securityHeaders` 中间件） |
| CSP | **两处都下发**：前端 `index.html` 的 `{{CSP}}` 由 `vite.config.ts` 构建期注入（`connect-src` 随公开 URL 与 office 端点动态生成）；后端 `http/server.go` 亦返回 CSP 响应头（`buildCSPDirective`），并默认含 `frame-ancestors 'self'`（可由 `SCLOUD_CSP_FRAME_ANCESTORS` 覆盖）。meta CSP 不支持 `frame-ancestors`，静态 SPA 由反代单独提供时仍需反代注入（见部署清单第 9 条） | `frontend/vite.config.ts`、`http/server.go` |
| CORS | Origin 白名单精确匹配（空列表时取 PublicURL）；带凭据；不匹配 403 | `http/server.go`（CORS 中间件） |
| 请求日志 | 只记 path 不含 query（票据/密码不落日志） | `http/server.go`（Logger 中间件） |
| 请求体上限 | 全局限流后紧跟 MaxBody（默认值见 `http.max_request_body`），`/dav` 豁免（PUT 大文件由 WebDAV 自行限制） | `http/server.go` |
| 应用密码作用域 | `scope` / `read_only` 由 `EnforceAppPasswordScope` 与 WebDAV 中间件拦截；`path_prefix` 由认证中间件写入 context、`PermissionService` 四个入口统一强制（REST / WebDAV / 列表 / 打包同一判定点）；`expires_at` 在签发、遍历校验、缓存命中三处强制。应用密码会话不参与 refresh 轮转，凭证按 ID 每请求回查，撤销即时生效 | `service/path_scope.go`、`service/permission_service.go`、`service/auth_app_password.go`、`middleware` |
| 管理面凭证边界 | `admin` 组额外挂 `RequireRealUser()`：**应用密码会话访问 `/admin/*` 一律 403** | `router/routes.go` |
| 媒体票据吊销 | 票据为 `<exp>.<userID>.<hmacHex>` 三段式、**不含 jti**；吊销按 `sha256(整票)` 黑名单或 `ticket:revoke:all:<userID>` 标记，Redis 异常时 fail-open（非"立即失效"）；业务码 1004 即"票据已被吊销"。`jti` 是 access token 的属性，不要混用 | `service/media_ticket.go` |
| cookie | refresh / OAuth state / 分享 session 均 httpOnly + SameSite=Lax + 按 PublicURL 置 Secure | `auth_handler.go` |
| 缓存语义 | 鉴权缩略图 `Cache-Control: private`（不进共享缓存/CDN） | `http/handler/preview_handler.go` |
| XSS | 用户数据一律 DOM API/textContent；壁纸 URL 形态白名单；自定义应用 URL 服务端限 http(s) | 前端约定、`bing_wallpaper_handler.go` |
| daemon API | 共享 token 恒时比较；未配置 token 仅放行 loopback；**默认只监听 `127.0.0.1:809x`**；indexer 未配 token 时拒绝全库枚举 | `pkg/daemonauth/daemonauth.go`、`indexer/search_handler.go` |

## 部署加固清单（必须项）

1. **HTTPS**：`http.public_url` 用 https；反代终结 TLS 或配置 `tls.cert_file/key_file`。明文 HTTP 下 refresh token / 应用密码 / Bearer 均可被截获。
2. **密钥**：`SCLOUD_AUTH_JWT_SECRET`（≥32B）、`SCLOUD_STORAGE_MASTER_KEY` 与 `SCLOUD_OFFICE_SECRET`（配置时须 ≥32B，启动强制校验）仅经环境变量注入；本地实例放在 `local-dev/secrets/{backend,office}.env`（整个 `local-dev/` 已被 `.gitignore` 覆盖），**不得入库或外发**；MasterKey 丢失 = 加密凭证不可解。
3. **注册**：保持 `auth.enable_register: false`；管理员走 `create-admin` / bootstrap（bootstrap 密码同样强制强度策略）。
4. **Redis**：设置密码、不对外暴露；主进程与其同内网。
5. **守护进程**：默认只监听 `127.0.0.1:809x`；跨机部署需显式配置监听地址并设置 `SCLOUD_DAEMON_TOKEN`（两侧一致）。启用 indexer 时，管理员全库搜索依赖该 token（未配置时 indexer 拒绝 `ownerId<=0` 的检索）。
6. **反代**：`trust_proxy: true` + `SCLOUD_TRUSTED_PROXIES` 指定真实反代网段（否则 IP 失真影响限流与锁定）。
7. **备份**：数据库 + 存储目录 + 密钥（含 MasterKey 单独保管），并演练恢复。
8. **前端产物**：从源码构建 `dist/`，不要分发来历不明的构建产物（mock 开关与演示账号可能被编入）。
9. **反代 CSP**：后端 API 已默认下发 `frame-ancestors 'self'`（可用 `SCLOUD_CSP_FRAME_ANCESTORS` 收紧/放宽）；若静态 SPA 由反代/静态服务单独提供而非经后端，请在反代同样注入 `Content-Security-Policy: frame-ancestors 'self'`，否则登录页/桌面仍可被外站 iframe 嵌套（点击劫持）。
10. **本地开发依赖**：`local-dev/runtime/` 下的 PostgreSQL 使用 `trust` 认证且 DSN 无口令（仅监听本机），仅供本地开发；生产必须使用独立实例 + 口令 + 最小权限账号。

## 已知取舍与风险

集中在 [known-issues.md](known-issues.md)，按影响排序的要点：

- ~~病毒隔离不退配额~~（已修复：隔离时即时返还 `used_bytes` 并写 `virus_quarantine` 安全日志；隔离副本仍不进回收站，按保留期由 Blob GC 清理）
- ~~登录成功清零 per-IP 锁定计数~~（已修复：改为**只衰减 1 次**，见上文「登录成功对失败计数的处理」）
- 移动端 `main`/`debug` 变体仍允许明文 HTTP（release 变体已收紧；仅限可信内网调试）
- indexer `/search` 在配置了 daemon token 的部署中，token 持有者仍可传 `ownerId=0` 做全库检索（daemon 信任模型）

> 2026-09-28 安全加固批次（越权 / 凭据 / 暴露面）的逐项记录见 [CHANGELOG.md](../CHANGELOG.md)。

修复合入节奏与历史记录见 [CHANGELOG.md](../CHANGELOG.md)。
