package com.scloud.mobile.ui.screens.recent

import android.widget.Toast
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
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
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.compose.viewModel
import androidx.lifecycle.viewmodel.initializer
import androidx.lifecycle.viewmodel.viewModelFactory
import com.scloud.mobile.SCloudApp
import com.scloud.mobile.data.api.FileApi
import com.scloud.mobile.data.model.FileNode
import com.scloud.mobile.ui.components.FileActionHost
import com.scloud.mobile.ui.components.FileNodeRow
import com.scloud.mobile.ui.components.formatMoment
import com.scloud.mobile.ui.screens.files.formatSize
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch

/**
 * 最近页 — 最近访问文件（GET /files/recent）。
 *
 * 单击打开（由宿主传入 [onOpenFile]），长按弹出文件操作面板
 * （下载/收藏/重命名/复制/移动/压缩/解压/详情/删除）。
 */

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun RecentScreen(
    onOpenFile: (FileNode) -> Unit = {},
    vm: RecentViewModel = viewModel(factory = RecentViewModel.Factory),
) {
    val state by vm.state.collectAsStateWithLifecycle()
    val context = LocalContext.current
    var selected by remember { mutableStateOf<FileNode?>(null) }

    // ViewModel 侧错误统一 Toast
    LaunchedEffect(Unit) {
        vm.messages.collect { Toast.makeText(context, it, Toast.LENGTH_SHORT).show() }
    }

    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text("最近") },
                actions = {
                    IconButton(onClick = vm::load) {
                        Icon(Icons.Filled.Refresh, contentDescription = "刷新")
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
                        "暂无最近访问的文件",
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.align(Alignment.Center),
                    )
                }

                else -> {
                    LazyColumn(modifier = Modifier.fillMaxSize()) {
                        items(state.items, key = { it.id }) { node ->
                            FileNodeRow(
                                node = node,
                                subtitle = recentSubtitle(node),
                                onClick = { onOpenFile(node) },
                                onLongClick = { selected = node },
                            )
                        }
                    }
                }
            }
        }
    }

    // ---- 长按后的文件操作面板 ----
    FileActionHost(
        node = selected,
        isFavorite = selected?.let { it.path in state.favorites } ?: false,
        onMessage = { Toast.makeText(context, it, Toast.LENGTH_SHORT).show() },
        onChanged = vm::load,
        onDismiss = { selected = null },
        onFavoriteToggled = { node, fav -> vm.setFavorite(node.path, fav) },
    )
}

/** 副标题：文件夹显示时间，文件显示大小 + 时间 */
private fun recentSubtitle(node: FileNode): String {
    val time = formatMoment(node.updatedAt)
    return if (node.isDir) time else "${formatSize(node.size)} · $time"
}

// ============================================================
// ViewModel
// ============================================================

/** 最近页状态 */
data class RecentUiState(
    val items: List<FileNode> = emptyList(),
    /** 已收藏路径集合（决定操作面板显示"收藏"还是"取消收藏"） */
    val favorites: Set<String> = emptySet(),
    val loading: Boolean = false,
)

/** 最近页 ViewModel */
class RecentViewModel(
    private val fileApi: FileApi,
) : ViewModel() {

    companion object {
        /** 手动 DI 工厂 */
        val Factory = viewModelFactory {
            initializer {
                val app =
                    this[ViewModelProvider.AndroidViewModelFactory.APPLICATION_KEY] as SCloudApp
                RecentViewModel(fileApi = app.container.fileApi)
            }
        }
    }

    private val _state = MutableStateFlow(RecentUiState())
    val state: StateFlow<RecentUiState> = _state

    private val _messages = MutableSharedFlow<String>(extraBufferCapacity = 4)
    /** 一次性提示（错误/结果），由 UI 收集后 Toast */
    val messages: SharedFlow<String> = _messages

    init {
        load()
    }

    /** 加载最近访问列表 */
    fun load() {
        _state.value = _state.value.copy(loading = true)
        loadFavorites()
        viewModelScope.launch {
            try {
                val res = fileApi.recent()
                if (res.isSuccess) {
                    _state.value = _state.value.copy(items = res.data?.items.orEmpty())
                } else {
                    _messages.tryEmit(res.message.ifBlank { "加载最近访问失败" })
                }
            } catch (e: Exception) {
                _messages.tryEmit(e.message?.takeIf { it.isNotBlank() } ?: "加载最近访问失败")
            } finally {
                _state.value = _state.value.copy(loading = false)
            }
        }
    }

    /** 本地同步收藏状态（服务端操作已由操作宿主执行，这里只维护 UI 态） */
    fun setFavorite(path: String, favorite: Boolean) {
        val next = _state.value.favorites.toMutableSet()
        if (favorite) next.add(path) else next.remove(path)
        _state.value = _state.value.copy(favorites = next)
    }

    /** 拉取收藏集合；失败静默（不影响主列表展示） */
    private fun loadFavorites() {
        viewModelScope.launch {
            val paths = runCatching { fileApi.favorites() }
                .getOrNull()
                ?.takeIf { it.isSuccess }
                ?.data
                ?.items
                ?.map { it.path }
                ?.toSet()
            if (paths != null) {
                _state.value = _state.value.copy(favorites = paths)
            }
        }
    }
}
