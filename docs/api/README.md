# API 约定

机器可读规范：**`backend/api/openapi.yaml`**（OpenAPI 3）。本文描述跨端点的一致性约定；端点明细以规范文件与代码为准。

## 基础

| 项 | 约定 |
|---|---|
| Base URL | `/api/v1`（前端经同源代理；跨域需 `http.allowed_origins` 白名单） |
| 内容类型 | `application/json`（上传分片为 multipart） |
| 鉴权 | 业务 API 只认 `Authorization: Bearer <accessToken>`；httpOnly cookie 仅承载 refresh token（用于 `/auth/refresh`、`/auth/logout`），前端另有 `X-Refresh-Token` 头供原生客户端使用（见 [auth.md](../features/auth.md)） |
| 管理端点 | `/api/v1/admin/*`，要求 `role=admin`；另需 `RequireRealUser()`——**应用密码会话一律 403**（管理面不向挂载/同步用的长期凭证开放） |
| 限流 | 两层令牌桶：每 IP `http.rate_rps`（默认 200，突发 400）做粗粒度兜底，每用户 `http.user_rate_rps`（默认 100，突发 200）挂在 authed/admin 组做公平性边界；超限 HTTP 429 |
| 健康检查 | `GET /health`（公开；含 `daemons` 字段）。关键 daemon（scanner / indexer / stats）**已启用却离线**时返回 **HTTP 503** + `status="degraded"` + `unhealthy[]`；未启用的 daemon 不计入 |

## 统一响应体

```json
{ "code": 0, "message": "ok", "data": { } }
```

- `code = 0` 成功，`data` 为业务数据；`code ≠ 0` 失败，`message` 为可直接展示的文案。
- 列表类响应：`data = { items: [...], total: number }`；分页参数 `page`（1 起）、`pageSize`（默认 50，多数上限 500）；排序 `sort` + `dir`。少数端点（如 `GET /files/tree`）只返回 `items`，无 `total`。
- 文件内容/下载/预览为**流式响应**（不是 JSON 信封）。
- 错误时 HTTP 状态码按错误码映射（见下表）；前端 `ApiError` 同时携带业务码与 httpStatus。

## 错误码表（`internal/http/response/error.go`）

### 1xxx 认证

| 码 | 含义 | HTTP |
|---|---|---|
| 1001 | 未登录 | 401 |
| 1002 | token 已过期 | 401 |
| 1003 | 账号已禁用 | 401 |
| 1004 | token/票据已被吊销（如媒体票据被撤销） | 401 |
| 1005 | 用户名或密码错误 | 401 |
| 1006 | OAuth code 换 token 失败 | 401 |
| 1007 | OAuth 用户信息获取失败 | 401 |
| 1008 | OAuth 用户未注册且不允许自动建号 | 403 |
| 1009 | 该第三方身份已绑定其他用户 | 409 |
| 1010 | 组织同步失败（连接 IdP/LDAP 出错） | 502 |
| 1011 | 组织同步进行中，请勿重复触发 | 409 |
| 1012 | OAuth state 校验失败（原 1005，与「用户名或密码错误」冲突后迁到此值） | 401 |
| 1013 | 账号已冻结（软删除，可恢复） | 401 |
| 1014 | 清理任务进行中，请勿重复触发 | 409 |

> 1004 与 1005 曾互换：旧文档把 1004 记为「用户名或密码错误」，但该码现用于「票据已被吊销」，账号密码错误是 1005。

### 2xxx 权限

| 码 | 含义 | HTTP |
|---|---|---|
| 2001 | 无操作权限 | 403 |
| 2002 | 存储配额不足 | 403 |
| 2003 | 分享需密码 | 403 |
| 2004 | 分享密码错误 | 403 |

### 3xxx 资源

| 码 | 含义 | HTTP |
|---|---|---|
| 3001 | 文件/目录不存在 | 404 |
| 3002 | 同名已存在 | 409 |
| 3003 | 分享已过期 | 410 |
| 3004 | 分享下载次数已用尽 | 410 |
| 3005 | 文件已被修改（编辑冲突） | 409 |

### 4xxx 参数

| 码 | 含义 | HTTP |
|---|---|---|
| 4001 | 参数缺失 | 400 |
| 4002 | 参数格式错误 | 400 |
| 4003 | 文件过大 | 400 |
| 4004 | 非文本文件不可编辑 | 400 |
| 4005 | 频率限制 / 失败锁定（鉴权爆破、分享密码爆破等），客户端应据此退避 | 429 |
| 4006 | 覆盖写缺少乐观锁基准（`baseUpdatedAt` / `If-Match`），前端需先取元信息 | 400 |
| 4290 | 请求过于频繁（每 IP / 每用户令牌桶限流，由全局中间件在进入 handler 前产生） | 429 |
| 5030 | daemon / indexer 未配置（管理后台代理入口） | 503 |
| 5031 | daemon 不可达或上游返回非 2xx（管理后台代理入口） | 502 |

### 5xxx 服务端

| 码 | 含义 | HTTP |
|---|---|---|
| 5001 | 存储写入失败 | 500 |
| 5002 | hash 校验失败 | 500 |
| 5003 | 数据库错误 | 500 |
| 5010 | 维护能力未装配（端点存在但依赖未注入） | 501 |
| 5021 | 协作服务（office）未部署/未配置 | 503 |
| 5022 | office 内部调用鉴权失败 | 401 |

> 代理类端点（`/admin/{scanner,stats-daemon,indexer}/*`）在 daemon 不可用/出错时返回 HTTP 502：状态查询保持 `code=0`（`data.online=false` + `data.error` 归因），触发类返回非 0 业务码。
>
> 限流中间件（每 IP / 每用户令牌桶）超限时返回 `HTTP 429` + `{"code":4290,"message":"..."}`：4290 已登记为 `ErrCodeRateLimited` 并走统一错误出口 `RespondError`，响应无 `data` 字段（`Fail` 的 `omitempty` 语义）；业务码 4005 表示登录/分享密码的失败锁定，由 service 判定。

## 端点概览

| 分组 | 端点（节选） | 文档 |
|---|---|---|
| 认证 | `POST /auth/login|register|refresh|logout|forgot-password|reset-password|unlock|lock-pin`、`GET /auth/me`、`GET /auth/session-check`、应用密码与 OAuth 系列 | [features/auth](../features/auth.md) |
| 文件 | `GET /files`、`GET /files/tree|meta|properties|recent|download`；写操作全部为 **POST**：`POST /files/mkdir|rename|copy|move|delete|zip|unzip` | [features/files](../features/files.md) |
| 版本历史 | `GET /files/versions?nodeId=`、`POST /files/versions/restore`（`{versionId}`） | [features/files](../features/files.md) |
| 上传 | `POST /upload/init|chunk|complete|abort`、`GET /upload/status` | [features/upload](../features/upload.md) |
| 下载与预览 | `GET /files/media-ticket`、`GET /preview?path=&ticket=`、`GET /thumbnail`、`GET/PUT /files/content`、`PUT /files/binary` | [features/download-preview](../features/download-preview.md) |
| Office 协作 | `POST /files/collab-session`、`GET|PUT /internal/office/snapshot`、`GET /internal/office/revocations`（内部端点，`X-Office-Secret` 鉴权，不挂用户认证；revocations 由 office 每 5s 轮询撤销标记） | [features/office-suite](../features/office-suite.md) |
| 分享（管理） | `GET/POST/PATCH/DELETE /shares[...]` | [features/share](../features/share.md) |
| 权限（ACL） | `GET /files/acl`、`PUT/DELETE /files/acl/user\|group`、`GET /files/granted`、`GET /principals`（挂 authed 组，非 admin） | [features/permissions](../features/permissions.md) |
| 分享（公开） | `GET /s/:token`、`POST /s/:token/verify`、`GET /s/:token/list`、`GET /s/:token/download` | [features/share](../features/share.md) |
| 搜索 | `GET /search?q=&type=&...` | [features/search](../features/search.md) |
| 收藏/回收站 | `GET/POST/DELETE /favorites[...]`、`GET /trash`、`POST /trash/restore|empty`、`DELETE /trash/:id` | [features/files](../features/files.md) |
| 用户域 | `GET/PATCH /user/profile`、`POST /user/password`、锁屏 PIN、`/auth/app-passwords[...]`、`/user/apps[...]`、OAuth 身份绑定 | [features/auth](../features/auth.md) |
| 管理端 | `/admin/users|groups|team-spaces*（含成员）|storage|stats*|system/settings（含 /schema）|system/refresh|system/cleanup|security-logs|shares|recycle*|auth-providers*|notification/*|org-sync/*|scanner/*|stats-daemon/*|indexer/*|runtime`；成员视角 `GET /me/team-spaces`（authed 非管理员） | [features/admin](../features/admin.md) |
| 公开 | `GET /settings/public`、`GET /bing/wallpapers`、`GET /health` | — |
| WebDAV | `GET /webdav/info`（客户端接入参数）、`/dav/<username>/...`（Basic=应用密码 / Bearer） | [features/webdav](../features/webdav.md) |

> ACL 不在 `/admin/*` 下：它的外部写入口是 `/api/v1/files/acl`、`/files/acl/user`、`/files/acl/group`，挂在 authed 组，owner-or-admin 由 service 判定。

## 变更流程

1. 改 handler/request → 同步 `backend/api/openapi.yaml`（路径/请求/响应/错误）。
2. 涉及前端消费：同步 `frontend/src/types/*.ts` 与 `frontend/src/lib/api/*.ts`（冻结契约禁止单侧修改）。
3. 涉及移动端：同步 `mobile/app/src/main/java/com/scloud/mobile/data/model/`。
4. 行为变化记入 [CHANGELOG.md](../CHANGELOG.md)。

## 快速示例

```bash
# 登录（浏览器走 cookie；原生客户端响应体含 refreshToken）
curl -X POST http://localhost:8080/api/v1/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"username":"admin","password":"***"}'

# 列目录（Bearer）
curl http://localhost:8080/api/v1/files?path=/home/admin \
  -H 'Authorization: Bearer <accessToken>'

# 健康与守护进程状态（关键 daemon 离线时为 503 + status=degraded）
curl http://localhost:8080/health
```
