package com.scloud.mobile.ui.screens.shares

import android.widget.Toast
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Link
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Card
import androidx.compose.material3.FloatingActionButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.input.KeyboardOptions
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.compose.viewModel
import androidx.lifecycle.viewmodel.initializer
import androidx.lifecycle.viewmodel.viewModelFactory
import com.scloud.mobile.SCloudApp
import com.scloud.mobile.core.ServerConfig
import com.scloud.mobile.data.api.ShareApi
import com.scloud.mobile.data.model.Share
import com.scloud.mobile.data.model.ShareCreateReq
import com.scloud.mobile.ui.components.ConfirmDialog
import com.scloud.mobile.ui.components.formatMoment
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch

/**
 * 我的分享页 — 外链管理（GET /shares、DELETE /shares/{id}）。
 *
 * 卡片展示：名称 / 类型、下载次数、到期时间、密码保护标记；
 * 支持复制链接到剪贴板与取消分享（二次确认）。
 */

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SharesScreen(
    vm: SharesViewModel = viewModel(factory = SharesViewModel.Factory),
) {
    val state by vm.state.collectAsStateWithLifecycle()
    val context = LocalContext.current
    val clipboard = LocalClipboardManager.current
    var pendingRemove by remember { mutableStateOf<Share?>(null) }
    var showCreate by remember { mutableStateOf(false) }

    LaunchedEffect(Unit) {
        vm.messages.collect { Toast.makeText(context, it, Toast.LENGTH_SHORT).show() }
    }

    Scaffold(
        topBar = { TopAppBar(title = { Text("分享") }) },
        floatingActionButton = {
            FloatingActionButton(onClick = { showCreate = true }) {
                Icon(Icons.Filled.Add, contentDescription = "创建分享")
            }
        },
    ) { innerPadding ->
        Box(
            modifier = Modifier
                .fillMaxSize()
                .padding(innerPadding),
        ) {
            when {
                state.loading && state.items.isEmpty() -> {
                    CircularProgressIndicator(modifier = Modifier.align(Alignment.Center))
                }

                state.items.isEmpty() -> {
                    Text(
                        "暂无分享链接",
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.align(Alignment.Center),
                    )
                }

                else -> {
                    LazyColumn(
                        modifier = Modifier.fillMaxSize(),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                        contentPadding = PaddingValues(12.dp),
                    ) {
                        items(state.items, key = { it.id }) { share ->
                            ShareCard(
                                share = share,
                                url = vm.linkOf(share),
                                onCopy = {
                                    clipboard.setText(AnnotatedString(vm.linkOf(share)))
                                    Toast.makeText(context, "链接已复制", Toast.LENGTH_SHORT).show()
                                },
                                onRemove = { pendingRemove = share },
                            )
                        }
                    }
                }
            }
        }
    }

    // ---- 取消分享二次确认 ----
    if (pendingRemove != null) {
        val share = pendingRemove
        if (share != null) {
            ConfirmDialog(
                title = "取消分享",
                message = "确定取消「${share.nodeName.ifBlank { "该分享" }}」的外链吗？链接将立即失效。",
                confirmText = "取消分享",
                danger = true,
                onConfirm = {
                    pendingRemove = null
                    vm.remove(share.id)
                },
                onDismiss = { pendingRemove = null },
            )
        }
    }

    // ---- 创建分享对话框 ----
    if (showCreate) {
        CreateShareDialog(
            onDismiss = { showCreate = false },
            onCreate = { path, remark, password, expireDays ->
                showCreate = false
                vm.create(path, remark, password, expireDays)
            },
        )
    }
}

/** 分享卡片：名称/类型 + 下载次数 + 到期时间 + 密码标记 + 操作按钮 */
@Composable
private fun ShareCard(
    share: Share,
    url: String,
    onCopy: () -> Unit,
    onRemove: () -> Unit,
) {
    Card(
        modifier = Modifier.fillMaxWidth(),
        shape = RoundedCornerShape(14.dp),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(14.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text(
                    share.nodeName.ifBlank { "未命名分享" },
                    style = MaterialTheme.typography.titleMedium,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                if (share.hasPassword) {
                    Surface(
                        shape = RoundedCornerShape(6.dp),
                        color = MaterialTheme.colorScheme.secondaryContainer,
                    ) {
                        Text(
                            "密码保护",
                            style = MaterialTheme.typography.labelSmall,
                            color = MaterialTheme.colorScheme.onSecondaryContainer,
                            modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp),
                        )
                    }
                }
            }

            // 备注是辨识"这条链接给谁、为何发"的主线索，放在类型/次数等
            // 可推算的元数据之前；最长两行后省略，避免长备注把卡片撑开。
            if (share.remark.isNotBlank()) {
                Text(
                    share.remark,
                    style = MaterialTheme.typography.bodyMedium,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }

            Text(
                if (share.isDir) "文件夹" else "文件",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )

            Text(
                "下载 ${share.downloads}${share.maxDownloads?.let { " / $it" } ?: " 次"}",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )

            Text(
                share.expireAt?.takeIf { it.isNotBlank() }?.let { "到期：${formatMoment(it)}" }
                    ?: "永不过期",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )

            Text(
                url,
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.primary,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.End,
            ) {
                TextButton(onClick = onCopy) {
                    Icon(Icons.Filled.Link, contentDescription = null)
                    Text(" 复制链接")
                }
                TextButton(onClick = onRemove) {
                    Text("取消分享", color = MaterialTheme.colorScheme.error)
                }
            }
        }
    }
}

/**
 * 创建分享对话框：填目标路径 + 必填备注 + 可选密码/有效期，提交到 [SharesViewModel.create]。
 * remark 为后端强制必填项，故"创建"按钮在路径与备注均非空时才可点。
 */
@Composable
private fun CreateShareDialog(
    onDismiss: () -> Unit,
    onCreate: (path: String, remark: String, password: String?, expireDays: Int?) -> Unit,
) {
    var path by remember { mutableStateOf("") }
    var remark by remember { mutableStateOf("") }
    var password by remember { mutableStateOf("") }
    var expireDays by remember { mutableStateOf("") }

    AlertDialog(
        onDismissRequest = onDismiss,
        confirmButton = {
            TextButton(
                enabled = path.isNotBlank() && remark.isNotBlank(),
                onClick = {
                    val pwd = password.trim().ifBlank { null }
                    val days = expireDays.trim().toIntOrNull()
                    onCreate(
                        path = path.trim(),
                        remark = remark.trim(),
                        password = pwd,
                        expireDays = if (days != null && days > 0) days else null,
                    )
                },
            ) { Text("创建") }
        },
        dismissButton = { TextButton(onClick = onDismiss) { Text("取消") } },
        title = { Text("创建分享") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                OutlinedTextField(
                    value = path, onValueChange = { path = it },
                    label = { Text("文件路径") }, placeholder = { Text("如 /docs/report.pdf") },
                    singleLine = true, modifier = Modifier.fillMaxWidth(),
                )
                OutlinedTextField(
                    value = remark, onValueChange = { remark = it },
                    label = { Text("备注（必填）") }, placeholder = { Text("如：发给张三的季度报告") },
                    singleLine = true, modifier = Modifier.fillMaxWidth(),
                )
                OutlinedTextField(
                    value = password, onValueChange = { password = it },
                    label = { Text("访问密码（可选）") }, singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
                OutlinedTextField(
                    value = expireDays, onValueChange = { expireDays = it },
                    label = { Text("有效期天数（可选）") }, placeholder = { Text("留空=永久") },
                    singleLine = true, modifier = Modifier.fillMaxWidth(),
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                )
            }
        },
    )
}

// ============================================================
// ViewModel
// ============================================================

/** 分享页状态 */
data class SharesUiState(
    val items: List<Share> = emptyList(),
    val loading: Boolean = false,
)

/** 分享页 ViewModel */
class SharesViewModel(
    private val shareApi: ShareApi,
    private val serverConfig: ServerConfig,
) : ViewModel() {

    companion object {
        /** 手动 DI 工厂 */
        val Factory = viewModelFactory {
            initializer {
                val app =
                    this[ViewModelProvider.AndroidViewModelFactory.APPLICATION_KEY] as SCloudApp
                SharesViewModel(
                    shareApi = app.container.shareApi,
                    serverConfig = app.container.serverConfig,
                )
            }
        }
    }

    private val _state = MutableStateFlow(SharesUiState())
    val state: StateFlow<SharesUiState> = _state

    private val _messages = MutableSharedFlow<String>(extraBufferCapacity = 4)
    /** 一次性提示（错误/结果），由 UI 收集后 Toast */
    val messages: SharedFlow<String> = _messages

    init {
        load()
    }

    /** 加载分享列表 */
    fun load() {
        _state.value = _state.value.copy(loading = true)
        viewModelScope.launch {
            try {
                val res = shareApi.list()
                if (res.isSuccess) {
                    _state.value = _state.value.copy(items = res.data?.items.orEmpty())
                } else {
                    _state.value = _state.value.copy(items = emptyList())
                    _messages.tryEmit(res.message.ifBlank { "加载分享列表失败" })
                }
            } catch (e: Exception) {
                _state.value = _state.value.copy(items = emptyList())
                _messages.tryEmit(e.message?.takeIf { it.isNotBlank() } ?: "加载分享列表失败")
            } finally {
                _state.value = _state.value.copy(loading = false)
            }
        }
    }

    /**
     * 分享外链：后端返回 url 时直接用；
     * 否则按公开路径规则拼 {serverUrl}/s/{token}。
     */
    fun linkOf(share: Share): String {
        if (share.url.isNotBlank()) return share.url
        val base = serverConfig.serverUrl.value.trim().trimEnd('/')
        return if (base.isBlank()) "/s/${share.token}" else "$base/s/${share.token}"
    }

    /** 创建分享：构造请求并刷新列表 */
    fun create(path: String, remark: String, password: String?, expireDays: Int?) {
        viewModelScope.launch {
            try {
                val expireAt = if (expireDays != null && expireDays > 0) {
                    val cal = java.util.Calendar.getInstance().apply {
                        add(java.util.Calendar.DATE, expireDays)
                    }
                    java.text.SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ssXXX", java.util.Locale.US)
                        .format(cal.time)
                } else null
                val res = shareApi.create(
                    ShareCreateReq(
                        path = path,
                        remark = remark,
                        password = password,
                        expireAt = expireAt,
                    ),
                )
                _messages.tryEmit(
                    if (res.isSuccess) "已创建分享" else res.message.ifBlank { "创建分享失败" },
                )
            } catch (e: Exception) {
                _messages.tryEmit(e.message?.takeIf { it.isNotBlank() } ?: "创建分享失败")
            } finally {
                load()
            }
        }
    }

    /** 取消分享 */
    fun remove(id: String) {
        viewModelScope.launch {
            try {
                val res = shareApi.remove(id)
                _messages.tryEmit(
                    if (res.isSuccess) "已取消分享" else res.message.ifBlank { "取消分享失败" },
                )
            } catch (e: Exception) {
                _messages.tryEmit(e.message?.takeIf { it.isNotBlank() } ?: "取消分享失败")
            } finally {
                load()
            }
        }
    }
}
