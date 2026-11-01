package com.scloud.mobile.ui.components

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Close
import androidx.compose.material3.ElevatedCard
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.scloud.mobile.data.upload.UploadState
import com.scloud.mobile.data.upload.UploadTaskState
import kotlin.math.log
import kotlin.math.pow

/**
 * 上传进度卡片 —— 展示进行中的上传任务列表。
 *
 * Material 3 风格：ElevatedCard + 逐条文件名 / 进度条 / 百分比 / 取消按钮。
 * [tasks] 为空时不渲染任何内容，可直接常驻在页面底部或悬浮层。
 *
 * 由 [UploadTaskState.toUploadTaskUi] 把引擎快照转换为 UI 模型后传入。
 */
@Composable
fun UploadProgressCard(
    tasks: List<UploadTaskUi>,
    onCancel: (id: String) -> Unit,
    modifier: Modifier = Modifier,
) {
    if (tasks.isEmpty()) return

    ElevatedCard(
        modifier = modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 8.dp),
    ) {
        Column(modifier = Modifier.padding(horizontal = 16.dp, vertical = 12.dp)) {
            Text(
                text = "上传中 · ${tasks.size}",
                style = MaterialTheme.typography.titleSmall,
            )
            Spacer(modifier = Modifier.height(4.dp))
            tasks.forEachIndexed { index, task ->
                if (index > 0) HorizontalDivider()
                UploadTaskRow(task = task, onCancel = onCancel)
            }
        }
    }
}

/** 上传任务的 UI 模型（与引擎快照解耦，便于预览与测试） */
data class UploadTaskUi(
    val id: String,
    val name: String,
    val uploadedBytes: Long = 0L,
    val totalBytes: Long = 0L,
    val percent: Int = 0,
    val state: UploadState = UploadState.Idle,
) {
    /** 是否已终止（完成 / 失败 / 取消） */
    val isFinished: Boolean
        get() = state is UploadState.Done || state is UploadState.Failed
}

/** 引擎任务快照 → UI 模型 */
fun UploadTaskState.toUploadTaskUi(): UploadTaskUi = UploadTaskUi(
    id = id,
    name = name,
    uploadedBytes = uploadedBytes,
    totalBytes = size,
    percent = percent,
    state = state,
)

/** 单条任务：文件名 + 进度条 + 百分比/状态 + 取消按钮 */
@Composable
private fun UploadTaskRow(
    task: UploadTaskUi,
    onCancel: (id: String) -> Unit,
) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(vertical = 8.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(
                text = task.name,
                style = MaterialTheme.typography.bodyMedium,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            Spacer(modifier = Modifier.width(8.dp))
            Text(
                text = "${task.percent}%",
                style = MaterialTheme.typography.bodySmall,
                color = statusColor(task.state),
            )
            if (!task.isFinished) {
                IconButton(onClick = { onCancel(task.id) }) {
                    Icon(
                        imageVector = Icons.Filled.Close,
                        contentDescription = "取消上传",
                        tint = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
        }

        Spacer(modifier = Modifier.height(6.dp))
        LinearProgressIndicator(
            progress = (task.percent / 100f).coerceIn(0f, 1f),
            modifier = Modifier.fillMaxWidth(),
            color = statusColor(task.state),
        )

        Spacer(modifier = Modifier.height(4.dp))
        Text(
            text = "${statusText(task.state)} · ${formatUploadSize(task.uploadedBytes)} / ${formatUploadSize(task.totalBytes)}",
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
}

/** 状态 → 文案 */
private fun statusText(state: UploadState): String = when (state) {
    UploadState.Idle -> "等待中"
    UploadState.Hashing -> "计算哈希…"
    is UploadState.Uploading -> "上传中"
    UploadState.Merging -> "合并中…"
    UploadState.Done -> "已完成"
    is UploadState.Failed -> state.message.ifBlank { "上传失败" }
}

/** 状态 → 主题色（进行中主色 / 完成主色 / 失败错误色） */
@Composable
private fun statusColor(state: UploadState): Color = when (state) {
    is UploadState.Failed -> MaterialTheme.colorScheme.error
    UploadState.Done -> MaterialTheme.colorScheme.primary
    else -> MaterialTheme.colorScheme.primary
}

/** 字节数 → 可读大小 */
private fun formatUploadSize(bytes: Long): String {
    if (bytes <= 0L) return "0 B"
    val units = arrayOf("B", "KB", "MB", "GB", "TB")
    val i = minOf((log(bytes.toDouble()) / log(1024.0)).toInt(), units.size - 1)
    val value = bytes / 1024.0.pow(i.toDouble())
    return if (value >= 100) "${value.toInt()} ${units[i]}" else "%.1f ${units[i]}".format(value)
}
