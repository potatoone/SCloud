package com.scloud.mobile.ui.components

import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier

/**
 * 通用输入对话框 — 重命名、新建文件夹、复制/移动目标路径等单值输入场景。
 *
 * @param title        对话框标题
 * @param label        输入框标签
 * @param initialValue 初始值（重命名场景传入原名称）
 * @param confirmText  确认按钮文案
 * @param onConfirm    确认回调，回传用户输入（已 trim）
 * @param onDismiss    取消 / 点击外部 / 返回键关闭
 */
@Composable
fun InputDialog(
    title: String,
    label: String,
    initialValue: String = "",
    confirmText: String = "确定",
    onConfirm: (String) -> Unit,
    onDismiss: () -> Unit,
) {
    // 标题/初值变化（切换操作对象）时重置输入，避免残留上一次内容
    var text by remember(title, initialValue) { mutableStateOf(initialValue) }

    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(title) },
        text = {
            OutlinedTextField(
                value = text,
                onValueChange = { text = it },
                label = { Text(label) },
                singleLine = true,
                modifier = Modifier.fillMaxWidth(),
            )
        },
        confirmButton = {
            TextButton(
                onClick = { onConfirm(text.trim()) },
                enabled = text.isNotBlank(),
            ) {
                Text(confirmText)
            }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) { Text("取消") }
        },
    )
}
