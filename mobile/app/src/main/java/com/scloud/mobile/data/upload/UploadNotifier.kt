package com.scloud.mobile.data.upload

import android.content.Context
import com.scloud.mobile.core.NotificationHelper
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.launch

/**
 * 上传通知 — 上传侧的**薄观察者封装**。
 *
 * 不自建通知、不自建通道、不直接访问 NotificationManager，
 * 全部委托给通用化的 [NotificationHelper]（下载侧同款构建逻辑，通过可选参数切换语义）：
 * - 通道：进行中用 [NotificationHelper.CHANNEL_UPLOAD]（`scloud_upload`，IMPORTANCE_LOW）；
 *   完成/失败用 [NotificationHelper.CHANNEL_COMPLETE]（`scloud_complete`，下载与上传共用）；
 * - 分组：[NotificationHelper.GROUP_UPLOAD]，与下载通知互不折叠；
 * - 图标：`android.R.drawable.stat_sys_upload` / `stat_sys_upload_done`；
 * - 通知 ID：[notificationId]（`("upload:$key").hashCode()`），与下载侧 `path.hashCode()` 不同源，
 *   同一文件同时上传 + 下载不会互相覆盖；
 * - 权限：Android 13+ 无 POST_NOTIFICATIONS 时由 [NotificationHelper] 内部静默跳过。
 *
 * **前置条件**：宿主需在 Application / AppContainer 初始化处调用一次
 * `NotificationHelper.createChannels(context)`（幂等，内部已创建 `scloud_upload` 通道）；
 * 本类不再重复创建通道。
 *
 * 用法：
 * ```kotlin
 * // 最简：通知 key 用任务 id（快照里没有 path 字段）
 * UploadNotifier.observe(scope = viewModelScope, engine = uploadEngine, context = appContext)
 *
 * // 需要按目标路径派生通知 ID / 展示「已上传到 /dir」时，提供 taskId → 目标文件路径 的映射
 * UploadNotifier.observe(viewModelScope, uploadEngine, appContext) { taskId -> pathByTask[taskId] }
 * ```
 */
object UploadNotifier {

    /** 上传进度标题前缀（NotificationHelper 渲染为「正在上传：文件名」） */
    const val TITLE_UPLOADING = "正在上传"

    /** 上传完成标题前缀（渲染为「上传完成：文件名」） */
    const val TITLE_COMPLETE = "上传完成"

    /** 上传失败标题前缀（渲染为「上传失败：文件名」） */
    const val TITLE_FAILED = "上传失败"

    /** 不确定进度标记（哈希 / 合并阶段） */
    private const val PROGRESS_UNKNOWN = -1

    /** 取消态提示文案（与 [UploadEngine.CANCELED_MESSAGE] 一致） */
    private const val CANCELED_MESSAGE = UploadEngine.CANCELED_MESSAGE

    /**
     * 通知 ID：由目标路径（或其它稳定 key）派生。
     *
     * 与下载侧 `path.hashCode()` 不同源：下载用 `path.hashCode()`，
     * 上传用 `("upload:$key").hashCode()`，同文件同时上传 + 下载不会互相覆盖。
     */
    fun notificationId(key: String): Int = ("upload:$key").hashCode()

    /** 撤销指定 key 的通知（取消上传、清理残留进度条） */
    fun cancel(context: Context, key: String) {
        NotificationHelper.cancel(context, notificationId(key))
    }

    /**
     * 订阅 [UploadEngine.tasks] 并映射为通知。
     *
     * 行为：
     * - [UploadState.Hashing] / [UploadState.Uploading] / [UploadState.Merging] → 进度通知
     *   （哈希与合并阶段为不确定进度，展示为「正在上传…」）；
     * - [UploadState.Done] → 「上传完成」结果通知（`uri = null`，不可点击）；
     * - [UploadState.Failed] → 「上传失败 + 原因」；若原因为取消则直接撤销通知；
     * - 状态与百分比均未变化时不重复投递（去抖）；
     * - 任务从列表中移除且未到达终态时撤销其通知，避免残留进行中进度条。
     *
     * @param scope 宿主作用域（取消该作用域即停止观察）
     * @param engine 上传引擎（只读取 [UploadEngine.tasks]，不修改引擎）
     * @param context 任意 Context（内部统一降级为 applicationContext）
     * @param pathOf 任务 id → 目标文件路径；提供后通知 ID 按路径派生且完成文案显示
     *               「已上传到 /dir」，未提供则回退为任务 id
     * @return 观察任务的 [Job]
     */
    fun observe(
        scope: CoroutineScope,
        engine: UploadEngine,
        context: Context,
        pathOf: (taskId: String) -> String? = { null },
    ): Job = scope.launch(Dispatchers.Default) {
        val appContext = context.applicationContext
        // taskId → 已投递的通知 key 与状态（用于去抖与清理）
        val emitted = LinkedHashMap<String, Tracked>()

        engine.tasks.collect { tasks ->
            val alive = HashSet<String>(tasks.size)
            tasks.forEach { task ->
                alive.add(task.id)
                val previous = emitted[task.id]
                if (previous != null && previous.state == task.state) return@forEach
                val path = pathOf(task.id)
                val key = path ?: task.id
                emitted[task.id] = Tracked(key, task.state)
                render(appContext, key, path, task)
            }

            // 任务被移除且未到达终态 → 撤销通知（终态通知保留给用户查看）
            val removed = emitted.keys.filter { id -> id !in alive }
            removed.forEach { id ->
                val tracked = emitted.remove(id) ?: return@forEach
                if (!isTerminal(tracked.state)) cancel(appContext, tracked.key)
            }
        }
    }

    // ============================================================
    // 内部实现
    // ============================================================

    /** 已投递记录：通知 key + 当时的状态 */
    private class Tracked(val key: String, val state: UploadState)

    /** 状态 → NotificationHelper 调用 */
    private fun render(context: Context, key: String, path: String?, task: UploadTaskState) {
        val id = notificationId(key)
        when (val state = task.state) {
            UploadState.Idle -> Unit
            UploadState.Hashing -> showProgress(context, id, task.name, PROGRESS_UNKNOWN)
            is UploadState.Uploading -> showProgress(context, id, task.name, state.percent)
            UploadState.Merging -> showProgress(context, id, task.name, PROGRESS_UNKNOWN)
            UploadState.Done -> NotificationHelper.showComplete(
                context,
                id,
                task.name,
                uri = null,
                title = TITLE_COMPLETE,
                text = if (path != null) "已上传到 ${parentOf(path)}" else "已上传完成",
                icon = android.R.drawable.stat_sys_upload_done,
                group = NotificationHelper.GROUP_UPLOAD,
            )
            is UploadState.Failed -> {
                if (state.message == CANCELED_MESSAGE) {
                    cancel(context, key)
                } else {
                    NotificationHelper.showError(
                        context,
                        id,
                        task.name,
                        state.message,
                        title = TITLE_FAILED,
                        icon = android.R.drawable.stat_sys_upload_done,
                        group = NotificationHelper.GROUP_UPLOAD,
                    )
                }
            }
        }
    }

    /** 进行中进度通知（走 scloud_upload 低优先级通道） */
    private fun showProgress(context: Context, id: Int, fileName: String, percent: Int) {
        NotificationHelper.showProgress(
            context,
            id,
            fileName,
            percent,
            channelId = NotificationHelper.CHANNEL_UPLOAD,
            title = TITLE_UPLOADING,
            icon = android.R.drawable.stat_sys_upload,
            group = NotificationHelper.GROUP_UPLOAD,
        )
    }

    /** 目标文件路径 → 所在目录（用于「已上传到 /dir」文案） */
    private fun parentOf(path: String): String = path.substringBeforeLast('/').ifEmpty { "/" }

    /** 是否已到达终态（完成 / 失败） */
    private fun isTerminal(state: UploadState): Boolean =
        state is UploadState.Done || state is UploadState.Failed
}
