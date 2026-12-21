package com.scloud.mobile.data.api

import com.scloud.mobile.data.model.ApiResult
import com.scloud.mobile.data.model.FileListData
import com.scloud.mobile.data.model.LoginData
import com.scloud.mobile.data.model.SessionCheckData
import com.scloud.mobile.data.model.Share
import com.scloud.mobile.data.model.ShareCreateReq
import com.scloud.mobile.data.model.ShareListData
import com.scloud.mobile.data.model.TrashItem
import com.scloud.mobile.data.model.UploadCompleteData
import com.scloud.mobile.data.model.UploadInitData
import com.scloud.mobile.data.model.UploadStatusData
import kotlinx.serialization.Serializable
import okhttp3.MultipartBody
import okhttp3.RequestBody
import retrofit2.http.Body
import retrofit2.http.DELETE
import retrofit2.http.GET
import retrofit2.http.Header
import retrofit2.http.Multipart
import retrofit2.http.PATCH
import retrofit2.http.POST
import retrofit2.http.Part
import retrofit2.http.Path
import retrofit2.http.Query
import retrofit2.http.Streaming
import retrofit2.Response

/**
 * Retrofit 接口 — 对齐后端 routes.go。
 *
 * 统一返回 ApiResult<T>（code != 0 为业务错误）；
 * 二进制下载接口用 @Streaming + Response<ResponseBody>。
 */

// ============================================================
// 认证（/auth/*）
// ============================================================
interface AuthApi {

    @POST("api/v1/auth/login")
    suspend fun login(@Body body: LoginReq): ApiResult<LoginData>

    /** 登出：携带 X-Refresh-Token 供后端吊销 session（App 无 cookie，null 时自动省略该头） */
    @POST("api/v1/auth/logout")
    suspend fun logout(@Header("X-Refresh-Token") refreshToken: String? = null): ApiResult<Unit>

    @GET("api/v1/auth/me")
    suspend fun me(): ApiResult<LoginData>

    @GET("api/v1/auth/session-check")
    suspend fun sessionCheck(): ApiResult<SessionCheckData>

    @POST("api/v1/auth/unlock")
    suspend fun unlock(@Body body: UnlockReq): ApiResult<LoginData>

    @POST("api/v1/auth/lock-pin")
    suspend fun setLockPin(@Body body: LockPinReq): ApiResult<Unit>

    @GET("api/v1/auth/lock-pin/status")
    suspend fun lockPinStatus(): ApiResult<LockPinStatusData>

    @Serializable
    data class LoginReq(val username: String, val password: String)

    @Serializable
    data class UnlockReq(val pin: String)

    @Serializable
    data class LockPinReq(val pin: String, val oldPin: String? = null)

    @Serializable
    data class LockPinStatusData(val hasPin: Boolean = false)
}

// ============================================================
// 文件（/files/* 与 /favorites、/trash、/search）
// ============================================================
interface FileApi {

    @GET("api/v1/files")
    suspend fun list(
        @Query("path") path: String,
        @Query("page") page: Int = 1,
        @Query("pageSize") pageSize: Int = 50,
        @Query("sort") sort: String? = null,
        @Query("dir") dir: String? = null,
    ): ApiResult<FileListData>

    @GET("api/v1/files/recent")
    suspend fun recent(): ApiResult<FileListData>

    /** 文件详细属性 */
    @GET("api/v1/files/properties")
    suspend fun properties(@Query("path") path: String): ApiResult<com.scloud.mobile.data.model.FileProperties>

    @POST("api/v1/files/mkdir")
    suspend fun mkdir(@Body body: MkdirReq): ApiResult<Unit>

    @POST("api/v1/files/rename")
    suspend fun rename(@Body body: RenameReq): ApiResult<Unit>

    @POST("api/v1/files/copy")
    suspend fun copy(@Body body: CopyMoveReq): ApiResult<Unit>

    @POST("api/v1/files/move")
    suspend fun move(@Body body: CopyMoveReq): ApiResult<Unit>

    @POST("api/v1/files/delete")
    suspend fun delete(@Body body: DeleteReq): ApiResult<Unit>

    @POST("api/v1/files/zip")
    suspend fun zip(@Body body: ZipReq): ApiResult<Unit>

    @POST("api/v1/files/unzip")
    suspend fun unzip(@Body body: UnzipReq): ApiResult<Unit>

    @GET("api/v1/favorites")
    suspend fun favorites(): ApiResult<FileListData>

    @POST("api/v1/favorites")
    suspend fun addFavorite(@Body body: FavoriteReq): ApiResult<Unit>

    @DELETE("api/v1/favorites")
    suspend fun removeFavorite(@Query("path") path: String): ApiResult<Unit>

    /** 回收站列表 */
    @GET("api/v1/trash")
    suspend fun trash(): ApiResult<TrashListData>

    /** 回收站恢复 */
    @POST("api/v1/trash/restore")
    suspend fun restoreTrash(@Body body: TrashIdsReq): ApiResult<Unit>

    @POST("api/v1/trash/empty")
    suspend fun emptyTrash(): ApiResult<Unit>

    /** 彻底删除 */
    @DELETE("api/v1/trash/{id}")
    suspend fun purgeTrash(@Path("id") id: String): ApiResult<Unit>

    @GET("api/v1/search")
    suspend fun search(@Query("q") query: String): ApiResult<FileListData>

    /**
     * 媒体访问票据：<img>/<video> 无法携带 Authorization 头，
     * 先换取绑定 path 的票据放进 URL（/preview?path=&ticket=）。
     */
    @GET("api/v1/files/media-ticket")
    suspend fun mediaTicket(@Query("path") path: String): ApiResult<MediaTicketData>

    /** 下载文件（流式，避免整文件入内存） */
    @Streaming
    @GET("api/v1/files/download")
    suspend fun download(@Query("path") path: String): Response<okhttp3.ResponseBody>

    /** 文本内容读取（文本编辑/预览） */
    @GET("api/v1/files/content")
    suspend fun getContent(@Query("path") path: String): ApiResult<TextContentData>

    @Serializable
    data class MkdirReq(val path: String, val name: String)

    @Serializable
    data class RenameReq(val path: String, val name: String)

    @Serializable
    data class CopyMoveReq(val srcPaths: List<String>, val dstPath: String)

    @Serializable
    data class DeleteReq(val paths: List<String>)

    @Serializable
    data class ZipReq(val paths: List<String>, val dstName: String)

    @Serializable
    data class UnzipReq(val path: String)

    @Serializable
    data class FavoriteReq(val path: String)

    @Serializable
    data class TrashIdsReq(val ids: List<String>)
}

// ============================================================
// 分享（/shares）
// ============================================================
interface ShareApi {

    @POST("api/v1/shares")
    suspend fun create(@Body body: ShareCreateReq): ApiResult<Share>

    @GET("api/v1/shares")
    suspend fun list(): ApiResult<ShareListData>

    /** 更新分享（密码/过期/次数） */
    @PATCH("api/v1/shares/{id}")
    suspend fun update(@Path("id") id: String, @Body body: ShareUpdateReq): ApiResult<Share>

    @DELETE("api/v1/shares/{id}")
    suspend fun remove(@Path("id") id: String): ApiResult<Unit>

    @Serializable
    data class ShareUpdateReq(
        val password: String? = null,
        val expireAt: String? = null,
        val maxDownloads: Long? = null,
    )
}

// ============================================================
// 上传（/upload/*）
// ============================================================
interface UploadApi {

    /** 初始化上传 / 秒传检查 */
    @POST("api/v1/upload/init")
    suspend fun init(@Body body: InitReq): ApiResult<UploadInitData>

    /** 分片上传（multipart：uploadId/index/total + chunk 二进制） */
    @Multipart
    @POST("api/v1/upload/chunk")
    suspend fun uploadChunk(
        @Part("uploadId") uploadId: RequestBody,
        @Part("index") index: RequestBody,
        @Part("total") total: RequestBody,
        @Part chunk: MultipartBody.Part,
    ): ApiResult<Unit>

    /** 合并分片 */
    @POST("api/v1/upload/complete")
    suspend fun complete(@Body body: CompleteReq): ApiResult<UploadCompleteData>

    /** 查询已传分片（断点续传） */
    @GET("api/v1/upload/status")
    suspend fun status(@Query("uploadId") uploadId: String): ApiResult<UploadStatusData>

    /** 取消上传并清理临时分片 */
    @POST("api/v1/upload/abort")
    suspend fun abort(@Body body: AbortReq): ApiResult<Unit>

    @Serializable
    data class InitReq(
        val path: String,
        val name: String,
        val size: Long,
        val sha256: String,
        val mtime: Long,
    )

    @Serializable
    data class CompleteReq(
        val uploadId: String,
        val path: String,
        val name: String,
        val sha256: String,
    )

    @Serializable
    data class AbortReq(val uploadId: String)
}
