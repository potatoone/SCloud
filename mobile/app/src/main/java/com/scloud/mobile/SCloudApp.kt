package com.scloud.mobile

import android.app.Application
import android.content.Context
import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.preferencesDataStore
import com.scloud.mobile.core.ApiClient
import com.scloud.mobile.core.DownloadManager
import com.scloud.mobile.core.NotificationHelper
import com.scloud.mobile.core.ServerConfig
import com.scloud.mobile.core.TokenStore
import com.scloud.mobile.data.api.AuthApi
import com.scloud.mobile.data.api.FileApi
import com.scloud.mobile.data.api.ShareApi
import com.scloud.mobile.data.api.UploadApi
import com.scloud.mobile.data.repo.FileRepository
import com.scloud.mobile.data.repo.SessionRepository
import com.scloud.mobile.data.upload.UploadEngine
import com.scloud.mobile.data.upload.UploadNotifier
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob

/** 应用级 DataStore（单例） */
private val Context.dataStore: DataStore<Preferences> by preferencesDataStore(name = "scloud_settings")

/**
 * Application — 手动依赖注入容器（框架阶段不引入 Hilt，
 * 依赖图简单清晰：DataStore → core → api → repo）。
 */
class SCloudApp : Application() {

    /** 全局容器（各处通过 (application as SCloudApp).container 获取） */
    lateinit var container: AppContainer
        private set

    override fun onCreate() {
        super.onCreate()
        container = AppContainer(this)
    }
}

/** 依赖容器：组装持久化 → 网络 → 仓库 三层 */
class AppContainer(app: android.content.Context) {

    // ---- 持久化 ----
    private val dataStore = app.dataStore
    val serverConfig = ServerConfig(dataStore)
    val tokenStore = TokenStore(dataStore)

    // ---- 网络 ----
    val apiClient = ApiClient(serverConfig, tokenStore)
    val authApi: AuthApi = apiClient.authApi
    val fileApi: FileApi = apiClient.fileApi
    val shareApi: ShareApi = apiClient.shareApi
    val uploadApi: UploadApi = apiClient.uploadApi

    // ---- 仓库 ----
    val sessionRepository = SessionRepository(authApi, tokenStore)
    val fileRepository = FileRepository(fileApi, sessionRepository)

    /** 下载管理器（MediaStore 保存 + 进度通知） */
    val downloadManager = DownloadManager(app, fileApi)

    /** 应用级协程作用域（上传通知观察等长生命周期任务） */
    private val appScope = CoroutineScope(SupervisorJob() + Dispatchers.Default)

    /** 上传引擎（进程内单例：内部 SupervisorJob + Dispatchers.IO，多任务并发/分片串行） */
    val uploadEngine = UploadEngine(uploadApi)

    init {
        // 通知通道创建（幂等，可重复调用）：下载/上传进度 + 完成与失败
        NotificationHelper.createChannels(app)
        // 订阅上传任务流 → 进度/完成/失败通知（观察者式，不改引擎）
        UploadNotifier.observe(scope = appScope, engine = uploadEngine, context = app)
    }
}
