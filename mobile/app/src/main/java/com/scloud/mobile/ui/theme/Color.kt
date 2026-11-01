package com.scloud.mobile.ui.theme

import androidx.compose.ui.graphics.Color

/**
 * M3 颜色令牌 — 与 frontend/web 端同一套语义色（基准色板 seed #00639B）。
 * 完整 tonal palette 由 Theme.kt 的 lightColorScheme/darkColorScheme 声明。
 */
val PrimaryLight = Color(0xFF00639B)
val OnPrimaryLight = Color(0xFFFFFFFF)
val PrimaryContainerLight = Color(0xFFCBE5FF)
val OnPrimaryContainerLight = Color(0xFF001D33)

val PrimaryDark = Color(0xFF97CBFF)
val OnPrimaryDark = Color(0xFF003352)
val PrimaryContainerDark = Color(0xFF004B76)
val OnPrimaryContainerDark = Color(0xFFCBE5FF)

val ErrorLight = Color(0xFFBA1A1A)
val ErrorContainerLight = Color(0xFFFFDAD6)
val ErrorDark = Color(0xFFFFB4AB)
val ErrorContainerDark = Color(0xFF93000A)

/** 文件类型分类色（浅色），深色模式在 FileIcon 组件中对应换挡 */
val CategoryImage = Color(0xFF2C6C25)
val CategoryVideo = Color(0xFFB3261E)
val CategoryAudio = Color(0xFF1C5BB3)
val CategoryDoc = Color(0xFF0B4A8F)
val CategorySheet = Color(0xFF1E7145)
val CategorySlide = Color(0xFFB2600A)
val CategoryPdf = Color(0xFFC5221F)
val CategoryCode = Color(0xFF5038A8)
val CategoryArchive = Color(0xFF7A5B3A)
val CategoryOther = Color(0xFF73777F)
