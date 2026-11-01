package com.scloud.mobile.core

import android.Manifest
import android.content.ContentResolver
import android.content.ContentValues
import android.content.Context
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.provider.MediaStore
import android.webkit.MimeTypeMap
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import com.scloud.mobile.data.api.FileApi
import kotlin.coroutines.coroutineContext
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import okhttp3.ResponseBody
import retrofit2.Response
import java.io.File
import java.io.FileOutputStream
import java.io.InputStream
import java.io.OutputStream
import java.net.URLDecoder
import java.util.Locale
import java.util.concurrent.ConcurrentHashMap

/**
 * 下载管理器 — 把服务端文件流式写入本地并通过通知反馈进度。
 *
 * 职责边界：
 * - 只依赖构造函数传入的 [Context] 与 [FileApi]，不做任何全局组装
 *   （由 DI 容器在整合阶段注入）；
 * - 写入位置按系统版本分支（见 [openSink]）：
 *   - **API 29+**：`MediaStore.Downloads` + `IS_PENDING`，写入公共「下载」目录，
 *     全程无需任何存储权限，完成后对外暴露 `content://` Uri；
 *   - **API 26-28**：回退到 `Environment.getExternalStoragePublicDirectory`（需
 *     `WRITE_EXTERNAL_STORAGE` 已授予，否则退到应用私有目录），写完后登记到
 *     `MediaStore.Files` 换取 `content://` Uri，再退到 `FileProvider`。
 *
 * 进度三方同步：通知栏（[NotificationHelper]）+ StateFlow（UI 订阅）。
 */
class DownloadManager(
    private val context: Context,
    private val fileApi: FileApi,
) {

    /** 统一使用 Application Context，避免持有 Activity 造成泄漏 */
    private val appContext: Context = context.applicationContext

    /**
     * 下载协程作用域。
     *
     * [SupervisorJob]：单个文件失败不影响其它下载任务；
     * [Dispatchers.IO]：网络与磁盘 IO。
     */
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    /** 进行中的任务（path → Job），用于取消 */
    private val jobs = ConcurrentHashMap<String, Job>()

    /** 主线程 Handler：保证 [downloadAsync] 的完成回调可直接操作 UI */
    private val mainHandler = Handler(Looper.getMainLooper())

    private val _progress = MutableStateFlow<Map<String, Int>>(emptyMap())

    /**
     * 下载进度：path → 百分比（0..100）。
     *
     * - 服务端未返回 Content-Length（总大小未知）时值为 -1；
     * - 下载完成为 100；失败或被取消后该 path 的条目会被移除。
     *
     * UI 侧可直接 `collectAsState()` 渲染进度条。
     */
    val progress: StateFlow<Map<String, Int>> = _progress.asStateFlow()

    init {
        NotificationHelper.createChannels(appContext)
    }

    // ============================================================
    // 对外 API
    // ============================================================

    /**
     * 下载单个文件到本地「下载」目录。
     *
     * @param path 服务端文件路径（对应 `FileApi.download` 的 query）
     * @param displayName 本地保存时使用的文件名；为 null 时优先取
     *                    `Content-Disposition`，再回退到 [path] 末段
     * @return 本地文件 Uri（供 `ACTION_VIEW` 打开）；失败返回 null
     *
     * 说明：本函数为挂起函数，调用方所在协程被取消时下载会中止并清理残留文件。
     */
    suspend fun download(path: String, displayName: String? = null): Uri? {
        val id = notificationId(path)
        val fallbackName = sanitizeFileName(displayName ?: path.trimEnd('/').substringAfterLast('/'))

        try {
            setProgress(path, 0)

            val response: Response<ResponseBody> = fileApi.download(path)
            if (!response.isSuccessful) {
                showFailure(path, fallbackName, "服务器返回 HTTP ${response.code()}")
                return null
            }

            val body = response.body()
            if (body == null) {
                showFailure(path, fallbackName, "响应体为空")
                return null
            }

            val fileName = resolveFileName(response, path, displayName)
            val mimeType = guessMimeByName(fileName)
            val sink = openSink(fileName, mimeType)
            if (sink == null) {
                showFailure(path, fileName, "无法创建本地文件")
                return null
            }

            return body.use { responseBody ->
                try {
                    copyWithProgress(
                        input = responseBody.byteStream(),
                        sink = sink,
                        totalBytes = responseBody.contentLength(),
                        path = path,
                        fileName = fileName,
                        notificationId = id,
                    )
                } catch (e: Throwable) {
                    // 写入过程中任何异常（含用户取消）都清掉不完整的产物
                    sink.abort()
                    throw e
                }

                val uri = sink.commit()
                setProgress(path, 100)
                NotificationHelper.showComplete(appContext, id, fileName, uri)
                uri
            }
        } catch (ce: CancellationException) {
            // 用户取消：静默收尾，不弹失败通知
            clearProgress(path)
            NotificationHelper.cancel(appContext, id)
            throw ce
        } catch (e: Exception) {
            showFailure(path, fallbackName, e.message ?: "下载失败")
            return null
        }
    }

    /**
     * 异步下载（UI 层推荐入口）：立即返回 [Job]，不阻塞调用线程。
     *
     * @param onDone 完成回调，参数为本地 Uri（失败为 null）。
     *               **已切回主线程**，可直接弹 Toast / Snackbar 或修改 Compose 状态。
     */
    fun downloadAsync(
        path: String,
        displayName: String? = null,
        onDone: (Uri?) -> Unit = {},
    ): Job {
        val job = scope.launch {
            val uri = download(path, displayName)
            mainHandler.post { onDone.invoke(uri) }
        }
        jobs[path] = job
        job.invokeOnCompletion { if (jobs[path] === job) jobs.remove(path) }
        return job
    }

    /** 取消指定文件的下载（若由 [downloadAsync] 发起） */
    fun cancel(path: String) {
        val job = jobs.remove(path) ?: return
        job.cancel()
    }

    /** 取消全部进行中的下载 */
    fun cancelAll() {
        jobs.values.toList().forEach { it.cancel() }
        jobs.clear()
        scope.coroutineContext[Job]?.children?.forEach { it.cancel() }
    }

    /** 指定文件是否正在下载 */
    fun isDownloading(path: String): Boolean = jobs[path]?.isActive == true

    /** 通知 ID：同一 path 复用同一 ID，保证通知原地更新 */
    fun notificationId(path: String): Int = path.hashCode()

    // ============================================================
    // 进度状态
    // ============================================================

    private fun setProgress(path: String, percent: Int) {
        _progress.value = _progress.value + (path to percent)
    }

    private fun clearProgress(path: String) {
        _progress.value = _progress.value - path
    }

    /** 失败收尾：移除进度条目 + 弹出失败通知 */
    private fun showFailure(path: String, fileName: String, message: String) {
        clearProgress(path)
        NotificationHelper.showError(appContext, notificationId(path), fileName, message)
    }

    // ============================================================
    // 流式拷贝 + 进度节流
    // ============================================================

    /**
     * 以 8KB 缓冲流式写入，并按「每 5% 或 200ms」节流刷新通知与状态。
     *
     * [totalBytes] <= 0（未知大小）时退化为空心进度条（indeterminate）。
     */
    private suspend fun copyWithProgress(
        input: InputStream,
        sink: Sink,
        totalBytes: Long,
        path: String,
        fileName: String,
        notificationId: Int,
    ) {
        val buffer = ByteArray(BUFFER_SIZE)
        var bytesCopied = 0L
        var lastPercent = -1
        var lastNotifyAt = 0L

        sink.stream.use { output ->
            input.use { source ->
                while (true) {
                    val read = source.read(buffer)
                    if (read == -1) break
                    if (read > 0) {
                        output.write(buffer, 0, read)
                        bytesCopied += read
                    }

                    // 协作式取消检查（阻塞读期间无法中断，仅在块间生效）
                    coroutineContext.ensureActive()

                    val now = System.currentTimeMillis()
                    if (totalBytes > 0) {
                        val percent = (bytesCopied * 100 / totalBytes).toInt().coerceIn(0, 100)
                        if (percent >= lastPercent + PERCENT_STEP || now - lastNotifyAt >= THROTTLE_MS) {
                            lastPercent = percent
                            lastNotifyAt = now
                            setProgress(path, percent)
                            NotificationHelper.showProgress(appContext, notificationId, fileName, percent)
                        }
                    } else if (now - lastNotifyAt >= THROTTLE_MS) {
                        lastNotifyAt = now
                        setProgress(path, PROGRESS_UNKNOWN)
                        NotificationHelper.showProgress(appContext, notificationId, fileName, PROGRESS_UNKNOWN)
                    }
                }
            }
        }
    }

    // ============================================================
    // 写入目标（API 版本分支）
    // ============================================================

    /** 本地写入目标的统一抽象：写得进去、能提交、能回滚 */
    private interface Sink {
        val stream: OutputStream

        /** 写成功后调用：返回可对外共享的 Uri（可能为 null） */
        fun commit(): Uri?

        /** 写失败/取消后调用：关闭流并删除残留 */
        fun abort()
    }

    /** 按系统版本选择写入方式 */
    private fun openSink(fileName: String, mimeType: String): Sink? {
        val resolver = appContext.contentResolver
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            openMediaStoreSink(resolver, fileName, mimeType)
        } else {
            openLegacySink(resolver, fileName, mimeType)
        }
    }

    /** API 29+：MediaStore.Downloads（无需任何权限） */
    private fun openMediaStoreSink(
        resolver: ContentResolver,
        fileName: String,
        mimeType: String,
    ): Sink? {
        val values = ContentValues().apply {
            put(MediaStore.Downloads.DISPLAY_NAME, fileName)
            put(MediaStore.Downloads.MIME_TYPE, mimeType)
            put(MediaStore.Downloads.IS_PENDING, 1)
            put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS)
        }
        val uri = runCatching {
            resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
        }.getOrNull() ?: return null

        val stream = runCatching { resolver.openOutputStream(uri) }.getOrNull()
        if (stream == null) {
            runCatching { resolver.delete(uri, null, null) }
            return null
        }
        return MediaStoreSink(resolver, uri, stream)
    }

    /**
     * API 26-28：直接写文件（FileOutputStream），提交时补登记到 MediaStore。
     *
     * 优先公共「下载」目录（需要 WRITE_EXTERNAL_STORAGE 已授予），
     * 否则退到应用私有目录（一定可写，但其它应用不可见）。
     */
    @Suppress("DEPRECATION")
    private fun openLegacySink(
        resolver: ContentResolver,
        fileName: String,
        mimeType: String,
    ): Sink? {
        val dir: File = if (canWriteLegacyPublicDir()) {
            Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS)
        } else {
            appContext.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS) ?: appContext.filesDir
        }
        if (!dir.exists() && !dir.mkdirs()) return null

        val file = uniqueFile(dir, fileName)
        val stream = runCatching { FileOutputStream(file) }.getOrNull() ?: return null
        return FileSink(appContext, resolver, file, fileName, mimeType, stream)
    }

    /** API 26-28 是否可写公共下载目录 */
    private fun canWriteLegacyPublicDir(): Boolean {
        if (Environment.getExternalStorageState() != Environment.MEDIA_MOUNTED) return false
        return ContextCompat.checkSelfPermission(
            appContext,
            Manifest.permission.WRITE_EXTERNAL_STORAGE,
        ) == PackageManager.PERMISSION_GRANTED
    }

    /** MediaStore 写入目标（API 29+）：IS_PENDING 机制，失败可整体删除 */
    private class MediaStoreSink(
        private val resolver: ContentResolver,
        private val uri: Uri,
        override val stream: OutputStream,
    ) : Sink {

        override fun commit(): Uri? {
            runCatching { stream.flush() }
            runCatching { stream.close() }

            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                val values = ContentValues().apply {
                    put(MediaStore.Downloads.IS_PENDING, 0)
                }
                runCatching { resolver.update(uri, values, null, null) }
            }
            return uri
        }

        override fun abort() {
            runCatching { stream.close() }
            runCatching { resolver.delete(uri, null, null) }
        }
    }

    /**
     * 文件写入目标（API 26-28）：先写临时占位再写数据，
     * 提交时按 MediaStore → FileProvider 的顺序获取可共享 Uri。
     */
    private class FileSink(
        private val context: Context,
        private val resolver: ContentResolver,
        private val file: File,
        private val fileName: String,
        private val mimeType: String,
        override val stream: OutputStream,
    ) : Sink {

        override fun commit(): Uri? {
            runCatching { stream.flush() }
            runCatching { stream.close() }
            return registerInMediaStore() ?: toFileProviderUri()
        }

        override fun abort() {
            runCatching { stream.close() }
            runCatching { file.delete() }
        }

        /** 用 DATA 列登记到 MediaStore.Files（仅 API 28 及以下有效） */
        @Suppress("DEPRECATION")
        private fun registerInMediaStore(): Uri? {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) return null
            val values = ContentValues().apply {
                put(MediaStore.MediaColumns.DATA, file.absolutePath)
                put(MediaStore.MediaColumns.DISPLAY_NAME, fileName)
                put(MediaStore.MediaColumns.TITLE, fileName.substringBeforeLast('.'))
                put(MediaStore.MediaColumns.MIME_TYPE, mimeType)
                put(MediaStore.MediaColumns.SIZE, file.length())
            }
            return runCatching {
                resolver.insert(MediaStore.Files.getContentUri("external"), values)
            }.getOrNull()
        }

        /**
         * 回退方案：FileProvider。
         *
         * 需要 Manifest 中声明 `androidx.core.content.FileProvider`
         * （authority = `${applicationId}.fileprovider`）；
         * 未声明时 [FileProvider.getUriForFile] 会抛异常，此处静默降级为 null
         * （通知仍会展示，仅点击无法跳转）。
         */
        private fun toFileProviderUri(): Uri? = runCatching {
            FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", file)
        }.getOrNull()
    }

    // ============================================================
    // 文件名 / MIME
    // ============================================================

    /** 文件名优先级：调用方指定 > Content-Disposition > path 末段 */
    private fun resolveFileName(
        response: Response<ResponseBody>,
        path: String,
        displayName: String?,
    ): String {
        if (!displayName.isNullOrBlank()) return sanitizeFileName(displayName)
        val fromHeader = parseContentDispositionFileName(response.headers()["Content-Disposition"])
        if (!fromHeader.isNullOrBlank()) return sanitizeFileName(fromHeader)
        return sanitizeFileName(path.trimEnd('/').substringAfterLast('/'))
    }

    /**
     * 解析 `Content-Disposition` 中的文件名。
     *
     * 优先 RFC 5987：`filename*=UTF-8''%E4%B8%AD%E6%96%87.txt`；
     * 回退普通形式：`filename="a.txt"` / `filename=a.txt`。
     */
    private fun parseContentDispositionFileName(header: String?): String? {
        if (header.isNullOrBlank()) return null

        val encoded = Regex("filename\\*\\s*=\\s*([^;]+)", RegexOption.IGNORE_CASE).find(header)
        if (encoded != null) {
            val raw = encoded.groupValues[1].trim().trim('"')
            val value = raw.substringAfter("''", raw)
            val decoded = runCatching { URLDecoder.decode(value, "UTF-8") }.getOrNull()
            if (!decoded.isNullOrBlank()) return decoded
        }

        val plain = Regex("filename\\s*=\\s*\"?([^\";]+)\"?", RegexOption.IGNORE_CASE).find(header)
        val value = plain?.groupValues?.getOrNull(1)?.trim()?.trim('"')
        return value?.takeIf { it.isNotBlank() }
    }

    /** 去掉文件名中的非法字符（Windows/Android 通用黑名单） */
    private fun sanitizeFileName(name: String): String {
        val cleaned = name.replace(Regex("[\\\\/:*?\"<>|\r\n]"), "_").trim().trim('.')
        return cleaned.ifBlank { DEFAULT_FILE_NAME }
    }

    /** 按扩展名推断 MIME 类型 */
    private fun guessMimeByName(fileName: String): String {
        val ext = fileName.substringAfterLast('.', "")
        if (ext.isBlank()) return DEFAULT_MIME
        val mime = MimeTypeMap.getSingleton()
            .getMimeTypeFromExtension(ext.lowercase(Locale.ROOT))
        return mime ?: DEFAULT_MIME
    }

    /** 目标文件已存在时追加 " (1)"、" (2)"… 序号 */
    private fun uniqueFile(dir: File, fileName: String): File {
        var candidate = File(dir, fileName)
        if (!candidate.exists()) return candidate

        val dot = fileName.lastIndexOf('.')
        val base = if (dot > 0) fileName.substring(0, dot) else fileName
        val ext = if (dot > 0) fileName.substring(dot + 1) else ""

        var index = 1
        while (candidate.exists() && index < MAX_DUPLICATE_INDEX) {
            val suffix = if (ext.isNotEmpty()) " ($index).$ext" else " ($index)"
            candidate = File(dir, base + suffix)
            index++
        }
        return candidate
    }

    private companion object {
        /** 拷贝缓冲区：8KB */
        const val BUFFER_SIZE = 8 * 1024

        /** 通知节流：最小刷新间隔（毫秒） */
        const val THROTTLE_MS = 200L

        /** 通知节流：最小进度跨度（百分比） */
        const val PERCENT_STEP = 5

        /** 总大小未知时的进度取值（indeterminate） */
        const val PROGRESS_UNKNOWN = -1

        const val DEFAULT_FILE_NAME = "download"
        const val DEFAULT_MIME = "application/octet-stream"
        const val MAX_DUPLICATE_INDEX = 1000
    }
}
