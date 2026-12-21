package com.scloud.mobile.data.repo

import com.scloud.mobile.core.ApiClient
import com.scloud.mobile.core.TokenStore
import com.scloud.mobile.data.api.AuthApi
import com.scloud.mobile.data.model.LoginData
import com.scloud.mobile.data.model.User
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow

/**
 * 会话仓库 — 登录/登出/恢复/解锁的统一入口。
 *
 * 职责：
 * 1. 调用 AuthApi 并解包 ApiResult（code != 0 抛 [ApiException]）；
 * 2. 同步双 token 到 [TokenStore]；
 * 3. 维护 [user] 状态流，UI 层订阅渲染。
 */
class SessionRepository(
    private val authApi: AuthApi,
    private val tokenStore: TokenStore,
) {

    /** 后端业务错误（code != 0） */
    class ApiException(val code: Int, message: String) : Exception(message)

    private val _user = MutableStateFlow<User?>(null)
    /** 当前用户；null = 未登录 */
    val user: StateFlow<User?> = _user

    /** 密码登录 */
    suspend fun login(username: String, password: String): User {
        val data = unwrap { authApi.login(AuthApi.LoginReq(username, password)) }
        applySession(data)
        return data.user
    }

    /**
     * 冷启动会话恢复。
     * session-check 仅校验不签发；无效时 TokenAuthenticator 会在后续请求 401 时
     * 自动走刷新。返回恢复出的用户（未恢复返回 null）。
     */
    suspend fun restore(): User? {
        return runCatching {
            unwrap { authApi.sessionCheck() }.user
        }.getOrNull()?.also { _user.value = it }
    }

    /** PIN 解锁 */
    suspend fun unlock(pin: String): User {
        val data = unwrap { authApi.unlock(AuthApi.UnlockReq(pin)) }
        applySession(data)
        return data.user
    }

    /** 查询当前会话是否已设置锁屏 PIN（失败时按未设置处理，避免卡在锁屏） */
    suspend fun hasLockPin(): Boolean {
        return runCatching { unwrap { authApi.lockPinStatus() }.hasPin }.getOrDefault(false)
    }

    /** 登出：清服务端会话 + 清本地凭证 */
    suspend fun logout() {
        // App 无 cookie，携带本地 refresh token 让后端真正吊销 session（失败不阻断本地清理）
        val refreshToken = runCatching { tokenStore.refreshAccessToken() }.getOrNull()
        runCatching { authApi.logout(refreshToken) }
        tokenStore.clear()
        _user.value = null
    }

    /**
     * 仅清本地凭证（不调服务端登出）。
     * 用于锁屏页"使用密码登录"：本地令牌清空后必须重新走账号密码登录，
     * 而不能像此前那样直接 onUnlocked 跳过 PIN 验证（安全绕过）。
     */
    fun clearLocal() {
        tokenStore.clear()
        _user.value = null
    }

    /** 应用登录/刷新返回的凭证 */
    private fun applySession(data: LoginData) {
        data.accessToken?.let { tokenStore.setAccessToken(it) }
        data.refreshToken?.let { tokenStore.storeRefreshTokenBlocking(it) }
        _user.value = data.user
    }

    /** 解包 ApiResult：code != 0 时抛业务异常 */
    private inline fun <T> unwrap(block: () -> com.scloud.mobile.data.model.ApiResult<T>): T {
        val result = block()
        if (!result.isSuccess) throw ApiException(result.code, result.message)
        return result.data ?: throw ApiException(result.code, "响应缺少数据")
    }
}
