# 认证与会话

领域代码：`internal/service/auth_service.go`、`internal/http/handler/auth_handler.go`、`internal/http/middleware/auth.go`。

## 账号模型

| 项 | 规则 |
|---|---|
| 角色 | `admin`（全权限）/ `user` |
| 状态 | `status=1` 正常 / `0` 禁用（禁用后登录、刷新、票据、预览均在守卫处拒绝） |
| 用户名 | 字母/数字/下划线/连字符，3–64 位；保留名 `home/shared/trash/admin` |
| 密码强度 | ≥8 位且含大写、小写、数字（注册、重置密码、`create-admin`、**bootstrap 初始管理员**共用同一策略） |
| 配额 | `sc_users.quota_bytes`（0=不限）；自助注册用户默认 10 GiB（`auth.default_user_quota`） |

### 注册与初始管理员

- `auth.enable_register` 默认 `false`；关闭时注册接口直接 403。
- **注册用户角色固定为 `user`，不产生管理员**。
- 初始管理员创建方式：`scloud create-admin`（推荐）或 `SCLOUD_BOOTSTRAP_PASSWORD` 首次启动引导（密码同样强制强度，不合格则跳过创建并记日志）；空库且未配置引导密码时启动日志给出指引。

## 双 Token 机制

| token | 用途 | 载体 | 算法/长度 | TTL（默认） | 存储 |
|---|---|---|---|---|---|
| access | API 鉴权 | `Authorization: Bearer` | JWT HS256，claims `{sub, role, iat, exp}` | 15m（`auth.access_ttl`） | 无状态 |
| refresh | 续期 | httpOnly cookie `refresh_token`（Web）/ `X-Refresh-Token`（App） | 32B `crypto/rand` → base64url | 168h（`auth.refresh_ttl`） | Redis 主存 + `sc_sessions` 审计 |

cookie 属性：`Path=/`、`HttpOnly`、`SameSite=Lax`、`Secure` 仅当 `http.public_url` 以 `https` 开头。

### 刷新（轮转 + 重放防护）

```
POST /auth/refresh
  提取顺序: cookie(Web) → X-Refresh-Token 头(App) → 请求体 refreshToken(兜底)
  ├─ 校验会话存在且未过期（Redis）
  ├─ 创建新会话（新 token）→ 写轮转别名 → 删除旧会话
  ├─ 签发新 access token
  └─ 仅当 token 经非 cookie 通道出示时，响应体返回新 refreshToken
```

- **轮转宽限**：旧 token 删除后 30s 内仍可通过别名换取新 token（多标签页并发刷新幂等）；别名链最多回溯 4 跳；**复用要求 IP/UA 设备指纹与创建会话时一致**，否则拒绝并记日志（防被盗旧 token 在窗口内换新）。
- **重放吊销**：同一旧 token 在 15 分钟内被重复使用达 3 次 → 判定泄露，吊销当前会话（Redis + DB），日志只记录 token 指纹（sha256 前 12 位）。
- **App 通道**：登录/注册响应体对"请求无 `Origin` 头"的客户端额外返回 `refreshToken`；浏览器仍走 httpOnly cookie（避免长期凭证进入页面脚本可达范围）。刷新接口同理按来源决定是否回传。

### 登录 / 登出

- 登录失败对外统一 `用户名或密码错误`（不区分账号不存在）；账号禁用单独返回。每次失败写 `sc_security_logs`。
- 登出按与刷新相同的三通道提取 token 并吊销（Redis + DB），同时清除 cookie；App 登出会携带 `X-Refresh-Token`。

## 限流与失败锁定

限流分两层：每 IP 令牌桶 **200 req/s（突发 400）** 与每用户 **100 req/s（突发 200）**，超限 429（`internal/http/server.go` 与 `router/routes.go` 的用户级中间件）。

业务层失败锁定**按维度分别计数**（`authFailLockTTL` = 15 分钟，计数键 `scloud:ratelimit:<scope>:<key>`，经 `cache.IncrWithTTL` **原子完成 INCR + 首次 EXPIRE**，避免异常时永久锁定）：

- **账号维度 5 次**（`maxAuthFailAttempts`）——锁定该账号；
- **来源 IP 维度 50 次**（`MaxAuthFailAttemptsIP`）——有意放宽：企业 NAT/校园网/办公出口大量用户共用同一出口 IP，若 IP 也用 5 次，任意人对不存在的用户名试 5 次即可让整个出口的所有账号被连坐锁定。

| 场景 | scope | 计数 key | 触发点 |
|---|---|---|---|
| 登录 | `login` | `ip:<ip>` 与 `user:<username>` | 登录前检查；校验失败累加 |
| 锁屏 PIN 解锁 | `unlock` | `<ip>` 与 `user:<userID>` | `/auth/unlock` 比对 PIN 前 |
| 应用密码（WebDAV Basic） | `apppass` | 用户名 | Basic 校验前 |
| 分享密码 | `share-pass` | `<token>:<clientIP>` | `/s/:token/verify` 与 list/download **共用同一计数** |
| 密码重置验证码 | `pwdreset` | 用户名 | 校验验证码前 |
| 自助修改密码 | `pwdchange` | `user:<userID>` | `POST /user/password` 比对原密码前 |

> **fail-open 说明**：锁定检查在 Redis 不可用/异常时直接放行（可用性取舍；主进程启动强依赖 Redis，因此该风险主要是运行期抖动），读取故障会记 Warn 便于排障。见 [known-issues](../operations/known-issues.md)。

## OAuth / OIDC 登录

- 适配器统一接口（授权链接 / code 换 token / 拉取用户信息），支持 GitHub/Google/标准 OIDC，由 `oauth.providers[].enabled` 启用。
- 登录 state：16B 随机值存 Redis（5 分钟、一次性消费），**同时种入 HttpOnly `oauth_state` cookie（300s）绑定发起浏览器**；回调需 cookie 与 query state 常量时间比对一致后清除，防登录 CSRF / 会话固定。
- **绑定第三方身份（两阶段）**：发起阶段返回授权链接（state 值绑定当前 userID，10 分钟）；完成阶段校验 state 属主后先删后用。
- 首次 OAuth 登录自动建号受 `org_sync.auto_create_user` 控制（默认 false，拒绝未注册用户并返回 `1008`）。
- **前端接入现状**：`lib/api/oauth.ts` 已封装全部接口，`/oauth/success` 与 `/oauth/error` 结果页已注册；但登录锁屏页尚未渲染第三方登录按钮，个人资料页也尚未提供 OAuth 绑定/解绑 UI。

## 应用密码（WebDAV）

- 生成：24B 随机 → 32 字符明文**仅返回一次**，库中存 bcrypt；可单独撤销（撤销校验归属）。
- 校验缓存：key = `scloud:apppass:<userID>:HMAC-SHA256(JWTSecret, password)`，成功 10 分钟 / 失败 1 分钟；命中失败缓存仍计入锁定计数；密码变更/重置后按前缀清缓存。
- 失败按用户名锁定（5 次 / 15 分钟）。WebDAV 接入细节见 [webdav.md](webdav.md)。

## 锁屏 PIN

- 设置：`POST /auth/lock-pin`，bcrypt 哈希写入设置 KV `LOCKSCREEN_PIN`；已设置时需提供旧 PIN。
- 解锁：`POST /auth/unlock` 校验 PIN 后签发新 access token（失败按 IP + 用户双维度锁定）。
- 语义：**系统级单 PIN**（KV 单键，无用户维度）——任一用户设置后，其他用户解锁需使用同一 PIN。多用户场景请评估是否符合预期。
- 状态查询：`GET /auth/lock-pin/status` 仅返回 `hasPin`；`/settings/public` 不包含该键。
- 已知注意点：`LOCKSCREEN_PIN`（PIN 的 bcrypt 哈希）已标记为敏感设置项：`GET /admin/system/settings` 下发时掩码为 `********`，设置页以密码框渲染，保存时保持占位符不会覆盖原哈希；PIN 本身不再可经管理接口读取。

## 忘记 / 重置密码

```
POST /auth/forgot-password { username }
  ├─ 邮件服务未启用 → 统一返回"未启用邮箱服务,请联系管理员"(与账号是否存在无关)
  └─ 已启用 → 6 位验证码存 Redis(10 分钟)并发往绑定邮箱;
             "用户不存在/未绑邮箱/发送失败"一律静默返回成功(防账号枚举)

POST /auth/reset-password { username, code, newPassword }
  ├─ 失败 5 次锁定 15 分钟(scope=pwdreset)
  ├─ 常量时间比较验证码;成功后一次性删除
  ├─ 校验新密码强度 → bcrypt 更新
  └─ 吊销该用户全部会话 + 清空应用密码校验缓存
```

> 注意点：`forgot-password` 已有发送节流：同一账号 60 秒一次 + 同一 IP 每小时 30 次（`auth_password_reset.go`）。前端当前尚未在锁屏/登录页暴露"忘记密码"入口（旧 `pages/login.ts` 未被路由引用）。

## 关键接口

| 接口 | 说明 |
|---|---|
| `POST /auth/login`、`POST /auth/register`、`POST /auth/refresh`、`POST /auth/logout` | 会话主链路 |
| `GET /auth/me`、`GET /auth/session-check` | 当前用户 / 会话有效性（页面刷新恢复） |
| `POST /auth/unlock`、`POST /auth/lock-pin`、`GET /auth/lock-pin/status` | 锁屏 PIN |
| `POST /auth/forgot-password`、`POST /auth/reset-password` | 密码找回 |
| `POST /admin/users/:id/unlock` | 管理员解除账号登录失败锁定（非重置密码） |
| `GET/PATCH /user/profile`、`POST /user/password` | 个人资料（昵称/邮箱/头像）与自助改密 |
| `GET/POST/DELETE /auth/app-passwords[...]` | 应用密码（WebDAV） |
| `GET /auth/oauth/providers`、`GET /auth/oauth/:provider(/callback)`、`POST /auth/oauth/bind`、`DELETE /auth/oauth/bind/:id`、`GET /auth/oauth/identities` | OAuth 登录与绑定 |
| `GET /files/media-ticket` | 媒体票据签发（见 [download-preview.md](download-preview.md)） |

字段与响应示例以 `backend/api/openapi.yaml` 为准。
