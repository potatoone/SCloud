package com.scloud.mobile.ui.screens.search

import android.widget.Toast
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Search
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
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
import androidx.compose.ui.unit.dp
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
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch

/**
 * 搜索页 — 全局文件搜索（GET /search?q=）。
 *
 * 输入防抖 [DEBOUNCE_MS] 毫秒后发起请求，避免逐字打请求；
 * 结果单击打开（[onOpenFile]），长按弹出文件操作面板。
 */

/** 输入防抖时长 */
private const val DEBOUNCE_MS = 300L

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SearchScreen(
    onOpenFile: (FileNode) -> Unit = {},
    vm: SearchViewModel = viewModel(factory = SearchViewModel.Factory),
) {
    val state by vm.state.collectAsStateWithLifecycle()
    val context = LocalContext.current
    var keyword by remember { mutableStateOf("") }
    var selected by remember { mutableStateOf<FileNode?>(null) }

    // ViewModel 侧错误统一 Toast
    LaunchedEffect(Unit) {
        vm.messages.collect { Toast.makeText(context, it, Toast.LENGTH_SHORT).show() }
    }

    // 关键词变化 → 取消上一次等待 → 防抖后请求
    LaunchedEffect(keyword) {
        if (keyword.isBlank()) {
            vm.clear()
            return@LaunchedEffect
        }
        delay(DEBOUNCE_MS)
        vm.search(keyword.trim())
    }

    Scaffold(
        topBar = { TopAppBar(title = { Text("搜索") }) },
    ) { innerPadding ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(innerPadding),
        ) {
            OutlinedTextField(
                value = keyword,
                onValueChange = { keyword = it },
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 16.dp, vertical = 8.dp),
                placeholder = { Text("搜索文件与文件夹") },
                leadingIcon = { Icon(Icons.Filled.Search, contentDescription = null) },
                trailingIcon = {
                    if (keyword.isNotEmpty()) {
                        IconButton(onClick = { keyword = "" }) {
                            Icon(Icons.Filled.Close, contentDescription = "清空")
                        }
                    }
                },
                singleLine = true,
                shape = RoundedCornerShape(12.dp),
            )

            Box(modifier = Modifier.fillMaxSize()) {
                when {
                    state.loading -> {
                        CircularProgressIndicator(modifier = Modifier.align(Alignment.Center))
                    }

                    !state.searched -> {
                        Text(
                            "输入关键词开始搜索",
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            modifier = Modifier.align(Alignment.Center),
                        )
                    }

                    state.items.isEmpty() -> {
                        Text(
                            "未找到与「${state.query}」匹配的文件",
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            modifier = Modifier.align(Alignment.Center),
                        )
                    }

                    else -> {
                        LazyColumn(modifier = Modifier.fillMaxSize()) {
                            items(state.items, key = { it.id }) { node ->
                                FileNodeRow(
                                    node = node,
                                    subtitle = searchSubtitle(node),
                                    onClick = { onOpenFile(node) },
                                    onLongClick = { selected = node },
                                )
                            }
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
        onChanged = { vm.search(state.query) },
        onDismiss = { selected = null },
        onFavoriteToggled = { node, fav -> vm.setFavorite(node.path, fav) },
    )
}

/** 副标题：所在目录 + 大小/时间 */
private fun searchSubtitle(node: FileNode): String {
    val dir = node.parentPath.ifBlank { "/" }
    val tail = if (node.isDir) formatMoment(node.updatedAt) else "${formatSize(node.size)} · ${formatMoment(node.updatedAt)}"
    return "$dir · $tail"
}

// ============================================================
// ViewModel
// ============================================================

/** 搜索页状态 */
data class SearchUiState(
    val query: String = "",
    val items: List<FileNode> = emptyList(),
    /** 是否已发起过一次搜索（区分"未搜索"与"无结果"） */
    val searched: Boolean = false,
    val loading: Boolean = false,
    /** 已收藏路径集合 */
    val favorites: Set<String> = emptySet(),
)

/** 搜索页 ViewModel */
class SearchViewModel(
    private val fileApi: FileApi,
) : ViewModel() {

    companion object {
        /** 手动 DI 工厂 */
        val Factory = viewModelFactory {
            initializer {
                val app =
                    this[ViewModelProvider.AndroidViewModelFactory.APPLICATION_KEY] as SCloudApp
                SearchViewModel(fileApi = app.container.fileApi)
            }
        }
    }

    private val _state = MutableStateFlow(SearchUiState())
    val state: StateFlow<SearchUiState> = _state

    private val _messages = MutableSharedFlow<String>(extraBufferCapacity = 4)
    /** 一次性提示（错误/结果），由 UI 收集后 Toast */
    val messages: SharedFlow<String> = _messages

    init {
        loadFavorites()
    }

    /** 发起搜索（空关键词直接清空结果） */
    fun search(query: String) {
        if (query.isBlank()) {
            clear()
            return
        }
        _state.value = _state.value.copy(query = query, loading = true, searched = true)
        viewModelScope.launch {
            try {
                val res = fileApi.search(query)
                if (res.isSuccess) {
                    _state.value = _state.value.copy(items = res.data?.items.orEmpty())
                } else {
                    _state.value = _state.value.copy(items = emptyList())
                    _messages.tryEmit(res.message.ifBlank { "搜索失败" })
                }
            } catch (e: Exception) {
                _state.value = _state.value.copy(items = emptyList())
                _messages.tryEmit(e.message?.takeIf { it.isNotBlank() } ?: "搜索失败")
            } finally {
                _state.value = _state.value.copy(loading = false)
            }
        }
    }

    /** 清空搜索结果回到初始态 */
    fun clear() {
        _state.value = _state.value.copy(query = "", items = emptyList(), searched = false, loading = false)
    }

    /** 本地同步收藏状态 */
    fun setFavorite(path: String, favorite: Boolean) {
        val next = _state.value.favorites.toMutableSet()
        if (favorite) next.add(path) else next.remove(path)
        _state.value = _state.value.copy(favorites = next)
    }

    /** 拉取收藏集合；失败静默 */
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
