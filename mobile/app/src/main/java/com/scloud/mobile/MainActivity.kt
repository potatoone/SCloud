package com.scloud.mobile

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import com.scloud.mobile.ui.navigation.SCloudNavHost
import com.scloud.mobile.ui.theme.SCloudTheme

/**
 * 单 Activity 入口 — Jetpack Compose 接管全部 UI。
 *
 * 启动流程（AppRoot）：
 * 1. 恢复服务器地址（DataStore）；
 * 2. 已配置则尝试会话恢复（session-check）；
 * 3. 按结果决定起始路由：login（未配置/未登录）、lock（已登录且已设置锁屏 PIN）或 home。
 */
class MainActivity : ComponentActivity() {

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        setContent {
            SCloudTheme {
                AppRoot()
            }
        }
    }
}

@Composable
private fun AppRoot() {
    val container = (LocalContext.current.applicationContext as SCloudApp).container

    // 起始路由：null = 启动恢复中（显示加载态）
    var startDestination by remember { mutableStateOf<String?>(null) }

    LaunchedEffect(Unit) {
        container.serverConfig.restore()
        val configured = container.serverConfig.isConfigured()
        val user = if (configured) container.sessionRepository.restore() else null
        val locked = if (user != null) container.sessionRepository.hasLockPin() else false
        startDestination = when {
            !configured || user == null -> "login"
            locked -> "lock"
            else -> "home"
        }
    }

    val destination = startDestination
    if (destination == null) {
        // 启动过渡：居中加载指示
        Box(modifier = Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
            CircularProgressIndicator()
        }
    } else {
        SCloudNavHost(startDestination = destination)
    }
}
