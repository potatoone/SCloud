package com.scloud.mobile.ui.components

import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.InsertDriveFile
import androidx.compose.material.icons.filled.Archive
import androidx.compose.material.icons.filled.ContentCopy
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.Download
import androidx.compose.material.icons.filled.DriveFileMove
import androidx.compose.material.icons.filled.Edit
import androidx.compose.material.icons.filled.Favorite
import androidx.compose.material.icons.filled.FavoriteBorder
import androidx.compose.material.icons.filled.Folder
import androidx.compose.material.icons.filled.Info
import androidx.compose.material.icons.filled.Unarchive
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.ListItem
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import android.Manifest
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.content.ContextCompat
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.scloud.mobile.SCloudApp
import com.scloud.mobile.data.api.FileApi
import com.scloud.mobile.data.model.ApiResult
import com.scloud.mobile.data.model.FileNode
import com.scloud.mobile.data.model.FileProperties
import com.scloud.mobile.ui.screens.files.formatSize
import com.scloud.mobile.ui.theme.CategoryArchive
import com.scloud.mobile.ui.theme.CategoryAudio
import com.scloud.mobile.ui.theme.CategoryCode
import com.scloud.mobile.ui.theme.CategoryDoc
import com.scloud.mobile.ui.theme.CategoryImage
import com.scloud.mobile.ui.theme.CategoryOther
import com.scloud.mobile.ui.theme.CategoryPdf
import com.scloud.mobile.ui.theme.CategorySheet
import com.scloud.mobile.ui.theme.CategorySlide
import com.scloud.mobile.ui.theme.CategoryVideo
import kotlinx.coroutines.launch

/**
 * 文件操作面板与操作执行宿主。
 *
 * - [FileAction]：底部动作面板（[FileActionSheet]）回调的操作枚举；
 * - [FileActionSheet]：纯展示的 M3 ModalBottomSheet，按文件类型隐藏不适用项；
 * - [FileActionHost]：面板 + 二次输入/确认对话框 + 详情弹窗 + FileApi 调用，
 *   供最近/搜索等列表页复用（页面只需提供 node 与两个回调）。
 */

/** 文件操作类型 */
sealed class FileAction {
    /** 下载 */
    data object Download : FileAction()

    /** 收藏 / 取消收藏（同一入口，由 isFavorite 决定语义） */
    data object Favorite : FileAction()

    /** 重命名 */
    data object Rename : FileAction()

    /** 复制到目标目录 */
    data object Copy : FileAction()

    /** 移动到目标目录 */
    data object Move : FileAction()

    /** 压缩为 ZIP */
    data object Zip : FileAction()

    /** 解压（仅压缩包可见） */
    data object Unzip : FileAction()

    /** 查看详情（GET /files/properties） */
    data object Detail : FileAction()

    /** 删除（移入回收站） */
    data object Delete : FileAction()
}

// ============================================================
// 分类（与 FilesScreen 的 classify 等价，独立实现以避免改动共享文件）
// ============================================================

/** 文件分类 */
internal enum class NodeKind { DIR, IMAGE, VIDEO, AUDIO, DOC, SHEET, SLIDE, PDF, CODE, ARCHIVE, OTHER }

private val ARCHIVE_EXTS = setOf("zip", "rar", "7z", "tar", "gz", "bz2", "tgz", "xz", "iso")
private val CODE_EXTS = setOf(
    "js", "ts", "json", "html", "css", "go", "py", "java", "kt", "c", "cpp", "rs", "sh",
    "yaml", "yml", "xml", "sql",
)
private val IMAGE_EXTS = setOf("jpg", "jpeg", "png", "gif", "webp", "bmp", "svg", "ico", "heic")
private val VIDEO_EXTS = setOf("mp4", "mkv", "avi", "mov", "wmv", "flv", "webm")
private val AUDIO_EXTS = setOf("mp3", "flac", "wav", "aac", "ogg", "m4a", "wma")
private val SHEET_EXTS = setOf("xls", "xlsx", "csv", "ods")
private val SLIDE_EXTS = setOf("ppt", "pptx", "odp")
private val DOC_EXTS = setOf("doc", "docx", "txt", "md", "rtf", "odt")

/** 按 type/ext 判定分类 */
internal fun kindOf(node: FileNode): NodeKind {
    if (node.isDir) return NodeKind.DIR
    val ext = node.ext.lowercase()
    return when (ext) {
        in ARCHIVE_EXTS -> NodeKind.ARCHIVE
        in IMAGE_EXTS -> NodeKind.IMAGE
        in VIDEO_EXTS -> NodeKind.VIDEO
        in AUDIO_EXTS -> NodeKind.AUDIO
        "pdf" -> NodeKind.PDF
        in SHEET_EXTS -> NodeKind.SHEET
        in SLIDE_EXTS -> NodeKind.SLIDE
        in CODE_EXTS -> NodeKind.CODE
        in DOC_EXTS -> NodeKind.DOC
        else -> NodeKind.OTHER
    }
}

/** 是否为压缩包（决定"解压"入口是否可见） */
internal fun isArchive(node: FileNode): Boolean = kindOf(node) == NodeKind.ARCHIVE

/** 分类 → 图标底色 */
@Composable
internal fun kindColor(kind: NodeKind): Color = when (kind) {
    NodeKind.DIR -> MaterialTheme.colorScheme.primary
    NodeKind.IMAGE -> CategoryImage
    NodeKind.VIDEO -> CategoryVideo
    NodeKind.AUDIO -> CategoryAudio
    NodeKind.DOC -> CategoryDoc
    NodeKind.SHEET -> CategorySheet
    NodeKind.SLIDE -> CategorySlide
    NodeKind.PDF -> CategoryPdf
    NodeKind.CODE -> CategoryCode
    NodeKind.ARCHIVE -> CategoryArchive
    NodeKind.OTHER -> CategoryOther
}

/** 文件类型角标：分类色圆角底 + 文件夹/文件图标 */
@Composable
fun FileTypeIcon(node: FileNode, modifier: Modifier = Modifier) {
    val kind = kindOf(node)
    val tint = kindColor(kind)
    Surface(
        shape = RoundedCornerShape(10.dp),
        color = tint.copy(alpha = 0.15f),
        modifier = modifier.size(44.dp),
    ) {
        Box(contentAlignment = Alignment.Center) {
            Icon(
                imageVector = if (kind == NodeKind.DIR) {
                    Icons.Filled.Folder
                } else {
                    Icons.AutoMirrored.Filled.InsertDriveFile
                },
                contentDescription = null,
                tint = tint,
                modifier = Modifier.size(24.dp),
            )
        }
    }
}

// ============================================================
// 底部动作面板
// ============================================================

/**
 * 文件操作底部面板。
 *
 * 按文件类型裁剪入口：
 * - 目录：无"下载"、"解压"；
 * - 压缩包（zip/rar/7z…）：额外显示"解压"；
 * - 其余：全部适用项。
 *
 * @param node       操作对象
 * @param isFavorite 当前收藏状态（决定"收藏 / 取消收藏"文案）
 * @param onDismiss  关闭面板
 * @param onAction   操作回调
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun FileActionSheet(
    node: FileNode,
    isFavorite: Boolean = false,
    onDismiss: () -> Unit,
    onAction: (FileAction) -> Unit,
) {
    val sheetState = rememberModalBottomSheetState()
    val archive = isArchive(node)

    ModalBottomSheet(onDismissRequest = onDismiss, sheetState = sheetState) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(bottom = 24.dp),
        ) {
            // 头部：文件名 + 类型/大小
            ListItem(
                headlineContent = {
                    Text(
                        node.name,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                        style = MaterialTheme.typography.titleMedium,
                    )
                },
                supportingContent = {
                    Text(
                        if (node.isDir) "文件夹" else "${formatSize(node.size)} · ${node.ext.ifBlank { "文件" }}",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                },
                leadingContent = { FileTypeIcon(node) },
            )
            HorizontalDivider()

            if (!node.isDir) {
                ActionItem(Icons.Filled.Download, "下载") { onAction(FileAction.Download) }
            }
            ActionItem(
                icon = if (isFavorite) Icons.Filled.Favorite else Icons.Filled.FavoriteBorder,
                text = if (isFavorite) "取消收藏" else "收藏",
            ) { onAction(FileAction.Favorite) }
            ActionItem(Icons.Filled.Edit, "重命名") { onAction(FileAction.Rename) }
            ActionItem(Icons.Filled.ContentCopy, "复制到…") { onAction(FileAction.Copy) }
            ActionItem(Icons.Filled.DriveFileMove, "移动到…") { onAction(FileAction.Move) }
            if (archive) {
                ActionItem(Icons.Filled.Unarchive, "解压到当前目录") { onAction(FileAction.Unzip) }
            }
            ActionItem(Icons.Filled.Archive, "压缩为 ZIP") { onAction(FileAction.Zip) }
            ActionItem(Icons.Filled.Info, "详情") { onAction(FileAction.Detail) }
            ActionItem(Icons.Filled.Delete, "删除", danger = true) { onAction(FileAction.Delete) }
        }
    }
}

/** 面板操作项 */
@Composable
private fun ActionItem(
    icon: ImageVector,
    text: String,
    danger: Boolean = false,
    onClick: () -> Unit,
) {
    val color = if (danger) MaterialTheme.colorScheme.error else Color.Unspecified
    ListItem(
        modifier = Modifier.clickable(onClick = onClick),
        leadingContent = {
            Icon(
                imageVector = icon,
                contentDescription = null,
                tint = if (danger) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant,
            )
        },
        headlineContent = { Text(text, color = color) },
    )
}

/** 默认压缩包名：目录用原目录名，文件去掉原扩展名后补 .zip */
private fun defaultZipName(node: FileNode): String {
    val base = if (node.isDir) node.name else node.name.substringBeforeLast('.').ifBlank { node.name }
    return "$base.zip"
}

// ============================================================
// 操作执行宿主
// ============================================================

/**
 * 文件操作宿主：底部动作面板 + 二次确认/输入对话框 + 详情弹窗 + FileApi 调用。
 *
 * 列表页用法：维护一个 `selected: FileNode?` 状态，非空时渲染本宿主；
 * 操作成功通过 [onChanged] 通知刷新，失败信息通过 [onMessage] 交给页面弹 Toast。
 *
 * @param node        当前操作对象；null 时不显示任何内容
 * @param isFavorite  该文件的收藏状态
 * @param onMessage   提示文案回调（页面统一 Toast）
 * @param onChanged   操作成功回调（页面刷新列表）
 * @param onDismiss   关闭宿主（页面把 selected 置空）
 * @param onDownload  下载回调；不传时点击"下载"仅提示"下载功能开发中"
 * @param onFavoriteToggled 收藏成功后回调（新状态），便于页面同步本地收藏集合
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun FileActionHost(
    node: FileNode?,
    isFavorite: Boolean = false,
    onMessage: (String) -> Unit,
    onChanged: () -> Unit,
    onDismiss: () -> Unit,
    onDownload: ((FileNode) -> Unit)? = null,
    onFavoriteToggled: (FileNode, Boolean) -> Unit = { _, _ -> },
) {
    val context = LocalContext.current
    val fileApi = remember { (context.applicationContext as SCloudApp).container.fileApi }
    val scope = rememberCoroutineScope()
    var pending by remember { mutableStateOf<FileAction?>(null) }
    var busy by remember { mutableStateOf(false) }

    // Android 13+ 下载进度通知需要先申请权限；用户拒绝也继续下载（仅不弹通知）
    val notificationPermissionLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.RequestPermission(),
    ) { _ -> /* 结果不影响下载流程 */ }

    // API 26-28 写公共下载目录需 WRITE_EXTERNAL_STORAGE；拒绝也继续（回退应用私有目录）
    var pendingDownload by remember { mutableStateOf<FileNode?>(null) }
    val legacyStoragePermissionLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.RequestPermission(),
    ) { _ ->
        val waiting = pendingDownload
        pendingDownload = null
        if (waiting != null) onDownload?.invoke(waiting)
    }

    /**
     * 触发下载前申请通知权限（Android 13+）。
     * 未授予时下载照常完成，只是不显示进度通知。
     */
    fun requestNotificationPermissionIfNeeded() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            notificationPermissionLauncher.launch(android.Manifest.permission.POST_NOTIFICATIONS)
        }
    }

    val target = node ?: return

    /** 执行需要网络的操作：成功提示 + 刷新，失败提示原因，最后关闭宿主 */
    fun run(action: FileAction, arg: String, okMessage: String) {
        pending = null
        busy = true
        scope.launch {
            val result = fileApi.execute(action, target, arg, isFavorite)
            busy = false
            if (result.isSuccess) {
                onMessage(okMessage)
                if (action == FileAction.Favorite) onFavoriteToggled(target, !isFavorite)
                onChanged()
            } else {
                onMessage(result.exceptionOrNull()?.message?.takeIf { it.isNotBlank() } ?: "操作失败")
            }
            onDismiss()
        }
    }

    when {
        busy -> Unit // 请求进行中：不显示任何浮层
        pending == null -> {
            FileActionSheet(
                node = target,
                isFavorite = isFavorite,
                onDismiss = onDismiss,
                onAction = { action ->
                    when (action) {
                        FileAction.Download -> {
                            val handler = onDownload
                            if (handler != null) {
                                requestNotificationPermissionIfNeeded()
                                val needsLegacyStorage = Build.VERSION.SDK_INT < Build.VERSION_CODES.Q &&
                                    ContextCompat.checkSelfPermission(
                                        context,
                                        Manifest.permission.WRITE_EXTERNAL_STORAGE,
                                    ) != PackageManager.PERMISSION_GRANTED
                                if (needsLegacyStorage) {
                                    pendingDownload = target
                                    legacyStoragePermissionLauncher.launch(
                                        Manifest.permission.WRITE_EXTERNAL_STORAGE,
                                    )
                                } else {
                                    handler(target)
                                }
                                onDismiss()
                            } else {
                                onMessage("下载功能开发中")
                            }
                        }

                        FileAction.Favorite -> {
                            run(action, "", if (isFavorite) "已取消收藏" else "已收藏")
                        }

                        FileAction.Rename,
                        FileAction.Copy,
                        FileAction.Move,
                        FileAction.Zip,
                        FileAction.Unzip,
                        FileAction.Delete,
                        FileAction.Detail,
                        -> pending = action
                    }
                },
            )
        }

        pending == FileAction.Rename -> {
            InputDialog(
                title = "重命名",
                label = "新名称",
                initialValue = target.name,
                confirmText = "确定",
                onConfirm = { run(FileAction.Rename, it, "重命名成功") },
                onDismiss = { pending = null; onDismiss() },
            )
        }

        pending == FileAction.Copy -> {
            InputDialog(
                title = "复制到",
                label = "目标目录路径",
                initialValue = target.parentPath,
                confirmText = "复制",
                onConfirm = { run(FileAction.Copy, it, "已复制") },
                onDismiss = { pending = null; onDismiss() },
            )
        }

        pending == FileAction.Move -> {
            InputDialog(
                title = "移动到",
                label = "目标目录路径",
                initialValue = target.parentPath,
                confirmText = "移动",
                onConfirm = { run(FileAction.Move, it, "已移动") },
                onDismiss = { pending = null; onDismiss() },
            )
        }

        pending == FileAction.Zip -> {
            InputDialog(
                title = "压缩为 ZIP",
                label = "压缩包名称",
                initialValue = defaultZipName(target),
                confirmText = "压缩",
                onConfirm = { run(FileAction.Zip, it, "压缩任务已提交") },
                onDismiss = { pending = null; onDismiss() },
            )
        }

        pending == FileAction.Unzip -> {
            ConfirmDialog(
                title = "解压",
                message = "确定将「${target.name}」解压到 ${target.parentPath.ifBlank { "/" }} 吗？",
                confirmText = "解压",
                onConfirm = { run(FileAction.Unzip, "", "解压任务已提交") },
                onDismiss = { pending = null; onDismiss() },
            )
        }

        pending == FileAction.Delete -> {
            ConfirmDialog(
                title = "删除",
                message = "确定删除「${target.name}」吗？文件将移入回收站。",
                confirmText = "删除",
                danger = true,
                onConfirm = { run(FileAction.Delete, "", "已移入回收站") },
                onDismiss = { pending = null; onDismiss() },
            )
        }

        pending == FileAction.Detail -> {
            FileDetailDialog(
                node = target,
                onDismiss = { pending = null; onDismiss() },
            )
        }
    }
}

/** 解包 ApiResult：code != 0 视为失败 */
private fun ApiResult<*>.requireSuccess() {
    if (!isSuccess) throw IllegalStateException(message.ifBlank { "操作失败（code=$code）" })
}

/**
 * 执行具体文件操作。
 *
 * @return Result：成功为 success；失败携带可读原因（业务 message 或异常 message）
 */
private suspend fun FileApi.execute(
    action: FileAction,
    node: FileNode,
    arg: String,
    isFavorite: Boolean,
): Result<Unit> = runCatching {
    when (action) {
        FileAction.Favorite -> {
            val res = if (isFavorite) {
                removeFavorite(node.path)
            } else {
                addFavorite(FileApi.FavoriteReq(node.path))
            }
            res.requireSuccess()
        }

        FileAction.Rename -> rename(FileApi.RenameReq(node.path, arg)).requireSuccess()
        FileAction.Copy -> copy(FileApi.CopyMoveReq(listOf(node.path), arg)).requireSuccess()
        FileAction.Move -> move(FileApi.CopyMoveReq(listOf(node.path), arg)).requireSuccess()
        FileAction.Zip -> zip(FileApi.ZipReq(listOf(node.path), arg)).requireSuccess()
        FileAction.Unzip -> unzip(FileApi.UnzipReq(node.path)).requireSuccess()
        FileAction.Delete -> delete(FileApi.DeleteReq(listOf(node.path))).requireSuccess()
        FileAction.Download, FileAction.Detail -> Unit // 由宿主/调用方处理
    }
}

// ============================================================
// 详情弹窗
// ============================================================

/** 文件详情：拉取 GET /files/properties 展示元信息 */
@Composable
private fun FileDetailDialog(node: FileNode, onDismiss: () -> Unit) {
    val context = LocalContext.current
    val fileApi = remember { (context.applicationContext as SCloudApp).container.fileApi }
    var props by remember { mutableStateOf<FileProperties?>(null) }
    var error by remember { mutableStateOf<String?>(null) }

    LaunchedEffect(node.path) {
        val result = runCatching { fileApi.properties(node.path) }
        val res = result.getOrNull()
        props = res?.takeIf { it.isSuccess }?.data
        if (props == null) {
            error = res?.message?.takeIf { it.isNotBlank() }
                ?: result.exceptionOrNull()?.message?.takeIf { it.isNotBlank() }
                ?: "加载详情失败"
        }
    }

    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("文件详情") },
        text = {
            val p = props
            if (p == null) {
                Text(error ?: "加载中…")
            } else {
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    DetailLine("名称", p.name.ifBlank { node.name })
                    DetailLine(
                        "类型",
                        if (node.isDir) "文件夹" else p.mime.ifBlank { p.ext.ifBlank { "文件" } },
                    )
                    if (!node.isDir) DetailLine("大小", formatSize(p.size))
                    p.childCount?.let { DetailLine("子项数量", it.toString()) }
                    p.totalSize?.let { DetailLine("总大小", formatSize(it)) }
                    DetailLine("路径", p.path.ifBlank { node.path })
                    DetailLine("创建时间", formatMoment(p.createdAt))
                    DetailLine("修改时间", formatMoment(p.updatedAt))
                    p.sha256?.takeIf { it.isNotBlank() }?.let { DetailLine("SHA256", it.take(24) + "…") }
                    DetailLine("所有者", p.ownerName.ifBlank { "—" })
                }
            }
        },
        confirmButton = {
            TextButton(onClick = onDismiss) { Text("关闭") }
        },
    )
}

@Composable
private fun DetailLine(label: String, value: String) {
    Column {
        Text(
            label,
            style = MaterialTheme.typography.labelSmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        Text(value, style = MaterialTheme.typography.bodyMedium)
    }
}

/**
 * 时间字符串裁剪：后端返回 RFC3339（2026-09-11T08:30:00Z），
 * 移动端只展示到分钟；无法解析时原样返回。
 */
internal fun formatMoment(raw: String): String {
    if (raw.isBlank()) return "—"
    val normalized = raw.replace('T', ' ').trim()
    return if (normalized.length >= 16) normalized.take(16) else normalized
}

// ============================================================
// 列表项（最近 / 搜索等页面复用）
// ============================================================

/**
 * 通用文件列表项：类型角标 + 名称 + 副标题，支持单击与长按（长按通常用于唤起操作面板）。
 *
 * @param subtitle 副标题（最近页传更新时间，搜索页传所在路径）
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
fun FileNodeRow(
    node: FileNode,
    subtitle: String = "",
    onClick: () -> Unit = {},
    onLongClick: () -> Unit = {},
) {
    ListItem(
        modifier = Modifier.combinedClickable(onClick = onClick, onLongClick = onLongClick),
        leadingContent = { FileTypeIcon(node) },
        headlineContent = {
            Text(node.name, maxLines = 1, overflow = TextOverflow.Ellipsis)
        },
        supportingContent = {
            Text(
                subtitle,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        },
    )
}
