package com.scloud.mobile.ui.screens.login

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Cloud
import androidx.compose.material.icons.filled.Dns
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.SuggestionChip
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewmodel.compose.viewModel
import androidx.compose.material3.TextButton
import androidx.lifecycle.viewModelScope
import com.scloud.mobile.SCloudApp
import com.scloud.mobile.data.repo.SessionRepository
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch

/**
 * 登录页 — 服务器地址 + 账号密码。
 *
 * 自托管特性：首次使用必须配置服务器地址；已配置后折叠为地址条（点击可改）。
 */
@Composable
fun LoginScreen(
    onLoggedIn: () -> Unit,
    vm: LoginViewModel = viewModel(factory = LoginViewModel.Factory),
) {
    val state by vm.state.collectAsState()

    // 登录成功回调导航
    LaunchedEffect(state.loggedIn) {
        if (state.loggedIn) onLoggedIn()
    }

    // 错误提示（Snackbar）
    val context = androidx.compose.ui.platform.LocalContext.current
    LaunchedEffect(state.error) {
        state.error?.let {
            android.widget.Toast.makeText(context, it, android.widget.Toast.LENGTH_SHORT).show()
            vm.consumeError()
        }
    }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 24.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.Center,
    ) {
        // ---- 品牌区 ----
        Icon(
            Icons.Filled.Cloud,
            contentDescription = null,
            modifier = Modifier.size(64.dp),
            tint = MaterialTheme.colorScheme.primary,
        )
        Spacer(Modifier.height(8.dp))
        Text("SCloud", style = MaterialTheme.typography.headlineSmall)
        Text(
            "自托管文件共享与协作",
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        Spacer(Modifier.height(32.dp))

        // ---- 服务器地址 ----
        if (state.serverConfigured && state.editingServer.not()) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                modifier = Modifier.fillMaxWidth(),
            ) {
                SuggestionChip(
                    onClick = { vm.startEditServer() },
                    label = { Text(state.serverUrl) },
                    icon = { Icon(Icons.Filled.Dns, contentDescription = null) },
                )
            }
        } else {
            OutlinedTextField(
                value = state.serverInput,
                onValueChange = vm::onServerInputChange,
                label = { Text("服务器地址") },
                supportingText = { Text("如 http://192.168.1.10:8080") },
                singleLine = true,
                modifier = Modifier.fillMaxWidth(),
            )
        }
        Spacer(Modifier.height(12.dp))

        // ---- 账号密码 ----
        OutlinedTextField(
            value = state.username,
            onValueChange = vm::onUsernameChange,
            label = { Text("用户名") },
            singleLine = true,
            modifier = Modifier.fillMaxWidth(),
        )
        Spacer(Modifier.height(12.dp))
        OutlinedTextField(
            value = state.password,
            onValueChange = vm::onPasswordChange,
            label = { Text("密码") },
            singleLine = true,
            visualTransformation = PasswordVisualTransformation(),
            keyboardType = KeyboardType.Password,
            modifier = Modifier.fillMaxWidth(),
        )
        Spacer(Modifier.height(24.dp))

        // ---- 登录按钮 ----
        Button(
            onClick = vm::submit,
            enabled = state.loading.not(),
            modifier = Modifier
                .fillMaxWidth()
                .height(48.dp),
        ) {
            if (state.loading) {
                CircularProgressIndicator(
                    modifier = Modifier.size(20.dp),
                    strokeWidth = 2.dp,
                    color = MaterialTheme.colorScheme.onPrimary,
                )
            } else {
                Text("登 录")
            }
        }

        Spacer(Modifier.height(16.dp))
        Text(
            "登录即代表同意服务条款与隐私政策",
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.outline,
        )
    }
}

/** 登录页状态 */
data class LoginUiState(
    val serverUrl: String = "",
    val serverConfigured: Boolean = false,
    val editingServer: Boolean = false,
    val serverInput: String = "",
    val username: String = "",
    val password: String = "",
    val loading: Boolean = false,
    val loggedIn: Boolean = false,
    val error: String? = null,
)

/** 登录 ViewModel — 组合 ServerConfig 与 SessionRepository */
class LoginViewModel(
    private val sessionRepo: SessionRepository,
    private val serverConfig: com.scloud.mobile.core.ServerConfig,
) : ViewModel() {

    companion object {
        /** 手动 DI 工厂（框架阶段不引入 Hilt） */
        val Factory = androidx.lifecycle.viewmodel.viewModelFactory {
            initializer {
                val app = this[androidx.lifecycle.ViewModelProvider.AndroidViewModelFactory.APPLICATION_KEY]
                    as SCloudApp
                LoginViewModel(
                    sessionRepo = app.container.sessionRepository,
                    serverConfig = app.container.serverConfig,
                )
            }
        }
    }

    private val _state = MutableStateFlow(LoginUiState())
    val state: StateFlow<LoginUiState> = _state

    init {
        // 已保存的地址回显
        viewModelScope.launch {
            val url = serverConfig.serverUrl.value
            _state.value = _state.value.copy(
                serverUrl = url,
                serverConfigured = url.isNotBlank(),
            )
        }
    }

    fun onServerInputChange(v: String) {
        _state.value = _state.value.copy(serverInput = v)
    }

    fun onUsernameChange(v: String) {
        _state.value = _state.value.copy(username = v)
    }

    fun onPasswordChange(v: String) {
        _state.value = _state.value.copy(password = v)
    }

    /** 地址条点击 → 展开编辑 */
    fun startEditServer() {
        _state.value = _state.value.copy(
            editingServer = true,
            serverInput = _state.value.serverUrl,
        )
    }

    /** 提交登录：先保存服务器地址（网络层立即生效），再调登录接口 */
    fun submit() {
        val s = _state.value
        val rawServer = if (s.serverConfigured && s.editingServer.not()) s.serverUrl else s.serverInput
        viewModelScope.launch {
            _state.value = s.copy(loading = true, error = null)
            try {
                if (rawServer.isBlank()) throw IllegalArgumentException("请输入服务器地址")
                val normalized = serverConfig.normalize(rawServer)
                if (normalized.isBlank()) throw IllegalArgumentException("服务器地址格式不正确")
                serverConfig.save(normalized)
                if (s.username.isBlank() || s.password.isBlank()) {
                    throw IllegalArgumentException("请输入用户名和密码")
                }
                sessionRepo.login(s.username, s.password)
                _state.value = _state.value.copy(loading = false, loggedIn = true)
            } catch (e: SessionRepository.ApiException) {
                _state.value = _state.value.copy(loading = false, error = e.message)
            } catch (e: Exception) {
                _state.value = _state.value.copy(
                    loading = false,
                    error = e.message ?: "网络错误，请检查服务器地址",
                )
            }
        }
    }

    /** 消费已展示的错误 */
    fun consumeError() {
        _state.value = _state.value.copy(error = null)
    }
}
