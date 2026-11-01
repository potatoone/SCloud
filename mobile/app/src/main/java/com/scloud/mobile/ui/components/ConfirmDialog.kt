package com.scloud.mobile.ui.components

import androidx.compose.material3.AlertDialog
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color

/**
 * 通用确认对话框 — 删除、清空回收站、取消分享等二次确认场景。
 *
 * @param title       标题
 * @param message     正文说明（建议写清后果，如"文件将移入回收站"）
 * @param confirmText 确认按钮文案
 * @param danger      true 时确认按钮使用 error 色，用于破坏性操作
 * @param onConfirm   确认回调
 * @param onDismiss   取消 / 点击外部 / 返回键关闭
 */
@Composable
fun ConfirmDialog(
    title: String,
    message: String,
    confirmText: String = "确定",
    danger: Boolean = false,
    onConfirm: () -> Unit,
    onDismiss: () -> Unit,
) {
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(title) },
        text = { Text(message) },
        confirmButton = {
            TextButton(onClick = onConfirm) {
                Text(
                    text = confirmText,
                    color = if (danger) MaterialTheme.colorScheme.error else Color.Unspecified,
                )
            }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) { Text("取消") }
        },
    )
}
