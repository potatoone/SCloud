# WebDAV

相关代码：`internal/webdav/`（fs.go 路径映射 / auth.go 认证 / lock.go 锁 / handler.go / middleware.go）。

## 接入地址与客户端

挂载前缀：`http(s)://<host>/dav/<username>`（`webdav.prefix` 默认 `/dav`）。

| 客户端 | 用法 |
|---|---|
| Windows 资源管理器 | 映射网络驱动器 → `http://host/dav/<username>`；凭据用用户名 + **应用密码** |
| macOS Finder | 前往 → 连接服务器 → 同上 |
| Linux | `mount -t davfs` 或 `rclone mount :webdav:` |

## 认证（两条路径）

1. **Basic**（推荐）：用户名 + **应用密码**（不是登录密码）。应用密码在 `个人资料 → 应用密码` 生成（明文仅返回一次、可单独撤销、bcrypt 存储、带校验缓存与失败锁定）。
2. **Bearer**：`Authorization: Bearer <accessToken>`（JWT；校验用户状态）。

- 认证失败返回 `401` + `WWW-Authenticate: Basic realm="SCloud WebDAV"`；失败限流 5 次 / 1 分钟锁定 5 分钟。
- 应用密码校验缓存：key `scloud:apppass:<userID>:HMAC-SHA256(JWTSecret, password)`，成功 10 分钟 / 失败 1 分钟；失败按用户名 5 次 / 15 分钟锁定。
- **应用密码限域**（`readOnly` / `scope` / `pathPrefix` / `expiresAt`）：只读密码的 WebDAV 写方法（PUT/DELETE/MKCOL/MOVE 等）返回 403；路径范围与过期时间在权限判定前强制校验。
- 两条路径都会校验 `user.status`；禁用用户立即失效（见 [auth.md](auth.md)）。

## 路径映射与安全

```
/dav/<username>/<rel>   →   /home/<username>/<rel>
```

- URL 首段用户名与认证用户不一致时：非 admin 返回 `403`；admin 可代访问他人空间。
- 逐段消化 `..`（不会逃出映射根）；**空间根只读**（不可删除/改名/移动）。
- `.SCloud-Config` 受保护：任何深度路径段命中即拒绝删除/重命名/移动。
- 权限统一走 `PermissionService`（与 REST 同一模型，见 [permissions.md](permissions.md)）；配额、软删/回收站、缩略图/病毒扫描与 REST 基本对齐，差异见下表。
- 具体校验口径：`Stat`（PROPFIND/HEAD/条件请求）需 `Read` 或 `Write` 任一；`PUT` 新建需父目录 `Upload`，覆盖已有文件需"父目录 `Upload` + 目标文件 `Write`"；删除走 `Delete`，重命名/移动沿用 service 层（`Delete + Download`）口径。

## 锁（RFC 4918 子集）

- 开关 `webdav.enable_lock`（默认 true），TTL 上限 `webdav.lock_ttl`（默认 30m）。
- Redis 键：`scloud:lock:token:<token>`（锁实例）、`scloud:lock:user:<user>:tokens`（用户锁清单）、`scloud:lock:user:<user>:path:<root>`（路径索引）；实际 TTL = min(客户端请求， 上限)。
- 锁冲突返回 423；Redis 不可用或关闭开关时退化为 Noop（功能可用但无互斥）。

## 与 REST 的差异点

| 项 | 说明 |
|---|---|
| ETag | 节点有 `sha256` 时返回**强 ETag `"<sha256>"`**（内容寻址，内容变则 ETag 变，可直接用于 `If-Match`）；无 sha256 时回退**弱 ETag `W/"<sizeHex>-<mtimeNanoHex>"`**（十六进制、纳秒）。目录不返回 ETag（库层回退 ModTime + Size） |
| 大文件 | PUT 直接流式写入；配额原子扣减（超配额改写为 507）；写失败回滚；**不校验** `MAX_UPLOAD_SIZE`（`upload.max_file_size`） |
| 分片上传 | WebDAV 无 `/upload/*` 语义，大文件依赖 PUT 直传（客户端自行分块重试） |
| 版本历史 | 覆盖已有文件**不保留版本历史** |
| 转码任务 | 不投递 `transcode:media` 任务 |
| 目录大小 | PROPFIND 不遍历真实存储（元数据与内容分离） |

## 已知注意点

- **明文 HTTP 下不要在公网使用**：Basic 凭据（应用密码）与 Bearer token 可被截获；生产请启用 HTTPS。
- Windows 客户端对大文件/长目录层级兼容性一般，超大目录建议用 Web 客户端或 rclone。
- WebDAV 上传同样接病毒扫描管线（`preview.clamav_addr` 配置后）。
