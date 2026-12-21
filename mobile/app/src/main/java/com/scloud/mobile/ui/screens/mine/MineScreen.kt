package com.scloud.mobile.ui.screens.mine

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.ListItem
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.scloud.mobile.SCloudApp
import kotlinx.coroutines.launch
import kotlin.math.log
import kotlin.math.pow

/**
 * 我的页 — 个人中心：用户信息/配额/退出登录。
 * 锁屏 PIN 设置、WebDAV 应用密码、主题切换为后续迭代（见 README Roadmap）。
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun MineScreen(onLoggedOut: () -> Unit = {}) {
    val container = (LocalContext.current.applicationContext as SCloudApp).container
    val user by container.sessionRepository.user.collectAsStateWithLifecycle()
    val scope = rememberCoroutineScope()

    Scaffold(
        topBar = { TopAppBar(title = { Text("我的") }) },
    ) { innerPadding ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(innerPadding)
                .padding(horizontal = 16.dp),
        ) {
            // ---- 用户信息卡片 ----
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(vertical = 16.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(16.dp),
            ) {
                // 头像（昵称首字符）
                Surface(
                    shape = CircleShape,
                    color = MaterialTheme.colorScheme.primaryContainer,
                    modifier = Modifier.size(56.dp),
                ) {
                    Box(contentAlignment = Alignment.Center) {
                        Text(
                            (user?.nickname ?: user?.username ?: "?").take(1).uppercase(),
                            style = MaterialTheme.typography.titleLarge,
                            color = MaterialTheme.colorScheme.onPrimaryContainer,
                        )
                    }
                }
                Column {
                    Text(
                        user?.nickname?.ifEmpty { user?.username ?: "未登录" } ?: "未登录",
                        style = MaterialTheme.typography.titleMedium,
                    )
                    Text(
                        user?.let { "@${it.username}${if (it.role == "admin") " · 管理员" else ""}" } ?: "",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }

            // ---- 配额 ----
            user?.let { u ->
                Text(
                    if (u.quotaBytes > 0) {
                        "已用 ${formatQuota(u.usedBytes)} / ${formatQuota(u.quotaBytes)}"
                    } else {
                        "已用 ${formatQuota(u.usedBytes)} · 不限量"
                    },
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.padding(bottom = 16.dp),
                )
            }

            HorizontalDivider()

            // ---- 设置项 ----
            ListItem(
                headlineContent = { Text("锁屏 PIN") },
                supportingContent = { Text("开发中") },
            )
            ListItem(
                headlineContent = { Text("WebDAV 应用密码") },
                supportingContent = { Text("开发中") },
            )
            ListItem(
                headlineContent = { Text("外观") },
                supportingContent = { Text("跟随系统") },
            )

            Spacer(Modifier.height(16.dp))
            Box(modifier = Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) {
                TextButton(onClick = {
                    // 退出登录：清服务端会话与本地凭证，成功后回到登录页
                    scope.launch {
                        container.sessionRepository.logout()
                        onLoggedOut()
                    }
                }) {
                    Text("退出登录", color = MaterialTheme.colorScheme.error)
                }
            }
        }
    }
}

/** 字节数 → 可读大小（与 FilesScreen.formatSize 语义一致） */
private fun formatQuota(bytes: Long): String {
    if (bytes <= 0) return "0 B"
    val units = arrayOf("B", "KB", "MB", "GB", "TB")
    val i = minOf((log(bytes.toDouble()) / log(1024.0)).toInt(), units.size - 1)
    val value = bytes / 1024.0.pow(i.toDouble())
    return if (value >= 100) "${value.toInt()} ${units[i]}" else "%.1f ${units[i]}".format(value)
}
