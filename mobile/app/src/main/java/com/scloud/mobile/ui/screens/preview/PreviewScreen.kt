package com.scloud.mobile.ui.screens.preview

import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.detectTransformGestures
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.InsertDriveFile
import androidx.compose.material.icons.filled.Pause
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilledTonalIconButton
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Slider
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.lifecycle.viewmodel.compose.viewModel
import androidx.media3.common.MediaItem
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.ui.PlayerView
import coil.compose.AsyncImage
import com.scloud.mobile.data.model.FileNode
import com.scloud.mobile.ui.theme.CategoryAudio
import kotlinx.coroutines.delay

/**
 * 文件在线预览页。
 *
 * 结构：Scaffold + TopAppBar（文件名 + 返回）→ 内容区按 [PreviewKind] 分发：
 * - [PreviewKind.IMAGE]：Coil [AsyncImage]，支持双指缩放与拖拽；
 * - [PreviewKind.VIDEO]：ExoPlayer + [PlayerView]（自带控制条，支持 seek/全屏）；
 * - [PreviewKind.AUDIO]：ExoPlayer 无界面播放 + 自绘播放条（500ms 轮询进度）；
 * - [PreviewKind.TEXT]：等宽字体只读文本，双向滚动；
 * - [PreviewKind.UNSUPPORTED]：居中提示。
 *
 * 媒体地址统一由 [PreviewViewModel.previewUrl] 生成（带票据），播放器/图片库
 * 直接以该 URL 发起 Range 流式请求，无需 Authorization 头。
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun PreviewScreen(
    node: FileNode,
    onBack: () -> Unit,
    vm: PreviewViewModel = viewModel(factory = PreviewViewModel.Factory),
) {
    val state by vm.state.collectAsState()

    // 文件切换（路径变化）→ 重新加载
    LaunchedEffect(node.path) {
        vm.load(node)
    }

    Scaffold(
        topBar = {
            TopAppBar(
                title = {
                    Text(
                        text = node.name,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                },
                navigationIcon = {
                    IconButton(onClick = onBack) {
                        Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "返回")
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
                state.loading -> {
                    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                        CircularProgressIndicator()
                    }
                }

                state.error != null -> {
                    ErrorContent(
                        message = state.error.orEmpty(),
                        onRetry = { vm.load(node) },
                    )
                }

                else -> when (state.kind) {
                    PreviewKind.IMAGE -> {
                        val url = state.ticket?.let { vm.previewUrl(node.path, it) }
                        if (url == null) {
                            ErrorContent(message = "缺少媒体票据，无法预览", onRetry = { vm.load(node) })
                        } else {
                            ZoomableImage(url = url)
                        }
                    }

                    PreviewKind.VIDEO -> {
                        val url = state.ticket?.let { vm.previewUrl(node.path, it) }
                        if (url == null) {
                            ErrorContent(message = "缺少媒体票据，无法预览", onRetry = { vm.load(node) })
                        } else {
                            VideoPreview(url = url)
                        }
                    }

                    PreviewKind.AUDIO -> {
                        val url = state.ticket?.let { vm.previewUrl(node.path, it) }
                        if (url == null) {
                            ErrorContent(message = "缺少媒体票据，无法预览", onRetry = { vm.load(node) })
                        } else {
                            AudioPreview(
                                url = url,
                                title = node.name,
                                coverLabel = if (node.ext.isBlank()) "音频" else node.ext.uppercase(),
                            )
                        }
                    }

                    PreviewKind.TEXT -> TextPreview(content = state.textContent)

                    PreviewKind.UNSUPPORTED -> UnsupportedPreview(node = node)
                }
            }
        }
    }
}

/** 错误态：提示 + 重试 */
@Composable
private fun ErrorContent(
    message: String,
    onRetry: () -> Unit,
) {
    Column(
        modifier = Modifier.fillMaxSize(),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.Center,
    ) {
        Text(
            text = message,
            color = MaterialTheme.colorScheme.error,
            style = MaterialTheme.typography.bodyMedium,
            modifier = Modifier.padding(horizontal = 32.dp),
        )
        Spacer(Modifier.height(8.dp))
        TextButton(onClick = onRetry) { Text("重试") }
    }
}

/**
 * 图片预览：Coil 加载 + 双指缩放/拖拽。
 *
 * 缩放范围 1x~5x；缩放回 1x 时偏移量自动被夹回 0（无需额外复位逻辑）。
 */
@Composable
private fun ZoomableImage(url: String) {
    var scale by remember { mutableStateOf(1f) }
    var offset by remember { mutableStateOf(Offset.Zero) }

    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(Color.Black)
            .clipToBounds()
            .pointerInput(Unit) {
                detectTransformGestures { _, pan, zoom, _ ->
                    scale = (scale * zoom).coerceIn(1f, 5f)
                    // 可视区域内允许的最大平移量（随缩放倍数变化）
                    val maxX = (size.width * (scale - 1f)) / 2f
                    val maxY = (size.height * (scale - 1f)) / 2f
                    offset = Offset(
                        x = (offset.x + pan.x * scale).coerceIn(-maxX, maxX),
                        y = (offset.y + pan.y * scale).coerceIn(-maxY, maxY),
                    )
                }
            },
        contentAlignment = Alignment.Center,
    ) {
        AsyncImage(
            model = url,
            contentDescription = null,
            contentScale = ContentScale.Fit,
            modifier = Modifier
                .fillMaxSize()
                .graphicsLayer(
                    scaleX = scale,
                    scaleY = scale,
                    translationX = offset.x,
                    translationY = offset.y,
                ),
        )
    }
}

/**
 * 视频预览：ExoPlayer + PlayerView。
 *
 * 播放器生命周期由 [remember]/[DisposableEffect] 以 url 为键管理：
 * 切换文件时旧播放器在 onDispose 中释放，避免泄漏与音频叠加。
 */
@Composable
private fun VideoPreview(url: String) {
    val context = LocalContext.current
    val player = remember(url) {
        ExoPlayer.Builder(context).build().apply {
            setMediaItem(MediaItem.fromUri(url))
            prepare()
            playWhenReady = true
        }
    }

    DisposableEffect(url) {
        onDispose { player.release() }
    }

    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(Color.Black),
        contentAlignment = Alignment.Center,
    ) {
        AndroidView(
            factory = { ctx ->
                PlayerView(ctx).apply {
                    this.player = player
                    useController = true
                    setShowNextButton(false)
                    setShowPreviousButton(false)
                }
            },
            modifier = Modifier.fillMaxSize(),
        )
    }
}

/**
 * 音频预览：无界面 ExoPlayer + 自绘控制条。
 *
 * 进度/时长/播放态通过 [LaunchedEffect] 每 500ms 轮询同步到 Compose 状态
 * （Media3 无内置的 Compose 状态适配，轮询足够轻量且实现简单可靠）。
 */
@Composable
private fun AudioPreview(
    url: String,
    title: String,
    coverLabel: String,
) {
    val context = LocalContext.current
    val player = remember(url) {
        ExoPlayer.Builder(context).build().apply {
            setMediaItem(MediaItem.fromUri(url))
            prepare()
        }
    }

    DisposableEffect(url) {
        onDispose { player.release() }
    }

    var playing by remember(url) { mutableStateOf(false) }
    var position by remember(url) { mutableStateOf(0L) }
    var duration by remember(url) { mutableStateOf(0L) }
    // 拖动进度条期间暂停轮询回写，避免拖拽被 500ms 轮询打断
    var scrubbing by remember(url) { mutableStateOf(false) }

    LaunchedEffect(url) {
        while (true) {
            playing = player.isPlaying
            if (!scrubbing) {
                position = player.currentPosition.coerceAtLeast(0L)
            }
            // 时长未知时 Media3 返回负数（TIME_UNSET），归一到 0
            duration = player.duration.coerceAtLeast(0L)
            delay(500L)
        }
    }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .padding(horizontal = 24.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.Center,
    ) {
        // 音频封面占位：圆形色底 + 扩展名（无封面图时的通用做法）
        Surface(
            shape = CircleShape,
            color = CategoryAudio.copy(alpha = 0.15f),
            modifier = Modifier.size(120.dp),
        ) {
            Box(contentAlignment = Alignment.Center) {
                Text(
                    text = coverLabel,
                    style = MaterialTheme.typography.headlineMedium,
                    color = CategoryAudio,
                )
            }
        }
        Spacer(Modifier.height(24.dp))
        Text(
            text = title,
            style = MaterialTheme.typography.titleMedium,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
        )
        Spacer(Modifier.height(24.dp))

        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(
                text = formatDuration(position),
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            Slider(
                value = if (duration > 0L) (position.toFloat() / duration).coerceIn(0f, 1f) else 0f,
                onValueChange = { ratio ->
                    // 拖动进度：仅时长已知时 seek
                    if (duration > 0L) {
                        scrubbing = true
                        position = (ratio * duration).toLong()
                    }
                },
                onValueChangeFinished = {
                    if (duration > 0L) player.seekTo(position)
                    scrubbing = false
                },
                enabled = duration > 0L,
                modifier = Modifier
                    .weight(1f)
                    .padding(horizontal = 8.dp),
            )
            Text(
                text = formatDuration(duration),
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }

        Spacer(Modifier.height(16.dp))
        FilledTonalIconButton(
            onClick = {
                val next = !player.playWhenReady
                player.playWhenReady = next
                playing = next
            },
            modifier = Modifier.size(64.dp),
        ) {
            Icon(
                imageVector = if (playing) Icons.Filled.Pause else Icons.Filled.PlayArrow,
                contentDescription = if (playing) "暂停" else "播放",
                modifier = Modifier.size(32.dp),
            )
        }

        Spacer(Modifier.height(8.dp))
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            TextButton(onClick = {
                val total = player.duration.coerceAtLeast(0L)
                val target = (player.currentPosition - 15_000L).coerceAtLeast(0L)
                player.seekTo(target)
                position = target
                duration = total
            }) {
                Text("后退 15 秒")
            }
            TextButton(onClick = {
                val total = player.duration.coerceAtLeast(0L)
                val target = (player.currentPosition + 15_000L).coerceAtMost(total)
                player.seekTo(target)
                position = target
                duration = total
            }) {
                Text("前进 15 秒")
            }
        }
    }
}

/** 文本预览：等宽小字号，垂直 + 水平滚动 */
@Composable
private fun TextPreview(content: String) {
    val verticalScroll = rememberScrollState()
    val horizontalScroll = rememberScrollState()
    Box(
        modifier = Modifier
            .fillMaxSize()
            .verticalScroll(verticalScroll)
            .horizontalScroll(horizontalScroll)
            .padding(12.dp),
    ) {
        Text(
            text = content,
            style = MaterialTheme.typography.bodySmall.copy(
                fontFamily = FontFamily.Monospace,
                fontSize = 12.sp,
                lineHeight = 18.sp,
            ),
        )
    }
}

/** 不支持预览：居中图标 + 提示 */
@Composable
private fun UnsupportedPreview(node: FileNode) {
    Column(
        modifier = Modifier.fillMaxSize(),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.Center,
    ) {
        Icon(
            imageVector = Icons.AutoMirrored.Filled.InsertDriveFile,
            contentDescription = null,
            tint = MaterialTheme.colorScheme.outline,
            modifier = Modifier.size(72.dp),
        )
        Spacer(Modifier.height(16.dp))
        Text("暂不支持预览", style = MaterialTheme.typography.titleMedium)
        Spacer(Modifier.height(4.dp))
        val typeLabel = when {
            node.ext.isNotBlank() -> ".${node.ext}"
            node.mime.isNotBlank() -> node.mime
            else -> "未知类型"
        }
        Text(
            text = typeLabel,
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
}

/** 毫秒 → mm:ss（超过 1 小时显示 h:mm:ss） */
private fun formatDuration(ms: Long): String {
    if (ms <= 0L) return "00:00"
    val totalSeconds = ms / 1000L
    val hours = totalSeconds / 3600L
    val minutes = (totalSeconds % 3600L) / 60L
    val seconds = totalSeconds % 60L
    val mm = minutes.toString().padStart(2, '0')
    val ss = seconds.toString().padStart(2, '0')
    return if (hours > 0L) "$hours:$mm:$ss" else "$mm:$ss"
}
