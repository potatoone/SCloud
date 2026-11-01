package com.scloud.mobile.ui.screens.lock

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.Backspace
import androidx.compose.material.icons.filled.Lock
import androidx.compose.material3.Button
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import com.scloud.mobile.SCloudApp
import com.scloud.mobile.data.repo.SessionRepository
import kotlinx.coroutines.launch

/**
 * 锁屏页 — PIN 数字键盘解锁。
 *
 * 使用场景：已设置锁屏 PIN 的用户回到 App 时进入（PIN 启用状态由服务端下发）。
 * 解锁成功 → 调 /auth/unlock 签发新 access token → 进入主界面。
 */
@Composable
fun LockScreen(
    onUnlocked: () -> Unit,
    onUsePassword: () -> Unit,
) {
    val container = (LocalContext.current.applicationContext as SCloudApp).container
    val scope = rememberCoroutineScope()

    var pin by remember { mutableStateOf("") }
    var error by remember { mutableStateOf<String?>(null) }
    var checking by remember { mutableStateOf(false) }
    val pinLength = 6

    /** 输入满位：调解锁接口；成功导航，失败清空并抖动提示 */
    fun submit() {
        checking = true
        scope.launch {
            try {
                container.sessionRepository.unlock(pin)
                onUnlocked()
            } catch (e: SessionRepository.ApiException) {
                error = e.message
                pin = ""
            } catch (e: Exception) {
                error = "网络错误，请重试"
                pin = ""
            } finally {
                checking = false
            }
        }
    }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .padding(24.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.Center,
    ) {
        Icon(
            Icons.Filled.Lock,
            contentDescription = null,
            modifier = Modifier.size(56.dp),
            tint = MaterialTheme.colorScheme.primary,
        )
        Spacer(Modifier.height(12.dp))
        Text("输入 PIN 解锁", style = MaterialTheme.typography.titleLarge)

        Spacer(Modifier.height(20.dp))

        // ---- PIN 圆点指示 ----
        Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            repeat(pinLength) { i ->
                Surface(
                    shape = CircleShape,
                    color = if (i < pin.length) {
                        MaterialTheme.colorScheme.primary
                    } else {
                        MaterialTheme.colorScheme.outlineVariant
                    },
                    modifier = Modifier.size(14.dp),
                ) {}
            }
        }

        error?.let {
            Spacer(Modifier.height(8.dp))
            Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall)
        }

        Spacer(Modifier.height(28.dp))

        // ---- 数字键盘（3×4：1-9 / 退格 0） ----
        val keys = listOf("1", "2", "3", "4", "5", "6", "7", "8", "9", "del", "0", "")
        keys.chunked(3).forEach { rowKeys ->
            Row(horizontalArrangement = Arrangement.spacedBy(16.dp)) {
                rowKeys.forEach { key ->
                    when (key) {
                        // 空位（为生物识别预留）
                        "" -> Spacer(Modifier.size(72.dp))
                        "del" -> {
                            Box(Modifier.size(72.dp), contentAlignment = Alignment.Center) {
                                TextButton(onClick = { if (pin.isNotEmpty()) pin = pin.dropLast(1) }) {
                                    Icon(Icons.AutoMirrored.Filled.Backspace, contentDescription = "退格")
                                }
                            }
                        }
                        else -> {
                            Button(
                                onClick = {
                                    if (!checking && pin.length < pinLength) {
                                        pin += key
                                        if (pin.length == pinLength) submit()
                                    }
                                },
                                modifier = Modifier.size(72.dp),
                                shape = CircleShape,
                                contentPadding = PaddingValues(0.dp),
                            ) {
                                Text(key, style = MaterialTheme.typography.titleLarge)
                            }
                        }
                    }
                }
            }
        }

        Spacer(Modifier.height(20.dp))
        TextButton(onClick = onUsePassword) {
            Text("使用密码登录")
        }
    }
}
