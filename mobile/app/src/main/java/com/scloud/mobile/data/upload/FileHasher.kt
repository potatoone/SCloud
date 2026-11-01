package com.scloud.mobile.data.upload

import android.content.Context
import android.net.Uri
import android.provider.OpenableColumns
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.IOException
import java.io.InputStream
import java.security.MessageDigest

/**
 * 文件指纹与元信息工具 —— 上传前的准备阶段。
 *
 * 设计要点：
 * 1. 全部方法切到 [Dispatchers.IO] 执行，主线程可直接调用；
 * 2. 统一走 [ContentResolver]（兼容 SAF / Photo Picker / MediaStore 等各类 Uri）；
 * 3. 哈希为流式计算（4KB 缓冲区），不将整个文件载入内存，大文件安全。
 */
object FileHasher {

    /** 读取缓冲区大小：4KB */
    private const val BUFFER_SIZE = 4096

    /** 小写十六进制字符表 */
    private val HEX_DIGITS = "0123456789abcdef".toCharArray()

    /**
     * 计算文件内容的 SHA-256（小写 hex，64 字符）。
     *
     * 用于秒传检查与合并校验，须与 Web 端 `hasher.ts` 结果一致（同算法、同编码）。
     *
     * @param context 建议使用 applicationContext
     * @param uri 目标文件 Uri
     * @throws IOException 文件不可读时抛出
     */
    suspend fun sha256(context: Context, uri: Uri): String = withContext(Dispatchers.IO) {
        val digest = MessageDigest.getInstance("SHA-256")
        val buffer = ByteArray(BUFFER_SIZE)
        openStream(context, uri).use { input ->
            while (true) {
                val read = input.read(buffer)
                if (read < 0) break
                if (read > 0) digest.update(buffer, 0, read)
            }
        }
        toHex(digest.digest())
    }

    /**
     * 读取文件展示名（OpenableColumns.DISPLAY_NAME）。
     *
     * 查询不到时回退到 Uri 的最后一段路径，再回退 "unknown"。
     */
    suspend fun fileName(context: Context, uri: Uri): String = withContext(Dispatchers.IO) {
        val name = runCatching {
            context.contentResolver.query(uri, null, null, null, null)?.use { cursor ->
                val index = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                if (index >= 0 && cursor.moveToFirst()) cursor.getString(index) else null
            }
        }.getOrNull()
        name?.takeIf { it.isNotBlank() } ?: uri.lastPathSegment?.takeIf { it.isNotBlank() } ?: "unknown"
    }

    /**
     * 读取文件大小（字节，OpenableColumns.SIZE）。
     *
     * SIZE 列不可用时回退到 AssetFileDescriptor 长度；仍未知则返回 0。
     */
    suspend fun fileSize(context: Context, uri: Uri): Long = withContext(Dispatchers.IO) {
        val size = runCatching {
            context.contentResolver.query(uri, null, null, null, null)?.use { cursor ->
                val index = cursor.getColumnIndex(OpenableColumns.SIZE)
                if (index >= 0 && cursor.moveToFirst()) cursor.getLong(index) else null
            }
        }.getOrNull()
        if (size != null && size >= 0L) return@withContext size

        // 回退：文件描述符长度（-1 表示未知长度）
        val descriptorLength = runCatching {
            context.contentResolver.openAssetFileDescriptor(uri, "r")?.use { it.length } ?: -1L
        }.getOrDefault(-1L)
        if (descriptorLength >= 0L) descriptorLength else 0L
    }

    /** 打开文件输入流；不可读时抛 IOException（避免上层 NPE） */
    private fun openStream(context: Context, uri: Uri): InputStream =
        context.contentResolver.openInputStream(uri) ?: throw IOException("无法打开文件：$uri")

    /** 字节数组 → 小写十六进制字符串 */
    private fun toHex(bytes: ByteArray): String {
        val out = CharArray(bytes.size * 2)
        var p = 0
        for (b in bytes) {
            val v = b.toInt() and 0xFF
            out[p++] = HEX_DIGITS[v ushr 4]
            out[p++] = HEX_DIGITS[v and 0x0F]
        }
        return String(out)
    }
}
