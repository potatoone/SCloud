package com.scloud.mobile.data.repo

import com.scloud.mobile.core.ApiClient
import com.scloud.mobile.data.api.FileApi
import com.scloud.mobile.data.model.FileListData

/**
 * 文件仓库 — 目录浏览/操作/收藏/搜索的统一入口。
 *
 * 统一解包 ApiResult（code != 0 抛 [SessionRepository.ApiException]）。
 */
class FileRepository(
    private val fileApi: FileApi,
    private val sessionRepo: SessionRepository,
) {

    /** 列目录 */
    suspend fun list(path: String, page: Int = 1, sort: String? = null, dir: String? = null): FileListData =
        unwrap { fileApi.list(path, page = page, sort = sort, dir = dir) }

    /** 最近访问 */
    suspend fun recent(): FileListData = unwrap { fileApi.recent() }

    /** 创建文件夹 */
    suspend fun mkdir(path: String, name: String) = unwrap { fileApi.mkdir(FileApi.MkdirReq(path, name)) }

    /** 重命名 */
    suspend fun rename(path: String, name: String) = unwrap { fileApi.rename(FileApi.RenameReq(path, name)) }

    /** 删除（进回收站） */
    suspend fun delete(paths: List<String>) = unwrap { fileApi.delete(FileApi.DeleteReq(paths)) }

    /** 添加收藏 */
    suspend fun addFavorite(path: String) = unwrap { fileApi.addFavorite(FileApi.FavoriteReq(path)) }

    /** 全局搜索 */
    suspend fun search(query: String): FileListData = unwrap { fileApi.search(query) }

    private inline fun <T> unwrap(block: () -> com.scloud.mobile.data.model.ApiResult<T>): T {
        val result = block()
        if (!result.isSuccess) {
            throw SessionRepository.ApiException(result.code, result.message)
        }
        return result.data ?: throw SessionRepository.ApiException(result.code, "响应缺少数据")
    }
}
