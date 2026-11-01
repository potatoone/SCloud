package com.scloud.mobile.ui.screens.preview

import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.initializer
import androidx.lifecycle.viewmodel.viewModelFactory
import com.scloud.mobile.SCloudApp
import com.scloud.mobile.core.ServerConfig
import com.scloud.mobile.data.api.FileApi
import com.scloud.mobile.data.model.ApiResult
import com.scloud.mobile.data.model.FileNode
import com.scloud.mobile.data.repo.SessionRepository
import kotlinx.coroutines.Job
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch
import java.net.URLEncoder

/**
 * 文件在线预览 ViewModel。
 *
 * 职责：
 * 1. 按扩展名/MIME 判定预览类型 [PreviewKind]；
 * 2. 图片/视频/音频 → 先换「媒体票据」[FileApi.mediaTicket]，再拼免鉴权 URL 交给
 *    ExoPlayer / Coil（原生媒体栈无法携带 Authorization 头，故用 URL 票据）；
 * 3. 文本 → [FileApi.getContent] 拉取纯文本；
 * 4. 其余类型标记 [PreviewKind.UNSUPPORTED]，由 UI 给出提示。
 */

/** 预览类型 */
enum class PreviewKind {
    /** 图片（Coil 加载 + 双指缩放） */
    IMAGE,

    /** 视频（ExoPlayer + PlayerView） */
    VIDEO,

    /** 音频（ExoPlayer 无界面播放 + 自绘控制条） */
    AUDIO,

    /** 文本（等宽字体只读展示） */
    TEXT,

    /** 不支持在线预览 */
    UNSUPPORTED,
}

/** 预览页状态 */
data class PreviewUiState(
    /** 是否正在加载票据或文本内容 */
    val loading: Boolean = false,

    /** 错误信息；null 表示无错误 */
    val error: String? = null,

    /** 媒体票据（图片/视频/音频有效） */
    val ticket: String? = null,

    /** 文本文件内容（[PreviewKind.TEXT] 有效） */
    val textContent: String = "",

    /** 当前预览类型 */
    val kind: PreviewKind = PreviewKind.UNSUPPORTED,
)

class PreviewViewModel(
    private val fileApi: FileApi,
    private val serverConfig: ServerConfig,
) : ViewModel() {

    companion object {
        /** 手动 DI 工厂（与 FilesViewModel.Factory 同构：从 SCloudApp 容器取依赖） */
        val Factory: ViewModelProvider.Factory = viewModelFactory {
            initializer {
                val app =
                    this[ViewModelProvider.AndroidViewModelFactory.APPLICATION_KEY] as SCloudApp
                PreviewViewModel(
                    fileApi = app.container.fileApi,
                    serverConfig = app.container.serverConfig,
                )
            }
        }

        /** 图片扩展名（不含 svg/heic：Coil 未引入 svg 解码器，heic 在低版本系统无法解码） */
        private val IMAGE_EXTS =
            setOf("jpg", "jpeg", "png", "gif", "webp", "bmp", "ico", "avif", "tif", "tiff")

        /** 视频扩展名 */
        private val VIDEO_EXTS =
            setOf("mp4", "mkv", "avi", "mov", "wmv", "flv", "webm", "m4v", "mpg", "mpeg", "3gp")

        /** 音频扩展名 */
        private val AUDIO_EXTS = setOf("mp3", "flac", "wav", "aac", "ogg", "m4a", "wma", "opus", "aiff")

        /** 文本扩展名（与后端文本 viewer 的只读预览保持一致） */
        private val TEXT_EXTS = setOf(
            "txt", "md", "json", "xml", "yaml", "yml", "ini", "conf", "log", "csv",
            "html", "css", "js", "ts", "py", "go", "java", "kt", "sh", "sql",
            "c", "h", "cpp", "hpp", "cs", "rs", "php", "rb", "vue", "jsx", "tsx",
            "swift", "scala", "toml", "properties", "gitignore", "dockerfile", "gradle",
        )
    }

    private val _state = MutableStateFlow(PreviewUiState())
    val state: StateFlow<PreviewUiState> = _state

    /** 当前加载任务；文件切换时取消上一次，避免旧结果覆盖新状态 */
    private var loadJob: Job? = null

    /**
     * 加载预览。
     *
     * @param node 目标文件节点（目录会直接落到 [PreviewKind.UNSUPPORTED]）
     */
    fun load(node: FileNode) {
        loadJob?.cancel()
        val kind = resolveKind(node)
        _state.value = PreviewUiState(
            loading = kind != PreviewKind.UNSUPPORTED,
            kind = kind,
        )
        if (kind == PreviewKind.UNSUPPORTED) return

        loadJob = viewModelScope.launch {
            try {
                when (kind) {
                    PreviewKind.TEXT -> {
                        val content = unwrap { fileApi.getContent(node.path) }
                        ensureActive()
                        _state.value = _state.value.copy(loading = false, textContent = content.content)
                    }

                    PreviewKind.IMAGE, PreviewKind.VIDEO, PreviewKind.AUDIO -> {
                        val ticket = unwrap { fileApi.mediaTicket(node.path) }
                        ensureActive()
                        _state.value = _state.value.copy(loading = false, ticket = ticket.ticket)
                    }

                    PreviewKind.UNSUPPORTED -> Unit
                }
            } catch (e: Exception) {
                // 取消属于正常流程，不写成错误态
                if (e is kotlinx.coroutines.CancellationException) throw e
                ensureActive()
                val message = e.message
                _state.value = _state.value.copy(
                    loading = false,
                    error = if (message.isNullOrBlank()) "预览失败" else message,
                )
            }
        }
    }

    /**
     * 拼装媒体预览地址：`{serverUrl}/api/v1/preview?path={urlEncode(path)}&ticket={ticket}`。
     *
     * 该地址由 ExoPlayer / Coil 直接发起（支持 Range 流式与 seek），不经过 Retrofit，
     * 因此无法携带 Authorization 头，鉴权完全依赖票据参数。
     */
    fun previewUrl(path: String, ticket: String): String {
        val base = serverConfig.serverUrl.value.trim().trimEnd('/')
        return "$base/api/v1/preview?path=${urlEncode(path)}&ticket=${urlEncode(ticket)}"
    }

    /** URL 编码（空格转 %20 语义由 URLEncoder 的 + 表达，后端 Query 解析可正确还原） */
    private fun urlEncode(value: String): String =
        URLEncoder.encode(value, Charsets.UTF_8.name())

    /** 解包 ApiResult：code != 0 时抛业务异常（与仓库层一致） */
    private inline fun <T> unwrap(block: () -> ApiResult<T>): T {
        val result = block()
        if (!result.isSuccess) throw SessionRepository.ApiException(result.code, result.message)
        return result.data ?: throw SessionRepository.ApiException(result.code, "响应缺少数据")
    }

    /**
     * 判定预览类型：优先按 MIME 前缀（后端返回更权威），其次回退到扩展名。
     * 目录与 PDF / Office 等未接入的类型统一为 [PreviewKind.UNSUPPORTED]。
     */
    private fun resolveKind(node: FileNode): PreviewKind {
        if (node.isDir) return PreviewKind.UNSUPPORTED
        val ext = node.ext.trim().lowercase()
        val mime = node.mime.trim().lowercase()
        return when {
            mime.startsWith("image/") || ext in IMAGE_EXTS -> PreviewKind.IMAGE
            mime.startsWith("video/") || ext in VIDEO_EXTS -> PreviewKind.VIDEO
            mime.startsWith("audio/") || ext in AUDIO_EXTS -> PreviewKind.AUDIO
            mime.startsWith("text/") || ext in TEXT_EXTS -> PreviewKind.TEXT
            else -> PreviewKind.UNSUPPORTED
        }
    }
}
