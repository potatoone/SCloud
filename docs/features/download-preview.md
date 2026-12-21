# 下载、预览与媒体

领域代码：`internal/service/download_service.go`（下载/zip）、`preview_service.go`（预览）、`thumbnail_service.go`（缩略图）、`text_editor_service.go`（文本编辑）、`media_ticket.go`（票据）、`internal/tasks/tasks/`（缩略图/转码/病毒扫描任务）。

## 下载

### 单文件

`GET /files/download?path=<虚拟路径>&as=`（登录态；分享下载见 [share.md](share.md)）。需 `PermDownload`。

### Range（断点/拖动播放）

| 请求 | 行为 |
|---|---|
| `bytes=start-end` / `start-` / `-suffix` | 返回 `206 Partial Content` + `Content-Range` / `Accept-Ranges` |
| 多段 Range | **忽略 Range，返回 `200` + 全量内容**（未实现 `multipart/byteranges`；按 RFC 7233 允许忽略比"只回首段却标 206"更合规） |
| 无效范围 | `416` + `Content-Range: bytes */<size>` |

### 目录 zip（流式，不落盘）

- 目录或 `as=zip` 时走流式打包：边遍历边写入 zip 到响应体。
- **打包前置校验（planZip）**：条目上限与逐节点权限在**写出响应头之前**判定，失败直接返回 4xx/5xx JSON —— 响应头一旦写出（`200 + application/zip`）就无法再改写状态码，客户端只会拿到一个"HTTP 200 的半截 zip"（表现为下载成功但解压报错）。单文件 `as=zip` 同样先 `Stat` 确认对象存在。
- **条目上限**：默认 10000（`defaultMaxZipEntries`），超限报错——防超大目录耗尽资源。
- **逐节点权限**：对子树每个节点校验 `PermDownload`，任一节点无权限则**整体失败**（防止"外层授权、内层收窄"被绕过；见 [permissions.md](permissions.md#逐节点校验落点防外层授权内层收窄绕过)）。**分享下载同样以分享者身份逐节点校验**（`userID = share.OwnerID`，不再是"以 token 为边界的例外"）。校验与遍历复用同一份子树快照，因此不重复做权限查询；回退路径（仓储不支持子树查询）保留逐节点校验。
- 前置校验之后的失败只可能来自存储读取中断等不可预判情况，此时 zip 已开始输出，只能由客户端解压报错暴露（服务端记日志）。
- 已压缩类型（视频/图片/音频/zip/pdf 等）zip 内使用 `Store` 不做 Deflate（省 CPU）；拷贝缓冲区走 `sync.Pool`。
- `Content-Disposition` 对非 ASCII 文件名同时给出 `filename="<ASCII 回退>"` 与 `filename*=UTF-8''…`。

## 媒体票据（`<audio>/<video>/<img>` 场景）

浏览器媒体栈发起的请求无法携带 `Authorization`，因此预览走"短票据"：

```
1. 前端: GET /files/media-ticket?path=<虚拟路径>  →  { ticket, expiresAt }（expiresAt 为 **Unix 秒整数**，非 RFC3339 字符串）
2. 媒体元素直接请求: GET /preview?path=<虚拟路径>&ticket=<ticket>
```

- 票据格式 `<exp>.<userID>.<hmacHex>`；HMAC-SHA256（密钥=JWT secret）覆盖 `userID + exp + path`，TTL 2 小时；`hmac.Equal` 常量时间比较。**签发（`GET /files/media-ticket`）前先校验 `PermRead`**，无权直接 403（消费端 `/preview` 仍二次校验）。
- `/preview` 单独注册并挂 `MediaAuth` 中间件：优先 `Authorization` 头（无效即 401，不降级）；无头时校验 `?ticket=` 且必须与 `?path=` 匹配；**票据通过后仍校验账号状态**（防禁用账号用残留票据读文件）。
- 票据吊销：单票据黑名单 `ticket:black:<sha256>` 与全用户吊销 `ticket:revoke:all:<uid>`（TTL 对齐票据有效期），登出/改密/禁用后残留票据随之失效。
- 票据进入响应 URL（`?ticket=`），但主进程访问日志只记录 `URL.Path` 不含 query，不会入日志。

## 预览分类

| 类型 | 支持 | 说明 |
|---|---|---|
| 图片 | ✅（svg 除外） | 流式 + Range |
| 视频 / 音频 | ✅ | Range 流式；suffix 区间降级为全量 200 |
| PDF | ✅ | 同上 |
| 文本 / 代码 | ✅ | 上限 `preview.max_text_size`（默认 5MB），超限报 `4003`；按 magic number 拒绝二进制；返回 `language` 标识（编辑器侧为 **CodeMirror 6**，按文件名匹配 `@codemirror/language-data` 的语言包并按需加载） |
| Office（doc(x)/xls(x)/ppt(x)/odt/ods/odp） | ❌ | 明确返回 `previewable:false`（不做转换） |

预览均需 `PermRead`（票据注入身份后同样走权限检查）。

## 缩略图

- 端点：`GET /thumbnail?path=&size=`；`size<=0` 用 `preview.thumb_size`（默认 256）。
- 响应头：`Cache-Control: private, max-age=86400`（内容与访问权限绑定，不进共享缓存/CDN）；缓存命中 `X-Thumbnail-Cache: HIT`；生成中 `X-Thumbnail-Status: GENERATING`。
- 缓存位置：默认存储后端 `.thumbnails/<sha256>_<size>.png`（无 sha 时用 hash(storage_path)/hash(nodeID)）。
- 生成策略：图片**同步**生成（读入上限 50MB、8000×8000 像素预检、EXIF 方向校正、区域平均降采样、PNG）；音频**同步**提取 ID3v2 APIC / FLAC 封面（无封面缓存 1×1 占位）；视频/PDF 在**上传完成时**投递 asynq 缩略图任务异步生成（先返回占位）。
  - 预览请求触发的视频/PDF 异步生成走的是**进程内 goroutine**（`thumbnail_service.go`），不是 asynq 任务。
  - asynq 视频/PDF 缩略图当前实际把 JPEG 字节写入 `.png` 后缀键并声明 `image/png`（实现细节与"统一 PNG"不完全一致）。
- 失效/自愈：asynq 图片任务即使命中缓存也会重算覆盖（自愈历史脏缓存），不支持 MIME 用 `asynq.SkipRetry` 不重试；按需预览路径命中缓存直接返回。
- 失效：删除节点内容时按 `.thumbnails/<sha>_` 前缀清理（best-effort）。

> 已知注意点：`?size=` 参数已由服务层钳制到 `[32, 1024]`；`.thumbnails/` 的回收由 Blob GC 按内容 hash 判定孤儿（与 blob 相同的 mtime 宽限期），但仍**仅覆盖 local 后端**（`blobs/`、`.versions/` 同此限制）——见 [known-issues](../operations/known-issues.md)。

## 文本编辑

| 项 | 说明 |
|---|---|
| 读 | `GET /files/content`（需 `Read`；受 `preview.max_text_size` 限制） |
| 写 | `PUT /files/content`（需 `Write`，且必须携带 `baseUpdatedAt`/`If-Match`）；`PUT /files/binary` 仅允许 `.swd/.sxl/.spt`、上限 64MB（同样强制乐观锁） |
| 乐观锁 | `baseUpdatedAt` / `If-Match`；缺失返回 400（4006），冲突返回 409（`3005 FileConflict` + 当前 `updatedAt`） |
| 版本 | 满足版本控制条件时（[files.md](files.md#版本控制文本编辑历史)）先存旧内容为新版本 |
| 配额 | 按新旧内容差值调整 `used_bytes`，差额记在**编辑者**名下（非文件属主）；失败回滚节点内容 |

## 视频转码（可选）

- 开关 `preview.enable_vid_trans`（默认 false）；上传完成后对 `video/*` 投递 `transcode:media`。
- 输出 `.transcoded/<nodeID>.mp4`（libx264/aac/faststart）；handler 侧 2 小时超时，按输出对象存在性幂等；源文件复制到系统临时目录有 **2 GiB 上限**（超限 `SkipRetry`）。

## 病毒扫描与隔离（可选，ClamAV）

```
上传完成(REST / WebDAV) ── clamav_addr 已配置 ──► virus:scan 任务(critical 队列, 重试 5 次)
  INSTREAM 协议, 64KB 分块, 30s 读写截止; ERROR 视为失败重试(不 fail-open)
命中:
  1. 复制到 .quarantine/<nodeID> + 元数据 .quarantine/<nodeID>.json
  2. 删除源 blob —— 仅当引用计数归零(计数失败保守保留)
  3. 同一事务: 软删节点 + 写安全日志(virus_quarantine/blocked)
  4. 邮件通知(notification.email_enabled 开启时)
```

> 注意点：隔离在同一事务内软删节点 + **返还配额** + 写安全日志 `virus_quarantine`（不写 `sc_recycle`）——用户在回收站看不到该文件，但配额已释放；隔离副本保留在 `.quarantine/`。
