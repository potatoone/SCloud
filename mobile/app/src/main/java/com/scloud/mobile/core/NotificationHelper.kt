package com.scloud.mobile.core

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.webkit.MimeTypeMap
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import java.util.Locale

/**
 * 通知工具 — 下载/上传进度与结果的统一出口。
 *
 * 设计要点：
 * 1. 全部为静态方法（[Context] 由调用方传入），不持有任何状态，便于在
 *    `DownloadManager` / `UploadEngine` 观察者（后台协程）与 UI 层共用；
 * 2. 三个通知通道：
 *    - [CHANNEL_DOWNLOAD]（IMPORTANCE_LOW）：下载进行中进度，无声音无振动；
 *    - [CHANNEL_UPLOAD]（IMPORTANCE_LOW）：上传进行中进度，无声音无振动；
 *    - [CHANNEL_COMPLETE]（IMPORTANCE_DEFAULT）：下载/上传完成与失败结果提示；
 * 3. Android 13（API 33）起通知为运行时权限，调用方应先通过 [hasPermission]
 *    判断并在需要时申请 [Manifest.permission.POST_NOTIFICATIONS]；本工具类内部
 *    也会做一次兜底判断，无权限时静默跳过而不是抛异常；
 * 4. 文案/图标/分组/通道均为**带默认值的可选参数**：默认即「下载」语义，
 *    `DownloadManager` 零改动即可正常工作；其它业务（如上传）复用时只需覆盖
 *    title/text/icon/group/channelId，无需重复实现通知构建逻辑。
 *
 * 与上传通知的关系：上传侧 `data/upload/UploadNotifier.kt` 是**薄观察者**，
 * 不自建通知、不直接访问 NotificationManager，通道与分组常量全部取自本类
 * （[CHANNEL_UPLOAD] / [GROUP_UPLOAD]），并由本类 [createChannels] 统一创建，
 * 避免同一 channelId 出现两个归属方。
 *
 * 注意：minSdk 26，因此通知通道（API 26 引入）无需再做版本分支。
 */
object NotificationHelper {

    /** 下载进度通道 ID */
    const val CHANNEL_DOWNLOAD = "scloud_download"

    /** 上传进度通道 ID（与下载进度分开，便于用户分别静音） */
    const val CHANNEL_UPLOAD = "scloud_upload"

    /** 下载/上传完成与失败通道 ID */
    const val CHANNEL_COMPLETE = "scloud_complete"

    /** 下载通知分组 key（多条下载在通知栏内折叠为一组） */
    const val GROUP_DOWNLOAD = "scloud_download_group"

    /** 上传通知分组 key（与下载通知互不折叠） */
    const val GROUP_UPLOAD = "scloud_upload_group"

    // ============================================================
    // 通道与权限
    // ============================================================

    /**
     * 创建通知通道（下载进度 / 上传进度 / 完成与失败）。
     *
     * 通道创建是幂等操作（重复调用仅更新描述，不会重置用户设置），
     * 可在 Application 启动时或首次传输前安全调用。
     */
    fun createChannels(context: Context) {
        val manager = context.getSystemService(NotificationManager::class.java) ?: return

        val downloadProgressChannel = NotificationChannel(
            CHANNEL_DOWNLOAD,
            "下载进度",
            NotificationManager.IMPORTANCE_LOW,
        ).apply {
            description = "文件下载进行中的进度提示"
            setSound(null, null)
            enableVibration(false)
        }

        val uploadProgressChannel = NotificationChannel(
            CHANNEL_UPLOAD,
            "上传进度",
            NotificationManager.IMPORTANCE_LOW,
        ).apply {
            description = "文件上传进行中的进度提示"
            setSound(null, null)
            enableVibration(false)
        }

        val completeChannel = NotificationChannel(
            CHANNEL_COMPLETE,
            "下载完成",
            NotificationManager.IMPORTANCE_DEFAULT,
        ).apply {
            description = "文件下载/上传完成或失败的结果提示"
        }

        manager.createNotificationChannel(downloadProgressChannel)
        manager.createNotificationChannel(uploadProgressChannel)
        manager.createNotificationChannel(completeChannel)
    }

    /**
     * 是否具备发布通知的权限。
     *
     * - Android 13（API 33）以下：通知默认可用，直接返回 true；
     * - Android 13 及以上：需运行时授予 POST_NOTIFICATIONS。
     */
    fun hasPermission(context: Context): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return true
        return ContextCompat.checkSelfPermission(
            context,
            Manifest.permission.POST_NOTIFICATIONS,
        ) == PackageManager.PERMISSION_GRANTED
    }

    // ============================================================
    // 进度 / 完成 / 失败
    // ============================================================

    /**
     * 显示（或更新）传输进度通知（默认语义为「下载」）。
     *
     * @param id 通知 ID，同一文件需复用同一 ID 才能原地更新；
     *           `DownloadManager` 使用 `path.hashCode()`。
     * @param fileName 展示给用户的文件名
     * @param percent 0..100 的百分比；**小于 0 表示 indeterminate**
     *                （总大小未知时使用）
     * @param title 标题前缀，最终展示为 `title：fileName`；上传侧传「正在上传」
     * @param icon 状态栏小图标；上传侧传 `android.R.drawable.stat_sys_upload`
     * @param group 通知分组 key；传 null 表示不分组
     */
    fun showProgress(
        context: Context,
        id: Int,
        fileName: String,
        percent: Int,
        channelId: String = CHANNEL_DOWNLOAD,
        title: String = "正在下载",
        icon: Int = android.R.drawable.stat_sys_download,
        group: String? = GROUP_DOWNLOAD,
    ) {
        val indeterminate = percent < 0
        val shown = percent.coerceIn(0, 100)
        val text = if (indeterminate) "$title…" else "已完成 $shown%"

        val notification = NotificationCompat.Builder(context, channelId)
            .setSmallIcon(icon)
            .setContentTitle("$title：$fileName")
            .setContentText(text)
            .setProgress(100, shown, indeterminate)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setCategory(NotificationCompat.CATEGORY_PROGRESS)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .apply { if (group != null) setGroup(group) }
            .build()

        notifySafe(context, id, notification)
    }

    /**
     * 显示传输完成通知（默认语义为「下载」）。
     *
     * 点击通知用 `ACTION_VIEW` 调起系统/第三方应用打开文件，
     * 并携带 [Intent.FLAG_GRANT_READ_URI_PERMISSION] 授予临时读权限，
     * 兼容 `content://`（MediaStore / FileProvider）Uri。
     *
     * @param uri 本地文件 Uri；为 null 时通知不可点击（仅作结果提示），
     *            此时 [text] 应避免使用「点击查看」之类文案
     * @param title 标题前缀，最终展示为 `title：fileName`；上传侧传「上传完成」
     * @param text 正文文案；上传侧传「已上传到 /path」等
     */
    fun showComplete(
        context: Context,
        id: Int,
        fileName: String,
        uri: Uri?,
        channelId: String = CHANNEL_COMPLETE,
        title: String = "下载完成",
        text: String = "已保存到下载目录，点击查看",
        icon: Int = android.R.drawable.stat_sys_download_done,
        group: String? = GROUP_DOWNLOAD,
    ) {
        val mime = uri?.let { guessMime(context, it, fileName) } ?: guessMimeByName(fileName)
        val contentIntent = uri?.let { buildViewPendingIntent(context, id, it, mime) }

        val notification = NotificationCompat.Builder(context, channelId)
            .setSmallIcon(icon)
            .setContentTitle("$title：$fileName")
            .setContentText(text)
            .setContentIntent(contentIntent)
            .setAutoCancel(true)
            .setOngoing(false)
            .setProgress(0, 0, false)
            .setCategory(NotificationCompat.CATEGORY_STATUS)
            .apply { if (group != null) setGroup(group) }
            .build()

        notifySafe(context, id, notification)
    }

    /**
     * 显示传输失败通知（默认语义为「下载」）。
     *
     * @param title 标题前缀，最终展示为 `title：fileName`；上传侧传「上传失败」
     */
    fun showError(
        context: Context,
        id: Int,
        fileName: String,
        message: String,
        channelId: String = CHANNEL_COMPLETE,
        title: String = "下载失败",
        icon: Int = android.R.drawable.stat_sys_download_done,
        group: String? = GROUP_DOWNLOAD,
    ) {
        val notification = NotificationCompat.Builder(context, channelId)
            .setSmallIcon(icon)
            .setContentTitle("$title：$fileName")
            .setContentText(message)
            .setOngoing(false)
            .setAutoCancel(true)
            .setProgress(0, 0, false)
            .setCategory(NotificationCompat.CATEGORY_ERROR)
            .apply { if (group != null) setGroup(group) }
            .build()

        notifySafe(context, id, notification)
    }

    /** 取消（移除）指定 ID 的通知，用于「下载被取消」场景 */
    fun cancel(context: Context, id: Int) {
        runCatching { NotificationManagerCompat.from(context).cancel(id) }
    }

    // ============================================================
    // 内部实现
    // ============================================================

    /** 构造「打开文件」的 PendingIntent */
    private fun buildViewPendingIntent(context: Context, id: Int, uri: Uri, mime: String): PendingIntent {
        val intent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, mime)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        return PendingIntent.getActivity(context, id, intent, flags)
    }

    /** 无权限时静默跳过，避免 SecurityException 打断下载流程 */
    private fun notifySafe(context: Context, id: Int, notification: Notification) {
        if (!hasPermission(context)) return
        runCatching { NotificationManagerCompat.from(context).notify(id, notification) }
    }

    /** 优先用 ContentResolver 查询真实 MIME，回退按扩展名推断 */
    private fun guessMime(context: Context, uri: Uri, fileName: String): String {
        val fromResolver = runCatching { context.contentResolver.getType(uri) }.getOrNull()
        if (!fromResolver.isNullOrBlank()) return fromResolver
        return guessMimeByName(fileName)
    }

    /** 按扩展名推断 MIME */
    private fun guessMimeByName(fileName: String): String {
        val ext = fileName.substringAfterLast('.', "")
        if (ext.isBlank()) return "application/octet-stream"
        val mime = MimeTypeMap.getSingleton()
            .getMimeTypeFromExtension(ext.lowercase(Locale.ROOT))
        return mime ?: "application/octet-stream"
    }
}
