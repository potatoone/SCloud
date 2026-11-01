package com.scloud.mobile.core

import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.stringPreferencesKey
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking

/**
 * 凭证存储 — access / refresh token 持久化（DataStore）。
 *
 * 策略与 Web 端差异（跨站 WebView 问题在原生端不存在，但后端 refresh
 * 依赖 httpOnly cookie 的设计对原生 App 不友好），因此：
 * - refresh token 持久化，刷新/登出请求经 `X-Refresh-Token` 头携带（后端已支持）；
 * - access token 仅驻内存，冷启动经 refresh 恢复；
 * - refresh token 落盘前经 AndroidKeyStore 的 AES-GCM 加密（见 [CredentialCipher]），
 *   不再以明文写入 DataStore（root/取证/调试设备可直接读取明文文件）。
 */
class TokenStore(private val dataStore: DataStore<Preferences>) {

    companion object {
        private val KEY_REFRESH_TOKEN = stringPreferencesKey("refresh_token")

        /** 加密值版本前缀：用于识别密文并兼容历史明文数据。 */
        private const val CIPHER_PREFIX = "enc:v1:"
    }

    /** 内存中的 access token（volatile 保证多线程可见性） */
    @Volatile
    var accessToken: String? = null
        private set

    /** 登录/刷新后更新 access token */
    fun setAccessToken(token: String?) {
        accessToken = token
    }

    /** 读取持久化的 refresh token（自动解密；历史明文值读取时立即迁移为密文） */
    suspend fun refreshAccessToken(): String? {
        val stored = dataStore.data.first()[KEY_REFRESH_TOKEN] ?: return null
        if (!stored.startsWith(CIPHER_PREFIX)) {
            // 旧版本遗留的明文值：首次读取即原地加密迁移，避免明文在
            // DataStore 中长期驻留（root/取证设备可直接读取文件）。
            // 加密失败时保留原值（不删除），仅在下次写入时再尝试 ——
            // 迁移失败不能导致用户被登出。
            val encoded = CredentialCipher.encrypt(stored)
            if (encoded != null) {
                dataStore.edit { prefs -> prefs[KEY_REFRESH_TOKEN] = CIPHER_PREFIX + encoded }
            }
            return stored
        }
        return decodeStored(stored)
    }

    /**
     * 持久化 refresh token（传 null 清除）。
     *
     * 值经 AndroidKeyStore 的 AES-GCM 加密后写入并带版本前缀；
     * 加密不可用（Keystore 异常）时不落盘，退化为"仅本次会话有效"——
     * 宁可不记住登录，也不把长期凭证以明文写进 DataStore。
     */
    suspend fun storeRefreshToken(token: String?) {
        dataStore.edit { prefs ->
            if (token == null) {
                prefs.remove(KEY_REFRESH_TOKEN)
                return@edit
            }
            val encoded = CredentialCipher.encrypt(token)
            if (encoded == null) prefs.remove(KEY_REFRESH_TOKEN)
            else prefs[KEY_REFRESH_TOKEN] = CIPHER_PREFIX + encoded
        }
    }

    /** 解密存储值；无版本前缀的历史数据按明文返回（下次写入时自动加密）。 */
    private fun decodeStored(stored: String): String? {
        if (!stored.startsWith(CIPHER_PREFIX)) return stored
        return CredentialCipher.decrypt(stored.removePrefix(CIPHER_PREFIX))
    }

    /**
     * 同步读取 refresh token（仅供 OkHttp Authenticator 使用，
     * Authenticator 回调发生在 OkHttp 线程，无法挂起）。
     */
    fun refreshAccessTokenBlocking(): String? = runBlocking {
        runCatching { refreshAccessToken() }.getOrNull()
    }

    /**
     * 同步写入轮转后的 refresh token（Authenticator 内使用）。
     */
    fun storeRefreshTokenBlocking(token: String) {
        runBlocking {
            runCatching { storeRefreshToken(token) }
        }
    }

    /** 登出：清空全部凭证 */
    suspend fun clear() {
        accessToken = null
        storeRefreshToken(null)
    }
}
