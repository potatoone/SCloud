package com.scloud.mobile.ui.navigation

import androidx.compose.foundation.layout.padding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.History
import androidx.compose.material.icons.filled.Folder
import androidx.compose.material.icons.filled.Person
import androidx.compose.material.icons.filled.Share
import androidx.compose.material3.Icon
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.stringResource
import androidx.navigation.NavGraph.Companion.findStartDestination
import androidx.navigation.compose.NavHost
import androidx.navigation.compose.composable
import androidx.navigation.compose.currentBackStackEntryAsState
import androidx.navigation.compose.rememberNavController
import com.scloud.mobile.R
import com.scloud.mobile.SCloudApp
import com.scloud.mobile.data.model.FileNode
import com.scloud.mobile.ui.screens.files.FilesScreen
import com.scloud.mobile.ui.screens.login.LoginScreen
import com.scloud.mobile.ui.screens.lock.LockScreen
import com.scloud.mobile.ui.screens.mine.MineScreen
import com.scloud.mobile.ui.screens.preview.PreviewScreen
import com.scloud.mobile.ui.screens.recent.RecentScreen
import com.scloud.mobile.ui.screens.search.SearchScreen
import com.scloud.mobile.ui.screens.shares.SharesScreen
import com.scloud.mobile.ui.screens.trash.TrashScreen

/**
 * 导航结构（双层 NavHost）：
 * - 外层：认证流（login / lock / home）；
 * - 内层（HomeScaffold）：四个 tab（文件/最近/分享/我的）+ 底部导航栏，
 *   另有 preview / trash / search 三个无底栏页面（全屏体验）。
 *
 * 文件页每层目录一个 backstack entry，系统返回键逐级回退目录。
 */

/** 外层路由 */
object Routes {
    const val LOGIN = "login"
    const val LOCK = "lock"
    const val HOME = "home"
}

/** 预览页节点传递：经 savedStateHandle 内存传递（避免把对象塞进路由参数） */
object PreviewKeys {
    const val NODE = "preview_node"
}

/** 内层 tab 定义 */
private data class TabDef(
    val route: String,
    val labelRes: Int,
    val icon: ImageVector,
)

private val TABS = listOf(
    TabDef("tab/files", R.string.tab_files, Icons.Filled.Folder),
    TabDef("tab/recent", R.string.tab_recent, Icons.AutoMirrored.Filled.History),
    TabDef("tab/shares", R.string.tab_shares, Icons.Filled.Share),
    TabDef("tab/mine", R.string.tab_mine, Icons.Filled.Person),
)

/** 是否显示底部导航栏（tab 页才显示；预览/回收站/搜索为全屏页） */
private fun isTabRoute(route: String?): Boolean = TABS.any { it.route == route }

@Composable
fun SCloudNavHost(startDestination: String) {
    val navController = rememberNavController()

    NavHost(navController = navController, startDestination = startDestination) {
        composable(Routes.LOGIN) {
            LoginScreen(
                onLoggedIn = {
                    navController.navigate(Routes.HOME) {
                        popUpTo(Routes.LOGIN) { inclusive = true }
                    }
                },
            )
        }

        composable(Routes.LOCK) {
            val app = androidx.compose.ui.platform.LocalContext.current.applicationContext as SCloudApp
            LockScreen(
                onUnlocked = {
                    navController.navigate(Routes.HOME) {
                        popUpTo(Routes.LOCK) { inclusive = true }
                    }
                },
                onUsePassword = {
                    // 清除本地凭证后回到登录页，强制重新账号密码认证（修复 PIN 绕过）
                    app.container.sessionRepository.clearLocal()
                    navController.navigate(Routes.LOGIN) {
                        popUpTo(Routes.LOCK) { inclusive = true }
                    }
                },
            )
        }

        composable(Routes.HOME) {
            HomeScaffold(
                onLoggedOut = {
                    navController.navigate(Routes.LOGIN) {
                        popUpTo(Routes.HOME) { inclusive = true }
                    }
                },
            )
        }
    }
}

/** 主界面壳：底部导航栏（仅 tab 页显示）+ 内层 NavHost */
@Composable
private fun HomeScaffold(onLoggedOut: () -> Unit) {
    val tabNavController = rememberNavController()
    val backStackEntry by tabNavController.currentBackStackEntryAsState()
    val currentRoute = backStackEntry?.destination?.route

    Scaffold(
        bottomBar = {
            if (isTabRoute(currentRoute)) {
                NavigationBar {
                    TABS.forEach { tab ->
                        NavigationBarItem(
                            selected = currentRoute == tab.route,
                            onClick = {
                                tabNavController.navigate(tab.route) {
                                    popUpTo(tabNavController.graph.findStartDestination().id) {
                                        saveState = true
                                    }
                                    launchSingleTop = true
                                    restoreState = true
                                }
                            },
                            icon = { Icon(tab.icon, contentDescription = stringResource(tab.labelRes)) },
                            label = { Text(stringResource(tab.labelRes)) },
                        )
                    }
                }
            }
        },
    ) { innerPadding ->
        NavHost(
            navController = tabNavController,
            startDestination = TABS.first().route,
            modifier = Modifier.padding(innerPadding),
        ) {
            // 文件：路径参数化（每层目录一个返回栈）
            composable("tab/files?path={path}") { entry ->
                val raw = entry.arguments?.getString("path").orEmpty()
                val path = if (raw.isBlank()) "/" else android.net.Uri.decode(raw)
                FilesScreen(currentPath = path, tabNavController = tabNavController)
            }

            composable("tab/recent") {
                RecentScreen(
                    onOpenFile = { node -> openPreview(tabNavController, node) },
                )
            }

            composable("tab/shares") { SharesScreen() }
            composable("tab/mine") { MineScreen(onLoggedOut = onLoggedOut) }

            // 回收站（全屏，无底栏）
            composable("tab/trash") { TrashScreen() }

            // 搜索（全屏，无底栏）
            composable("tab/search") {
                SearchScreen(
                    onOpenFile = { node -> openPreview(tabNavController, node) },
                )
            }

            // 在线预览（全屏，无底栏）：节点经 savedStateHandle 传递
            composable("preview") {
                val node = tabNavController.previousBackStackEntry
                    ?.savedStateHandle
                    ?.get<FileNode>(PreviewKeys.NODE)
                if (node != null) {
                    PreviewScreen(node = node, onBack = { tabNavController.popBackStack() })
                } else {
                    // 进程重建导致节点丢失：回退到文件列表
                    androidx.compose.runtime.LaunchedEffect(Unit) {
                        tabNavController.popBackStack()
                    }
                }
            }
        }
    }
}

/** 跳转预览：先把节点写入当前返回栈的 savedStateHandle，再导航 */
private fun openPreview(navController: androidx.navigation.NavHostController, node: FileNode) {
    navController.currentBackStackEntry?.savedStateHandle?.set(PreviewKeys.NODE, node)
    navController.navigate("preview")
}
