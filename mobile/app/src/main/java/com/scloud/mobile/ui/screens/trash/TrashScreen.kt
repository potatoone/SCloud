package com.scloud.mobile.ui.screens.trash

import android.widget.Toast
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ListItem
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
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
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.style.TextOverflow
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.compose.viewModel
import androidx.lifecycle.viewmodel.initializer
import androidx.lifecycle.viewmodel.viewModelFactory
import com.scloud.mobile.SCloudApp
import com.scloud.mobile.data.api.FileApi
import com.scloud.mobile.data.model.TrashItem
import com.scloud.mobile.ui.components.ConfirmDialog
import com.scloud.mobile.ui.components.FileTypeIcon
import com.scloud.mobile.ui.components.formatMoment
import com.scloud.mobile.ui.screens.files.formatSize
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch

/**
 * 回收站页 — 列表（GET /trash）+ 恢复（POST /trash/restore）
 * + 彻底删除（DELETE /trash/{id}）+ 清空（POST /trash/empty）。
 *
 * 破坏性操作（彻底删除、清空）均需二次确认；结果通过 Toast 反馈。
 */

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun TrashScreen(
    vm: TrashViewModel = viewModel(factory = TrashViewModel.Factory),
) {
    val state by vm.state.collectAsStateWithLifecycle()
    val context = LocalContext.current
    var showEmptyConfirm by remember { mutableStateOf(false) }
    var pendingPurge by remember { mutableStateOf<TrashItem?>(null) }

    LaunchedEffect(Unit) {
        vm.messages.collect { Toast.makeText(context, it, Toast.LENGTH_SHORT).show() }
    }

    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text("回收站") },
                actions = {
                    if (state.items.isNotEmpty()) {
                        TextButton(onClick = { showEmptyConfirm = true }) {
                            Text("清空", color = MaterialTheme.colorScheme.error)
                        }
                    }
                },
            )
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
                        "回收站是空的",
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.align(Alignment.Center),
                    )
                }

                else -> {
                    LazyColumn(modifier = Modifier.fillMaxSize()) {
                        items(state.items, key = { it.id }) { item ->
                            TrashRow(
                                item = item,
                                onRestore = { vm.restore(listOf(item.id)) },
                                onPurge = { pendingPurge = item },
                            )
                        }
                    }
                }
            }
        }
    }

    // ---- 彻底删除二次确认 ----
    if (pendingPurge != null) {
        val item = pendingPurge
        if (item != null) {
            ConfirmDialog(
                title = "彻底删除",
                message = "确定彻底删除「${item.name}」吗？此操作不可恢复。",
                confirmText = "彻底删除",
                danger = true,
                onConfirm = {
                    pendingPurge = null
                    vm.purge(item.id)
                },
                onDismiss = { pendingPurge = null },
            )
        }
    }

    // ---- 清空回收站二次确认 ----
    if (showEmptyConfirm) {
        ConfirmDialog(
            title = "清空回收站",
            message = "确定清空回收站吗？其中的 ${state.items.size} 项将被永久删除，此操作不可恢复。",
            confirmText = "清空",
            danger = true,
            onConfirm = {
                showEmptyConfirm = false
                vm.empty()
            },
            onDismiss = { showEmptyConfirm = false },
        )
    }
}

/** 回收站条目：名称 + 删除时间/大小 + 恢复/彻底删除 */
@Composable
private fun TrashRow(
    item: TrashItem,
    onRestore: () -> Unit,
    onPurge: () -> Unit,
) {
    ListItem(
        leadingContent = {
            FileTypeIcon(node = item.toFileNode())
        },
        headlineContent = {
            Text(item.name, maxLines = 1, overflow = TextOverflow.Ellipsis)
        },
        supportingContent = {
            Text(
                buildString {
                    append("删除于 ${formatMoment(item.deletedAt)}")
                    if (!item.isDir && item.size > 0) append(" · ${formatSize(item.size)}")
                    item.expireAt?.takeIf { it.isNotBlank() }?.let { append(" · $it 清理") }
                },
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        },
        trailingContent = {
            Column(horizontalAlignment = Alignment.End) {
                TextButton(onClick = onRestore) { Text("恢复") }
                TextButton(onClick = onPurge) {
                    Text("彻底删除", color = MaterialTheme.colorScheme.error)
                }
            }
        },
    )
}

/**
 * 复用文件类型角标：回收站条目只有 isDir/name，
 * 这里补齐成最小 FileNode 供角标组件判定分类。
 */
private fun TrashItem.toFileNode() = com.scloud.mobile.data.model.FileNode(
    id = id,
    name = name,
    path = path,
    type = if (isDir) "dir" else "file",
)

// ============================================================
// ViewModel
// ============================================================

/** 回收站页状态 */
data class TrashUiState(
    val items: List<TrashItem> = emptyList(),
    val loading: Boolean = false,
)

/** 回收站页 ViewModel */
class TrashViewModel(
    private val fileApi: FileApi,
) : ViewModel() {

    companion object {
        /** 手动 DI 工厂 */
        val Factory = viewModelFactory {
            initializer {
                val app =
                    this[ViewModelProvider.AndroidViewModelFactory.APPLICATION_KEY] as SCloudApp
                TrashViewModel(fileApi = app.container.fileApi)
            }
        }
    }

    private val _state = MutableStateFlow(TrashUiState())
    val state: StateFlow<TrashUiState> = _state

    private val _messages = MutableSharedFlow<String>(extraBufferCapacity = 4)
    /** 一次性提示（错误/结果），由 UI 收集后 Toast */
    val messages: SharedFlow<String> = _messages

    init {
        load()
    }

    /** 加载回收站列表 */
    fun load() {
        _state.value = _state.value.copy(loading = true)
        viewModelScope.launch {
            try {
                val res = fileApi.trash()
                if (res.isSuccess) {
                    _state.value = _state.value.copy(items = res.data?.items.orEmpty())
                } else {
                    _state.value = _state.value.copy(items = emptyList())
                    _messages.tryEmit(res.message.ifBlank { "加载回收站失败" })
                }
            } catch (e: Exception) {
                _state.value = _state.value.copy(items = emptyList())
                _messages.tryEmit(e.message?.takeIf { it.isNotBlank() } ?: "加载回收站失败")
            } finally {
                _state.value = _state.value.copy(loading = false)
            }
        }
    }

    /** 恢复指定条目（可批量） */
    fun restore(ids: List<String>) {
        if (ids.isEmpty()) return
        viewModelScope.launch {
            try {
                val res = fileApi.restoreTrash(FileApi.TrashIdsReq(ids))
                if (res.isSuccess) {
                    _messages.tryEmit("已恢复 ${ids.size} 项")
                } else {
                    _messages.tryEmit(res.message.ifBlank { "恢复失败" })
                }
            } catch (e: Exception) {
                _messages.tryEmit(e.message?.takeIf { it.isNotBlank() } ?: "恢复失败")
            } finally {
                load()
            }
        }
    }

    /** 彻底删除单条 */
    fun purge(id: String) {
        viewModelScope.launch {
            try {
                val res = fileApi.purgeTrash(id)
                _messages.tryEmit(
                    if (res.isSuccess) "已彻底删除" else res.message.ifBlank { "删除失败" },
                )
            } catch (e: Exception) {
                _messages.tryEmit(e.message?.takeIf { it.isNotBlank() } ?: "删除失败")
            } finally {
                load()
            }
        }
    }

    /** 清空回收站 */
    fun empty() {
        viewModelScope.launch {
            try {
                val res = fileApi.emptyTrash()
                _messages.tryEmit(
                    if (res.isSuccess) "回收站已清空" else res.message.ifBlank { "清空失败" },
                )
            } catch (e: Exception) {
                _messages.tryEmit(e.message?.takeIf { it.isNotBlank() } ?: "清空失败")
            } finally {
                load()
            }
        }
    }
}
