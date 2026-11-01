package com.scloud.mobile.ui.screens.files

import android.net.Uri
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.InsertDriveFile
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.DeleteSweep
import androidx.compose.material.icons.filled.Folder
import androidx.compose.material.icons.filled.Search
import androidx.compose.material.icons.filled.SelectAll
import androidx.compose.material.icons.filled.Upload
import androidx.compose.material3.Button
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FloatingActionButton
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.ListItem
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.compose.viewModel
import androidx.lifecycle.viewmodel.initializer
import androidx.lifecycle.viewmodel.viewModelFactory
import androidx.navigation.NavHostController
import com.scloud.mobile.SCloudApp
import com.scloud.mobile.data.model.FileNode
import com.scloud.mobile.data.repo.FileRepository
import com.scloud.mobile.data.repo.SessionRepository
import com.scloud.mobile.data.upload.UploadEngine
import com.scloud.mobile.data.upload.UploadTaskState
import com.scloud.mobile.ui.components.FileActionHost
import com.scloud.mobile.ui.components.InputDialog
import com.scloud.mobile.ui.components.UploadProgressCard
import com.scloud.mobile.ui.components.toUploadTaskUi
import com.scloud.mobile.ui.navigation.PreviewKeys
import com.scloud.mobile.ui.theme.CategoryArchive
import com.scloud.mobile.ui.theme.CategoryAudio
import com.scloud.mobile.ui.theme.CategoryCode
import com.scloud.mobile.ui.theme.CategoryDoc
import com.scloud.mobile.ui.theme.CategoryImage
import com.scloud.mobile.ui.theme.CategoryOther
import com.scloud.mobile.ui.theme.CategoryPdf
import com.scloud.mobile.ui.theme.CategorySheet
import com.scloud.mobile.ui.theme.CategorySlide
import com.scloud.mobile.ui.theme.CategoryVideo
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch
import kotlin.math.log
import kotlin.math.pow

/**
 * 文件浏览页（整合版）— 移动端主页面。
 *
 * 已接入：
 * - 目录导航（路由驱动，返回键逐级回退）
 * - 单击文件 → 在线预览；长按 → 文件操作面板（重命名/复制/移动/压缩/删除/收藏/下载/详情）
 * - FAB → 上传文件（Photo Picker 多选，走 UploadEngine 分片/秒传/续传）或新建文件夹
 * - 上传进度卡片（可取消）
 * - 顶栏入口：搜索、回收站
 */

/** 文件分类（对应 Web 端 lib/mime.ts 的 classifyFile） */
internal enum class FileCategory { DIR, IMAGE, VIDEO, AUDIO, DOC, SHEET, SLIDE, PDF, CODE, ARCHIVE, OTHER }

private val ARCHIVE_EXTS = setOf("zip", "rar", "7z", "tar", "gz", "bz2")
private val CODE_EXTS = setOf(
    "js", "ts", "json", "html", "css", "go", "py", "java", "c", "cpp", "rs", "sh", "yaml", "yml", "xml", "sql",
)
private val IMAGE_EXTS = setOf("jpg", "jpeg", "png", "gif", "webp", "bmp", "heic")
private val VIDEO_EXTS = setOf("mp4", "mkv", "avi", "mov", "wmv", "flv", "webm")
private val AUDIO_EXTS = setOf("mp3", "flac", "wav", "aac", "ogg", "m4a", "wma")
private val SHEET_EXTS = setOf("xls", "xlsx", "csv", "ods")
private val SLIDE_EXTS = setOf("ppt", "pptx", "odp")
private val DOC_EXTS = setOf("doc", "docx", "txt", "md", "rtf", "odt")

/** 按扩展名分类 */
internal fun classify(node: FileNode): FileCategory = when {
    node.isDir -> FileCategory.DIR
    node.ext in ARCHIVE_EXTS -> FileCategory.ARCHIVE
    node.ext in IMAGE_EXTS -> FileCategory.IMAGE
    node.ext in VIDEO_EXTS -> FileCategory.VIDEO
    node.ext in AUDIO_EXTS -> FileCategory.AUDIO
    node.ext == "pdf" -> FileCategory.PDF
    node.ext in SHEET_EXTS -> FileCategory.SHEET
    node.ext in SLIDE_EXTS -> FileCategory.SLIDE
    node.ext in CODE_EXTS -> FileCategory.CODE
    node.ext in DOC_EXTS -> FileCategory.DOC
    else -> FileCategory.OTHER
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun FilesScreen(
    currentPath: String,
    tabNavController: NavHostController,
    vm: FilesViewModel = viewModel(factory = FilesViewModel.Factory),
) {
    val context = LocalContext.current
    val state by vm.state.collectAsState()
    val uploadTasks by vm.uploadTasks.collectAsState()

    var showMkdirDialog by remember { mutableStateOf(false) }
    var showDeleteConfirm by remember { mutableStateOf(false) }
    var showAddSheet by remember { mutableStateOf(false) }
    // 长按选中的节点（交给 FileActionHost 处理全部操作）
    var actionNode by remember { mutableStateOf<FileNode?>(null) }

    // 相册/文件选择（Photo Picker，无需存储权限）
    val pickMedia = rememberLauncherForActivityResult(
        ActivityResultContracts.PickMultipleVisualMedia(),
    ) { uris: List<Uri> ->
        if (uris.isNotEmpty()) vm.enqueueUploads(uris, currentPath)
    }

    // 任意文件选择器（文档/压缩包等）；Photo Picker 只能选图片/视频，故额外提供
    val pickDocument = rememberLauncherForActivityResult(
        ActivityResultContracts.OpenDocument(),
    ) { uri: Uri? ->
        if (uri != null) vm.enqueueUploads(listOf(uri), currentPath)
    }

    // 提示消息 → Toast（显示后立即消费，避免重组重复弹出）
    val message by vm.message.collectAsState()
    LaunchedEffect(message) {
        message?.let {
            android.widget.Toast.makeText(context, it, android.widget.Toast.LENGTH_SHORT).show()
            vm.consumeMessage()
        }
    }

    LaunchedEffect(currentPath) {
        vm.load(currentPath)
    }

    Scaffold(
        topBar = {
            if (state.selecting) {
                TopAppBar(
                    title = { Text("已选 ${state.selected.size} 项") },
                    navigationIcon = {
                        IconButton(onClick = vm::exitSelectMode) {
                            Icon(Icons.Filled.Close, contentDescription = "退出多选")
                        }
                    },
                    actions = {
                        IconButton(onClick = vm::toggleSelectAll) {
                            Icon(Icons.Filled.SelectAll, contentDescription = "全选")
                        }
                    },
                )
            } else {
                TopAppBar(
                    title = {
                        Text(
                            currentPath.trimEnd('/').substringAfterLast('/').ifEmpty { "文件" },
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    },
                    actions = {
                        IconButton(onClick = { tabNavController.navigate("tab/search") }) {
                            Icon(Icons.Filled.Search, contentDescription = "搜索")
                        }
                        IconButton(onClick = { tabNavController.navigate("tab/trash") }) {
                            Icon(Icons.Filled.DeleteSweep, contentDescription = "回收站")
                        }
                    },
                )
            }
        },
        floatingActionButton = {
            if (state.selecting.not()) {
                FloatingActionButton(onClick = { showAddSheet = true }) {
                    Icon(Icons.Filled.Add, contentDescription = "添加")
                }
            }
        },
        bottomBar = {
            if (state.selecting && state.selected.isNotEmpty()) {
                Surface(tonalElevation = 3.dp) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(8.dp),
                        horizontalArrangement = Arrangement.SpaceEvenly,
                    ) {
                        TextButton(onClick = { showDeleteConfirm = true }) {
                            Icon(Icons.Filled.Delete, contentDescription = null)
                            Spacer(Modifier.width(4.dp))
                            Text("删除")
                        }
                    }
                }
            }
        },
    ) { innerPadding ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(innerPadding),
        ) {
            // ---- 上传进度卡片（有进行中任务时显示） ----
            val activeUploads = uploadTasks.filter { !it.isFinished }
            if (activeUploads.isNotEmpty()) {
                UploadProgressCard(
                    tasks = activeUploads.map { it.toUploadTaskUi() },
                    onCancel = vm::cancelUpload,
                    modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
                )
            }

            Box(modifier = Modifier.fillMaxSize()) {
                when {
                    state.loading -> {
                        Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                            CircularProgressIndicator()
                        }
                    }
                    state.items.isEmpty() -> {
                        Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                            Text("此目录为空", color = MaterialTheme.colorScheme.onSurfaceVariant)
                        }
                    }
                    else -> {
                        LazyColumn(modifier = Modifier.fillMaxSize()) {
                            items(state.items, key = { it.path }) { node ->
                                FileItemRow(
                                    node = node,
                                    selecting = state.selecting,
                                    selected = node.path in state.selected,
                                    onClick = {
                                        when {
                                            state.selecting -> vm.toggleSelect(node.path)
                                            node.isDir -> {
                                                val child =
                                                    (currentPath.trimEnd('/') + "/" + node.name).ifEmpty { "/" + node.name }
                                                tabNavController.navigate("tab/files?path=${android.net.Uri.encode(child)}")
                                            }
                                            else -> {
                                                // 文件：经 savedStateHandle 传递节点后跳预览
                                                tabNavController.currentBackStackEntry
                                                    ?.savedStateHandle
                                                    ?.set(PreviewKeys.NODE, node)
                                                tabNavController.navigate("preview")
                                            }
                                        }
                                    },
                                    onLongClick = {
                                        if (state.selecting) {
                                            vm.toggleSelect(node.path)
                                        } else {
                                            actionNode = node
                                        }
                                    },
                                )
                            }
                        }
                    }
                }
            }
        }
    }

    // ---- 添加（上传 / 新建文件夹）底部面板 ----
    if (showAddSheet) {
        ModalBottomSheet(onDismissRequest = { showAddSheet = false }) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(bottom = 24.dp),
            ) {
                ListItem(
                    headlineContent = { Text("上传文件") },
                    supportingContent = { Text("从相册选择，支持分片秒传") },
                    leadingContent = { Icon(Icons.Filled.Upload, contentDescription = null) },
                    modifier = Modifier.combinedClickable(onClick = {
                        showAddSheet = false
                        pickMedia.launch(
                            ActivityResultContracts.PickVisualMediaRequest(
                                ActivityResultContracts.PickVisualMedia.ImageAndVideo,
                            ),
                        )
                    }),
                )
                ListItem(
                    headlineContent = { Text("上传任意文件") },
                    supportingContent = { Text("文档、压缩包等任意类型") },
                    leadingContent = { Icon(Icons.Filled.Upload, contentDescription = null) },
                    modifier = Modifier.combinedClickable(onClick = {
                        showAddSheet = false
                        pickDocument.launch(arrayOf("*/*"))
                    }),
                )
                ListItem(
                    headlineContent = { Text("新建文件夹") },
                    leadingContent = { Icon(Icons.Filled.Add, contentDescription = null) },
                    modifier = Modifier.combinedClickable(onClick = {
                        showAddSheet = false
                        showMkdirDialog = true
                    }),
                )
            }
        }
    }

    // ---- 新建文件夹 ----
    if (showMkdirDialog) {
        InputDialog(
            title = "新建文件夹",
            label = "文件夹名称",
            confirmText = "创建",
            onConfirm = {
                vm.mkdir(currentPath, it)
                showMkdirDialog = false
            },
            onDismiss = { showMkdirDialog = false },
        )
    }

    // ---- 批量删除确认 ----
    if (showDeleteConfirm) {
        androidx.compose.material3.AlertDialog(
            onDismissRequest = { showDeleteConfirm = false },
            title = { Text("删除") },
            text = { Text("确定删除选中的 ${state.selected.size} 项吗？文件将移入回收站。") },
            confirmButton = {
                Button(onClick = {
                    vm.deleteSelected()
                    showDeleteConfirm = false
                }) { Text("删除") }
            },
            dismissButton = {
                TextButton(onClick = { showDeleteConfirm = false }) { Text("取消") }
            },
        )
    }

    // ---- 长按文件操作宿主（重命名/复制/移动/压缩/删除/收藏/下载/详情） ----
    FileActionHost(
        node = actionNode,
        onMessage = vm::toast,
        onChanged = { vm.load(currentPath) },
        onDismiss = { actionNode = null },
        onDownload = { node -> vm.download(node) },
    )
}

/** 单条文件项 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun FileItemRow(
    node: FileNode,
    selecting: Boolean,
    selected: Boolean,
    onClick: () -> Unit,
    onLongClick: () -> Unit,
) {
    val category = classify(node)
    ListItem(
        modifier = Modifier.combinedClickable(onClick = onClick, onLongClick = onLongClick),
        leadingContent = {
            when {
                selecting -> Checkbox(checked = selected, onCheckedChange = { onClick() })
                else -> {
                    Surface(
                        shape = RoundedCornerShape(10.dp),
                        color = categoryColor(category).copy(alpha = 0.15f),
                        modifier = Modifier.size(44.dp),
                    ) {
                        Box(contentAlignment = Alignment.Center) {
                            Icon(
                                imageVector = if (category == FileCategory.DIR) {
                                    Icons.Filled.Folder
                                } else {
                                    Icons.AutoMirrored.Filled.InsertDriveFile
                                },
                                contentDescription = null,
                                tint = categoryColor(category),
                                modifier = Modifier.size(24.dp),
                            )
                        }
                    }
                }
            }
        },
        headlineContent = {
            Text(node.name, maxLines = 1, overflow = TextOverflow.Ellipsis)
        },
        supportingContent = {
            if (!node.isDir) {
                Text(formatSize(node.size), style = MaterialTheme.typography.bodySmall)
            }
        },
        trailingContent = {
            if (selecting.not()) {
                Icon(
                    Icons.AutoMirrored.Filled.KeyboardArrowRight,
                    contentDescription = null,
                    tint = MaterialTheme.colorScheme.outline,
                )
            }
        },
    )
}

/** 分类 → 图标颜色 */
private fun categoryColor(category: FileCategory) = when (category) {
    FileCategory.DIR -> MaterialTheme.colorScheme.primary
    FileCategory.IMAGE -> CategoryImage
    FileCategory.VIDEO -> CategoryVideo
    FileCategory.AUDIO -> CategoryAudio
    FileCategory.DOC -> CategoryDoc
    FileCategory.SHEET -> CategorySheet
    FileCategory.SLIDE -> CategorySlide
    FileCategory.PDF -> CategoryPdf
    FileCategory.CODE -> CategoryCode
    FileCategory.ARCHIVE -> CategoryArchive
    FileCategory.OTHER -> CategoryOther
}

/** 字节数 → 可读大小 */
internal fun formatSize(bytes: Long): String {
    if (bytes <= 0) return "0 B"
    val units = arrayOf("B", "KB", "MB", "GB", "TB")
    val i = minOf((log(bytes.toDouble()) / log(1024.0)).toInt(), units.size - 1)
    val value = bytes / 1024.0.pow(i.toDouble())
    return if (value >= 100) "${value.toInt()} ${units[i]}" else "%.1f ${units[i]}".format(value)
}

/** 文件页状态 */
data class FilesUiState(
    val path: String = "/",
    val items: List<FileNode> = emptyList(),
    val loading: Boolean = false,
    val selecting: Boolean = false,
    val selected: Set<String> = emptySet(),
)

/**
 * 文件页 ViewModel。
 *
 * 除目录浏览外，还负责：
 * - 上传：把相册 Uri 交给 UploadEngine（分片/秒传/续传），并镜像其任务流
 * - 下载：委托 DownloadManager（MediaStore 保存 + 通知）
 */
class FilesViewModel(
    private val app: SCloudApp,
    private val fileRepo: FileRepository,
    private val uploadEngine: UploadEngine,
) : ViewModel() {

    companion object {
        /** 手动 DI 工厂 */
        val Factory = viewModelFactory {
            initializer {
                val application =
                    this[androidx.lifecycle.ViewModelProvider.AndroidViewModelFactory.APPLICATION_KEY] as SCloudApp
                FilesViewModel(
                    app = application,
                    fileRepo = application.container.fileRepository,
                    uploadEngine = application.container.uploadEngine,
                )
            }
        }
    }

    private val _state = MutableStateFlow(FilesUiState())
    val state: StateFlow<FilesUiState> = _state

    /** 上传任务列表（镜像 UploadEngine.tasks） */
    val uploadTasks: StateFlow<List<UploadTaskState>> = uploadEngine.tasks

    /** 轻提示（由 UI 层 Toast 展示；消费后置空） */
    private val _message = MutableStateFlow<String?>(null)
    val message: StateFlow<String?> = _message

    /** 加载目录 */
    fun load(path: String) {
        _state.value = _state.value.copy(path = path, loading = true)
        viewModelScope.launch {
            try {
                val data = fileRepo.list(path)
                _state.value = _state.value.copy(items = data.items, loading = false)
            } catch (e: SessionRepository.ApiException) {
                _state.value = _state.value.copy(items = emptyList(), loading = false)
                toast(e.message)
            } catch (e: Exception) {
                _state.value = _state.value.copy(items = emptyList(), loading = false)
                toast("加载失败：${e.message ?: "网络错误"}")
            }
        }
    }

    /** 新建文件夹 */
    fun mkdir(path: String, name: String) {
        if (name.isBlank()) return
        viewModelScope.launch {
            try {
                fileRepo.mkdir(path, name.trim())
                load(path)
            } catch (e: Exception) {
                toast(e.message ?: "创建失败")
            }
        }
    }

    /** 多选：长按进入 */
    fun enterSelectMode(path: String) {
        _state.value = _state.value.copy(selecting = true, selected = setOf(path))
    }

    fun toggleSelect(path: String) {
        val next = _state.value.selected.toMutableSet()
        if (!next.add(path)) next.remove(path)
        _state.value = _state.value.copy(selected = next, selecting = next.isNotEmpty())
    }

    fun toggleSelectAll() {
        val s = _state.value
        if (s.selected.size >= s.items.size) {
            _state.value = s.copy(selected = emptySet(), selecting = false)
        } else {
            _state.value = s.copy(selected = s.items.map { it.path }.toSet())
        }
    }

    fun exitSelectMode() {
        _state.value = _state.value.copy(selecting = false, selected = emptySet())
    }

    /** 批量删除（进回收站） */
    fun deleteSelected() {
        val paths = _state.value.selected.toList()
        if (paths.isEmpty()) return
        viewModelScope.launch {
            try {
                fileRepo.delete(paths)
                exitSelectMode()
                load(_state.value.path)
            } catch (e: Exception) {
                toast(e.message ?: "删除失败")
            }
        }
    }

    /**
     * 上传：把选择的 Uri 逐个加入上传引擎。
     * 引擎内部完成哈希 → init（秒传/续传判定）→ 分片 → complete。
     */
    fun enqueueUploads(uris: List<Uri>, dirPath: String) {
        viewModelScope.launch {
            for (uri in uris) {
                runCatching {
                    val request = uploadEngine.createRequest(app, uri, dirPath)
                    uploadEngine.enqueue(request)
                }.onFailure {
                    toast("加入上传失败：${it.message ?: "未知错误"}")
                }
            }
        }
    }

    /** 取消上传任务 */
    fun cancelUpload(taskId: String) {
        uploadEngine.remove(taskId)
    }

    /** 下载到本地（MediaStore + 通知） */
    fun download(node: FileNode) {
        app.container.downloadManager.downloadAsync(node.path, node.name) { uri ->
            toast(if (uri != null) "已保存到下载目录" else "下载失败")
        }
    }

    /** 展示轻提示 */
    fun toast(text: String?) {
        _message.value = text
    }

    /** 提示已消费（UI 显示后调用，避免重复弹出） */
    fun consumeMessage() {
        _message.value = null
    }
}
