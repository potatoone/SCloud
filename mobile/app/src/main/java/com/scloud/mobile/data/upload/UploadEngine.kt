package com.scloud.mobile.data.upload

import android.content.Context
import android.net.Uri
import com.scloud.mobile.data.api.UploadApi
import com.scloud.mobile.data.model.ApiResult
import com.scloud.mobile.data.model.FileNode
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.MultipartBody
import okhttp3.RequestBody.Companion.toRequestBody
import okio.Buffer
import okio.buffer
import okio.source
import java.io.IOException
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import kotlin.math.ceil

/**
 * 上传状态（单个任务的状态机）。
 *
 * 流转：Idle → Hashing → Uploading(percent) → Merging → Done
 *                 ↘ Failed(msg)（任何阶段出错 / 用户取消）
 */
sealed interface UploadState {

    /** 排队中（尚未开始计算哈希） */
    data object Idle : UploadState

    /** 正在计算 SHA-256（秒传检查前置） */
    data object Hashing : UploadState

    /** 正在上传分片，[percent] 为 0–100 */
    data class Uploading(val percent: Int) : UploadState

    /** 分片已传完，等待服务端合并 */
    data object Merging : UploadState

    /** 上传完成（秒传或合并成功） */
    data object Done : UploadState

    /** 失败或被取消，[message] 为用户可读原因 */
    data class Failed(val message: String) : UploadState
}

/** 上传业务异常（含后端 code） */
class UploadException(val code: Int, message: String) : Exception(message)

/** 单个上传任务的入参 */
data class UploadRequest(
    /** 上下文（建议 applicationContext） */
    val context: Context,
    /** 待上传文件的 Uri（SAF / Photo Picker / MediaStore） */
    val uri: Uri,
    /** 目标目录规范路径，如 "/docs" */
    val path: String,
    /** 目标文件名（含扩展名） */
    val name: String,
    /** 文件大小（字节）；<=0 时由 [FileHasher.fileSize] 自动查询 */
    val size: Long = -1L,
    /** 文件最后修改时间（Unix 秒）；缺省取当前时间 */
    val mtime: Long = System.currentTimeMillis() / 1000,
    /** 已算好的 SHA-256；为空时自动计算 */
    val sha256: String? = null,
)

/** 上传结果 */
data class UploadResult(
    val name: String,
    val path: String,
    val size: Long,
    val sha256: String,
    /** 上传会话 ID（秒传时为 null） */
    val uploadId: String?,
    /** 是否命中秒传 */
    val instant: Boolean,
    /** 服务端返回的文件节点（后端未返回时为 null） */
    val node: FileNode?,
)

/** 任务快照（供 UI 列表渲染） */
data class UploadTaskState(
    val id: String,
    val name: String,
    val size: Long = 0L,
    val uploadedBytes: Long = 0L,
    val state: UploadState = UploadState.Idle,
) {
    /** 进度百分比 0–100 */
    val percent: Int
        get() = if (size > 0L) (uploadedBytes * 100 / size).toInt().coerceIn(0, 100) else 0

    /** 是否已终止（完成 / 失败 / 取消） */
    val isFinished: Boolean
        get() = state is UploadState.Done || state is UploadState.Failed
}

/**
 * 分片上传引擎 —— 对应后端 `/upload/*` 五个端点。
 *
 * 完整流程（与 Web 端 `chunked.ts` 语义一致）：
 * 1. [FileHasher.sha256] 流式计算哈希（[UploadState.Hashing]）；
 * 2. `POST /upload/init`：`instant == true` 命中秒传 → 直接 [UploadState.Done]；
 *    否则取 uploadId + 已传分片（断点续传）；
 * 3. 串行 `POST /upload/chunk`（multipart：uploadId/index/total + chunk），
 *    跳过已传索引，单分片失败指数退避重试最多 [MAX_RETRY] 次；
 * 4. 全部分片完成 → `POST /upload/complete`（[UploadState.Merging] → [UploadState.Done]）；
 * 5. 取消：Job 取消 + `POST /upload/abort` 清理服务端临时分片，
 *    终态为 `UploadState.Failed("已取消")`。
 *
 * 两种用法：
 * - [enqueue]：后台任务式，返回 taskId，进度汇总到 [tasks]（StateFlow，UI 推荐订阅这个）；
 * - [upload]：挂起函数式，直接在调用方 CoroutineScope 中跑完并返回 [UploadResult]。
 *
 * 线程说明：进度/状态回调在 [Dispatchers.IO] 线程触发；
 * UI 侧建议通过 [tasks] + `collectAsStateWithLifecycle` 收集，或在回调中切回主线程。
 *
 * @param uploadApi Retrofit 上传接口（由 DI 容器注入：container.uploadApi）
 */
class UploadEngine(private val uploadApi: UploadApi) {

    companion object {
        /** 默认分片大小：5MB（后端未返回 chunkSize 时使用） */
        const val DEFAULT_CHUNK_SIZE = 5L * 1024 * 1024

        /** 单分片最大尝试次数（首次 + 2 次重试） */
        const val MAX_RETRY = 3

        /** 退避基数（500ms → 1s → 2s） */
        const val RETRY_BASE_DELAY_MS = 500L

        /** 取消态提示文案 */
        const val CANCELED_MESSAGE = "已取消"
    }

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val jobs = ConcurrentHashMap<String, Job>()

    private val _tasks = MutableStateFlow<List<UploadTaskState>>(emptyList())
    /** 当前任务列表（按入队顺序） */
    val tasks: StateFlow<List<UploadTaskState>> = _tasks.asStateFlow()

    // ============================================================
    // 对外 API
    // ============================================================

    /**
     * 便捷构造：从 Uri 解析文件名与大小（IO 线程）。
     *
     * 用于 Photo Picker 选图后直接组装 [UploadRequest]。
     */
    suspend fun createRequest(
        context: Context,
        uri: Uri,
        path: String,
        name: String? = null,
        mtime: Long = System.currentTimeMillis() / 1000,
    ): UploadRequest = withContext(Dispatchers.IO) {
        UploadRequest(
            context = context.applicationContext,
            uri = uri,
            path = path,
            name = name?.takeIf { it.isNotBlank() } ?: FileHasher.fileName(context, uri),
            size = FileHasher.fileSize(context, uri),
            mtime = mtime,
        )
    }

    /**
     * 入队一个上传任务（立即开始，多个任务按入队顺序并发执行）。
     *
     * @return taskId，用于 [cancel] / [remove]
     */
    fun enqueue(
        request: UploadRequest,
        onState: ((state: UploadState) -> Unit)? = null,
        onProgress: ((uploadedBytes: Long, totalBytes: Long) -> Unit)? = null,
    ): String {
        val id = UUID.randomUUID().toString()
        val initial = UploadTaskState(id = id, name = request.name, size = request.size.coerceAtLeast(0L))
        _tasks.update { list -> list + initial }

        val job = scope.launch {
            try {
                execute(request, { state ->
                    updateTask(id) { it.copy(state = state) }
                    onState?.invoke(state)
                }, { uploaded, total ->
                    updateTask(id) { it.copy(size = total, uploadedBytes = uploaded) }
                    onProgress?.invoke(uploaded, total)
                })
            } catch (e: CancellationException) {
                fail(id, CANCELED_MESSAGE, onState)
                throw e
            } catch (e: Exception) {
                fail(id, e.message?.takeIf { it.isNotBlank() } ?: "上传失败", onState)
            }
        }
        jobs[id] = job
        job.invokeOnCompletion { jobs.remove(id) }
        return id
    }

    /**
     * 挂起式上传：在调用方作用域内跑完整流程并返回结果。
     *
     * 取消方式：取消调用方 CoroutineScope / Job（引擎会在 NonCancellable 中
     * 调用 `/upload/abort` 清理服务端临时分片后重新抛出 [CancellationException]）。
     */
    suspend fun upload(
        request: UploadRequest,
        onState: (state: UploadState) -> Unit = {},
        onProgress: (uploadedBytes: Long, totalBytes: Long) -> Unit = { _, _ -> },
    ): UploadResult = execute(request, onState, onProgress)

    /** 取消指定任务（Job 取消 + 服务端 abort，失败则退避为本地终止） */
    fun cancel(taskId: String) {
        jobs[taskId]?.cancel()
    }

    /** 从任务列表移除指定项（已完成/已取消的条目由 UI 自行清理） */
    fun remove(taskId: String) {
        jobs[taskId]?.cancel()
        _tasks.update { list -> list.filterNot { it.id == taskId } }
    }

    /** 取消全部任务 */
    fun cancelAll() {
        jobs.keys.toList().forEach { id -> jobs[id]?.cancel() }
    }

    // ============================================================
    // 内部实现
    // ============================================================

    /** 主流程：hash → init → chunks → complete */
    private suspend fun execute(
        request: UploadRequest,
        onState: (UploadState) -> Unit,
        onProgress: (Long, Long) -> Unit,
    ): UploadResult {
        var uploadId: String? = null
        try {
            // ---- 步骤 1：元信息 + 哈希 ----
            val size = if (request.size > 0L) {
                request.size
            } else {
                FileHasher.fileSize(request.context, request.uri)
            }
            onState(UploadState.Hashing)
            onProgress(0L, size)

            val sha256 = request.sha256?.takeIf { it.isNotBlank() }
                ?: FileHasher.sha256(request.context, request.uri)

            // ---- 步骤 2：初始化 / 秒传检查 ----
            val init = unwrap(
                uploadApi.init(
                    UploadApi.InitReq(
                        path = request.path,
                        name = request.name,
                        size = size,
                        sha256 = sha256,
                        mtime = request.mtime,
                    ),
                ),
            )
            if (init.instant == true) {
                onProgress(size, size)
                onState(UploadState.Done)
                return UploadResult(
                    name = request.name,
                    path = request.path,
                    size = size,
                    sha256 = sha256,
                    uploadId = null,
                    instant = true,
                    node = init.node,
                )
            }

            val id = init.uploadId?.takeIf { it.isNotBlank() }
                ?: throw UploadException(-1, "初始化失败：缺少 uploadId")
            uploadId = id

            // ---- 步骤 3：分片上传（跳过已传，断点续传） ----
            val chunkSize = (init.chunkSize ?: DEFAULT_CHUNK_SIZE).takeIf { it > 0L } ?: DEFAULT_CHUNK_SIZE
            val totalChunks = maxOf(1, ceil(size.toDouble() / chunkSize.toDouble()).toInt())
            val uploaded = init.uploaded?.toMutableSet() ?: mutableSetOf()
            var uploadedBytes = minOf(size, uploaded.size.toLong() * chunkSize)

            onProgress(uploadedBytes, size)
            onState(UploadState.Uploading(percentOf(size, uploadedBytes)))

            for (index in 0 until totalChunks) {
                if (uploaded.contains(index)) continue
                val offset = index.toLong() * chunkSize
                val length = minOf(chunkSize, size - offset)
                val bytes = readChunk(request.context, request.uri, offset, length)
                uploadChunkWithRetry(
                    uploadId = id,
                    index = index,
                    total = totalChunks,
                    fileName = request.name,
                    bytes = bytes,
                )
                uploaded.add(index)
                uploadedBytes = minOf(size, (index + 1).toLong() * chunkSize)
                onProgress(uploadedBytes, size)
                onState(UploadState.Uploading(percentOf(size, uploadedBytes)))
            }

            // ---- 步骤 4：合并 ----
            onState(UploadState.Merging)
            val completed = unwrap(
                uploadApi.complete(
                    UploadApi.CompleteReq(
                        uploadId = id,
                        path = request.path,
                        name = request.name,
                        sha256 = sha256,
                    ),
                ),
            )
            onProgress(size, size)
            onState(UploadState.Done)
            return UploadResult(
                name = request.name,
                path = request.path,
                size = size,
                sha256 = sha256,
                uploadId = id,
                instant = false,
                node = completed.node,
            )
        } catch (e: Exception) {
            // 取消与失败都要清理服务端临时分片：失败时不 abort 会让会话与临时对象
            // 滞留到 24h 的 cleanup 回收窗口之后（占存储、占配额）。
            // abort 对已不存在的会话是 no-op，Complete 之后再失败也不会影响已建节点。
            val id = uploadId
            if (id != null) {
                withContext(NonCancellable) {
                    runCatching { uploadApi.abort(UploadApi.AbortReq(id)) }
                }
            }
            throw e
        }
    }

    /**
     * 单分片上传 + 指数退避重试。
     *
     * multipart 字段：uploadId / index / total（text/plain）+ chunk（二进制）。
     */
    private suspend fun uploadChunkWithRetry(
        uploadId: String,
        index: Int,
        total: Int,
        fileName: String,
        bytes: ByteArray,
    ) {
        var lastError: Throwable? = null
        var attempt = 0
        while (attempt < MAX_RETRY) {
            try {
                val body = bytes.toRequestBody("application/octet-stream".toMediaType())
                val part = MultipartBody.Part.createFormData("chunk", fileName, body)
                checkOk(
                    uploadApi.uploadChunk(
                        uploadId = uploadId.toPlainRequestBody(),
                        index = index.toString().toPlainRequestBody(),
                        total = total.toString().toPlainRequestBody(),
                        chunk = part,
                    ),
                )
                return
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                lastError = e
                attempt++
                if (attempt < MAX_RETRY) {
                    delay(RETRY_BASE_DELAY_MS * (1L shl (attempt - 1)))
                }
            }
        }
        val reason = lastError?.message?.takeIf { it.isNotBlank() } ?: "分片上传失败"
        throw UploadException(-1, "$reason（已重试 $MAX_RETRY 次）")
    }

    /**
     * 按 [offset] 读取 [length] 字节的分片（okio 流式，不整文件入内存）。
     *
     * 每次重新打开输入流并 skip 到偏移处：兼容不可 seek 的 content Uri，
     * 且天然支持断点续传（跳过已传分片）。
     */
    private suspend fun readChunk(
        context: Context,
        uri: Uri,
        offset: Long,
        length: Long,
    ): ByteArray = withContext(Dispatchers.IO) {
        if (length <= 0L) return@withContext ByteArray(0)
        val buffer = Buffer()
        val stream = context.contentResolver.openInputStream(uri) ?: throw IOException("无法打开文件：$uri")
        stream.use { input ->
            // okio 3 扩展：InputStream.source() → Source.buffer()
            val buffered = input.source().buffer()
            buffered.use { source ->
                var skipped = 0L
                while (skipped < offset) {
                    val n = source.skip(offset - skipped)
                    if (n <= 0L) throw IOException("无法定位到分片偏移：$offset")
                    skipped += n
                }
                var remaining = length
                while (remaining > 0L) {
                    val n = source.read(buffer, remaining)
                    if (n < 0L) break
                    remaining -= n
                }
            }
        }
        buffer.readByteArray()
    }

    /** 任务置为失败态并回调 */
    private fun fail(taskId: String, message: String, onState: ((UploadState) -> Unit)?) {
        updateTask(taskId) { it.copy(state = UploadState.Failed(message)) }
        onState?.invoke(UploadState.Failed(message))
    }

    /** 原子更新任务快照（多任务并发安全） */
    private fun updateTask(taskId: String, transform: (UploadTaskState) -> UploadTaskState) {
        _tasks.update { list -> list.map { if (it.id == taskId) transform(it) else it } }
    }

    /** 百分比：0–100（总大小未知/为 0 时视为 100） */
    private fun percentOf(total: Long, uploaded: Long): Int =
        if (total > 0L) (uploaded * 100 / total).toInt().coerceIn(0, 100) else 100

    /** 字符串 → text/plain RequestBody（multipart 文本字段） */
    private fun String.toPlainRequestBody(): okhttp3.RequestBody =
        toRequestBody("text/plain".toMediaType())

    /** 校验 ApiResult（无 data 场景：chunk / abort） */
    private fun checkOk(result: ApiResult<*>) {
        if (!result.isSuccess) {
            throw UploadException(result.code, result.message.ifBlank { "上传失败" })
        }
    }

    /** 解包 ApiResult → data（data 缺失视为失败） */
    private fun <T> unwrap(result: ApiResult<T>): T {
        checkOk(result)
        return result.data ?: throw UploadException(result.code, "响应缺少数据")
    }
}
