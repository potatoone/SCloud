# 上传

领域代码：`internal/service/upload_service.go`；前端上传引擎：`frontend/src/lib/upload/*`；WebDAV 上传走 `webdav/fs.go`（行为对齐）。

## 端点

| 接口 | 说明 |
|---|---|
| `POST /upload/init` | 初始化：权限校验 → 同名检查 → **秒传命中**→（否则）**断点续传**→（否则）新建会话 |
| `POST /upload/chunk` | 上传单个分片（multipart：`uploadId`/`index`/`total` + chunk） |
| `POST /upload/complete` | 合并分片 → 校验 sha256 与实际大小 → 落位 blob → 建节点 → 投递任务（秒传命中同样投递后置任务） |
| `POST /upload/abort` | 取消并清理分片、返还预扣配额 |
| `GET /upload/status` | 查询会话已上传分片（断点续传） |

请求字段：`path`（目标目录）、`name`、`size`、`sha256`、`mtime`。

单文件大小上限的来源与优先级：后台设置 **`MAX_UPLOAD_SIZE`**（默认 `1073741824` = 1 GiB，0 = 不限）优先；仅当设置读取器未注入时才回落 config `upload.max_file_size`（默认 0 = 不限）。因此"只按 config 默认值"部署时实际限额是 **1 GiB**，不是不限。

## 时序

```
init:
  1. 目标目录需 PermUpload；超过 upload.max_file_size 拒绝；同名 409
  2. 秒传：按 (sha256, storageID) 查已有节点
       命中 → canInstantReuse 判定（自己 or 对命中节点同时具备 PermRead|PermDownload）
         允许 → 以 blob 实际大小入账配额 + 建节点 + 投递缩略图/转码/病毒扫描任务（Instant=true，零字节完成）
         拒绝 → 记日志，回退普通上传（不产生信息暴露）
  3. 断点续传：Redis scloud:upload:resume:<userID>:<sha256> 命中且 user/size/name/path 全等
       命中 → 返回 uploadId + 已传分片
  4. 新建会话：Redis scloud:upload:<id>（JSON）+ 分片位图 scloud:upload:parts:<id>，TTL 24h
       临时对象路径固定 .uploads/pending/<uploadID>（不信任客户端 sha 决定路径）

chunk: 校验会话归属/total/index 越界/单片 ≤ chunkSize → PutPart → 位图 SAdd
complete:
  1. 重校验 PermUpload；分片齐全校验；CompleteMultipart 合并
  2. 流式重算 sha256（不驻留内存）与声明值比对，并 Stat 校验实际字节数；不符 → 删临时对象/分片 + Abort + 退配额 + 清会话
  3. 移动到 blobs/<sha[:2]>/<sha>（已存在则删临时对象）
  4. 建节点（同名 409 → 退配额 + 清会话；其他失败保留会话可重试）
  5. 清 Redis → 投递任务：缩略图（必投）、转码（开关+video）、病毒扫描（配置了 ClamAV）
```

## 秒传规则（重要）

- 命中条件：`(sha256, storageID)` 存在且该节点有 `storage_path`。
- **跨用户命中必须通过权限门**（`canInstantReuse`）：命中自己的节点直接允许；命中他人节点要求同时具备 `Read + Download`（仅 Read 不能秒传，防只读被提升为可下载/可分享）；否则回退普通上传。
- 入账大小取**存储对象的实际大小**（`Stat`），不信任客户端声明值（`Stat` 失败才回退声明值）。

## 分片规则与驱动差异

| 项 | 说明 |
|---|---|
| 分片大小 | 后端 `upload.chunk_size`（默认 5MB）；前端上传引擎分片固定为 5MB（`lib/upload/constants.ts`，不读取后端配置）；单片不得超过该值（单请求还受 `http.max_request_body` 限制） |
| 序号 | `0..total-1`；位图记录已传分片 |
| local 驱动 | 分片落 `.uploads/<uploadID>/<%010d>`；`uploadId` 先做路径段安全校验（非空、≤64、仅字母/数字/下划线/连字符）；同大小视为幂等成功；merge 后 1 小时内拒绝迟到分片 |
| S3 驱动 | 走原生 Multipart（PartNumber 1-based，内部做了 0/1 映射）；进程重启可用 `ListMultipartUploads/ListParts` 恢复 |
| WebDAV 中转 | 分片落远端 `.uploads/<uploadID>/<part>`；Complete 用 GET→PUT 管道拼接 |

## 配额与回滚

| 阶段 | 行为 |
|---|---|
| Init（秒传/普通） | `TryIncreaseUsedBytes` 原子预扣；失败返回 `2002 配额不足` |
| 建节点失败 | 返还预扣 |
| Complete 哈希不符 / 同名冲突 | 删除临时对象、Abort、返还、清会话 |
| Abort | 清理分片 + 返还预扣 |

## 清理（孤儿会话）

- 主进程 `cleanup:run`（每 6 小时）与 scloud-scanner 的 orphan 扫描器：按 `scloud:upload:*` SCAN 出 `created_at > 24h` 的未完成会话，`AbortMultipart` + 删 Redis，**仅当 `Del` 返回计数 > 0 时返还配额**（防双份返还）。

## 已知注意点

- `Complete` 会流式校验内容 sha256 并 `Stat` 校验实际字节数与声明 `size` 一致；不一致时清理对象/分片、Abort 并返还配额。
- 秒传成功路径同样投递缩略图 / 转码 / 病毒扫描后置任务（与分片上传完成一致）。
- 会话存活时长走 `upload.session_ttl`（默认 24h，经 `UploadService.SetTTL` 注入）；**不要调到 24h 以下** —— 孤儿会话扫描器的 cutoff 硬编码为 24h，会话 key 先过期会让它扫不到，继而既不清理分片也不返还预扣配额。
- 并发由前端 `UPLOAD.maxConcurrency` 控制；服务端不参与限流，也没有本地临时分片目录（分片写入的是所选存储后端），原先的 `upload.temp_dir` / `upload.concurrency` 已移除。
- WebDAV PUT 与 REST 上传行为**不完全对齐**：受配额与锁约束，但不受 `MAX_UPLOAD_SIZE` 限制、不投递转码任务、覆盖写不保留版本（详见 [webdav.md](webdav.md)）。
