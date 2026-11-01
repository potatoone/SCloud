package com.scloud.mobile.core

import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.stringPreferencesKey
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.first

/**
 * 服务器配置 — 自托管核心需求：后端地址由用户在 App 内填写。
 *
 * - 持久化到 DataStore（非敏感数据）；
 * - StateFlow 暴露当前地址，[ApiClient] 的拦截器据此动态重写请求主机；
 * - 无协议输入时自动补全：本地/内网 → http，公网域名 → https。
 */
class ServerConfig(private val dataStore: DataStore<Preferences>) {

    companion object {
        private val KEY_SERVER_URL = stringPreferencesKey("server_url")
        private val LOCAL_HOST_REGEX =
            Regex("^(localhost|127\\.|10\\.|192\\.168\\.|172\\.(1[6-9]|2\\d|3[01])\\.)", RegexOption.IGNORE_CASE)
    }

    private val _serverUrl = MutableStateFlow("")
    /** 当前服务器地址（含协议，无尾斜杠）；空串表示未配置 */
    val serverUrl: StateFlow<String> = _serverUrl

    /** 启动时调用：从 DataStore 恢复地址 */
    suspend fun restore() {
        _serverUrl.value = dataStore.data.first()[KEY_SERVER_URL] ?: ""
    }

    /** 保存服务器地址（规范化后） */
    suspend fun save(input: String) {
        val normalized = normalize(input)
        dataStore.edit { it[KEY_SERVER_URL] = normalized }
        _serverUrl.value = normalized
    }

    /** 是否已配置 */
    fun isConfigured(): Boolean = _serverUrl.value.isNotBlank()

    /**
     * 规范化地址：去尾斜杠；无协议时按主机类型补协议
     * （本地/内网默认 http，公网默认 https）。
     */
    fun normalize(input: String): String {
        val trimmed = input.trim().trimEnd('/')
        if (trimmed.isEmpty()) return ""
        if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) return trimmed
        val host = trimmed.split('/').first()
        val scheme = if (LOCAL_HOST_REGEX.containsMatchIn(host)) "http" else "https"
        return "$scheme://$trimmed"
    }
}
