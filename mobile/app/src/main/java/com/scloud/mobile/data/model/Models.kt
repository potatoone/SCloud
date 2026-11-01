package com.scloud.mobile.data.model

import kotlinx.serialization.Serializable

/**
 * 数据模型 — 与后端 DTO 字段一一对应（camelCase 契约）。
 *
 * 类型契约与 frontend/src/types/*.ts 保持一致（冻结契约），
 * 后端字段演进通过 ignoreUnknownKeys 向前兼容。
 */

/** 统一响应体 { code, message, data }；code === 0 为成功 */
@Serializable
data class ApiResult<T>(
    val code: Int,
    val message: String = "",
    val data: T? = null,
) {
    val isSuccess: Boolean get() = code == 0
}

// ============================================================
// 用户
// ============================================================

@Serializable
data class User(
    val id: String,
    val username: String,
    val nickname: String = "",
    val email: String? = null,
    val avatar: String? = null,
    val role: String = "user",
    val quotaBytes: Long = 0,
    val usedBytes: Long = 0,
    val groups: List<UserGroup> = emptyList(),
)

@Serializable
data class UserGroup(val id: String, val name: String)

/** 登录响应（refreshToken 为后端配合移动端的扩展字段，当前版本可能缺省） */
@Serializable
data class LoginData(
    val user: User,
    val accessToken: String? = null,
    val refreshToken: String? = null,
)

/** 会话检查响应 */
@Serializable
data class SessionCheckData(
    val valid: Boolean = false,
    val user: User? = null,
)

// ============================================================
// 文件
// ============================================================

/** 节点类型：file / dir */
@Serializable
data class FileNode(
    val id: String,
    val name: String,
    val path: String,
    val parentPath: String = "",
    val type: String,
    val size: Long = 0,
    val mime: String = "",
    val ext: String = "",
    val ownerId: String = "",
    val ownerName: String = "",
    val storageId: String = "",
    val sha256: String? = null,
    val createdAt: String = "",
    val updatedAt: String = "",
    val perms: Int = 0,
    val hasThumb: Boolean = false,
) {
    val isDir: Boolean get() = type == "dir"
}

@Serializable
data class FileListData(
    val items: List<FileNode> = emptyList(),
    val total: Int = 0,
)

// ============================================================
// 分享
// ============================================================

@Serializable
data class Share(
    val id: String,
    val nodeId: String = "",
    val nodeName: String = "",
    val isDir: Boolean = false,
    val token: String = "",
    val url: String = "",
    /**
     * 分享备注（后端必填，1-100 字符）。
     *
     * 分享链接一旦发出就独立于 ACL 权限体系（改权限不会让它失效），备注因此是
     * 用户辨认"这条链接给谁、为何发"的唯一线索。给默认值是为了兼容后端升级前
     * 的响应，避免老服务端返回缺失字段时反序列化失败。
     */
    val remark: String = "",
    val hasPassword: Boolean = false,
    val expireAt: String? = null,
    val maxDownloads: Long? = null,
    val downloads: Int = 0,
    val createdAt: String = "",
)

@Serializable
data class ShareListData(
    val items: List<Share> = emptyList(),
    val total: Int = 0,
)

/** 创建分享请求 */
@Serializable
data class ShareCreateReq(
    val path: String,
    /**
     * 分享备注（必填，1-100 字符）。
     *
     * 刻意不给默认值：后端已强制校验，缺失会返回 400。不给默认值可让
     * "忘记填写备注"在编译期暴露，而不是在运行时变成一个失败的请求。
     */
    val remark: String,
    val password: String? = null,
    val expireAt: String? = null,
    val maxDownloads: Long? = null,
)

// ============================================================
// 回收站
// ============================================================

@Serializable
data class TrashItem(
    val id: String,
    val path: String = "",
    val name: String = "",
    val isDir: Boolean = false,
    val size: Long = 0,
    val deletedAt: String = "",
    val expireAt: String? = null,
)

@Serializable
data class TrashListData(
    val items: List<TrashItem> = emptyList(),
    val total: Int = 0,
)

// ============================================================
// 预览 / 内容
// ============================================================

/** 媒体访问票据（/preview 流的 URL 凭证） */
@Serializable
data class MediaTicketData(
    val ticket: String,
    val expiresAt: Long = 0,
)

/** 文本文件内容 */
@Serializable
data class TextContentData(
    val path: String = "",
    val content: String = "",
    val language: String? = null,
    val updatedAt: String = "",
    val size: Long = 0,
    val mime: String = "",
)

/** 文件详细属性 */
@Serializable
data class FileProperties(
    val path: String = "",
    val name: String = "",
    val type: String = "",
    val size: Long = 0,
    val mime: String = "",
    val ext: String = "",
    val createdAt: String = "",
    val updatedAt: String = "",
    val sha256: String? = null,
    val perms: Int = 0,
    val ownerId: String = "",
    val ownerName: String = "",
    val childCount: Int? = null,
    val totalSize: Long? = null,
)

// ============================================================
// 上传
// ============================================================

/**
 * POST /upload/init 响应。
 * 秒传命中：instant=true 且返回 node；否则返回 uploadId + 已传分片（断点续传）。
 */
@Serializable
data class UploadInitData(
    val instant: Boolean? = null,
    val node: FileNode? = null,
    val uploadId: String? = null,
    val uploaded: List<Int>? = null,
    val chunkSize: Long? = null,
)

/** POST /upload/complete 响应 */
@Serializable
data class UploadCompleteData(
    val node: FileNode? = null,
)

/** GET /upload/status 响应 */
@Serializable
data class UploadStatusData(
    val uploadId: String = "",
    val uploaded: List<Int> = emptyList(),
    val chunkSize: Long = 0,
    val total: Int = 0,
)
