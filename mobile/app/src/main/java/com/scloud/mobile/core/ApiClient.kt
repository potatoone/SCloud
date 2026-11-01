package com.scloud.mobile.core

import com.scloud.mobile.data.api.AuthApi
import com.scloud.mobile.data.api.FileApi
import com.scloud.mobile.data.api.ShareApi
import com.scloud.mobile.data.api.UploadApi
import kotlinx.serialization.json.Json
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.Interceptor
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import retrofit2.Retrofit
import retrofit2.converter.kotlinx.serialization.asConverterFactory

/**
 * API 客户端 — OkHttp + Retrofit（kotlinx.serialization）。
 *
 * 三个关注点分离为独立组件：
 * 1. [DynamicHostInterceptor]：服务器地址可变（用户配置），据此重写请求主机；
 * 2. [AuthInterceptor]：注入 Bearer access token；
 * 3. [TokenAuthenticator]：401 时用 refresh token 续期（X-Refresh-Token 头），
 *    并发请求只触发一次刷新，其余请求等待并复用同一结果（见该类的并发语义说明）。
 */
class ApiClient(
    private val serverConfig: ServerConfig,
    private val tokenStore: TokenStore,
) {

    /** JSON 解析配置：忽略未知字段（后端演进向前兼容） */
    private val json = Json {
        ignoreUnknownKeys = true
        explicitNulls = false
        coerceInputValues = true
    }

    // ============================================================
    // 拦截器
    // ============================================================

    /** 动态主机重写：以 ServerConfig 当前地址替换 scheme/host/port */
    private inner class DynamicHostInterceptor : Interceptor {
        override fun intercept(chain: Interceptor.Chain): Response {
            val base = serverConfig.serverUrl.value
            if (base.isBlank()) return chain.proceed(chain.request())

            val baseUri = base.toHttpUrlOrNull()
                ?: return chain.proceed(chain.request())
            val req = chain.request()
            val url = req.url.newBuilder()
                .scheme(baseUri.scheme)
                .host(baseUri.host)
                .port(baseUri.port)
                .build()
            return chain.proceed(req.newBuilder().url(url).build())
        }
    }

    /** 注入 Authorization 头 */
    private inner class AuthInterceptor : Interceptor {
        override fun intercept(chain: Interceptor.Chain): Response {
            val token = tokenStore.accessToken
            val req = if (token != null) {
                chain.request().newBuilder()
                    .header("Authorization", "Bearer $token")
                    .build()
            } else {
                chain.request()
            }
            return chain.proceed(req)
        }
    }

    /**
     * 刷新专用 OkHttpClient。
     *
     * 不带 authenticator，避免刷新请求自身 401 时再次进入 TokenAuthenticator
     * （递归刷新/自锁）；同时整进程共用一个实例 —— 此前每次刷新都 `OkHttpClient()`，
     * 而每个实例都有自己的连接池（默认保留 5 分钟空闲连接）与线程池，
     * 并发 401 场景下会成倍放大连接与线程（R8 P3-6）。
     * URL 是绝对地址，无需 DynamicHostInterceptor。
     */
    private val refreshClient: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .connectTimeout(java.time.Duration.ofSeconds(15))
            .readTimeout(java.time.Duration.ofSeconds(30))
            .build()
    }

    /**
     * 401 自动刷新。
     *
     * 流程：携带 X-Refresh-Token 调 /auth/refresh → 成功则更新双 token 并重放原请求。
     * 刷新本身失败（过期/轮转失效）→ 返回 null，本次请求以 401 终结，由上层引导重新登录。
     *
     * 并发语义（R8 P3-6）：Authenticator 可能被多个线程同时回调（多个请求同时 401）。
     * 此前用 AtomicBoolean「抢占失败即放弃」——除第一个线程外，其余请求**立刻失败**，
     * 即使刷新马上就会成功；用户看到的是并发请求随机报"登录过期"。
     * 现在改为：第一个线程执行刷新，其余线程在同一把锁上等待其结果并复用同一 token
     * 重放。等待者若发现锁外读到的世代号已推进（说明等待期间已有别的线程刷新完成），
     * 就不再打第二次 /auth/refresh —— refreshToken 每次刷新都会轮转，
     * 重复提交同一个旧值会被服务端判为失效，把用户真的踢下线。
     *
     * 注意：Authenticator 由 OkHttp 在认证失败时同步回调，内部使用 runBlocking 等待。
     */
    private inner class TokenAuthenticator : okhttp3.Authenticator {
        /** 刷新互斥：并发 401 串行化，等待者复用同一次刷新的结果 */
        private val refreshLock = Any()

        /**
         * 刷新世代：每成功刷新一次 +1，用于让等待者识别"token 已被换新"。
         *
         * 必须 @Volatile：等待者在**锁外**读取它来判断"我排队期间是否已有刷新完成"，
         * 普通字段没有跨线程可见性保证 —— 两个线程可能都读到旧世代，
         * 于是各自打一次 /auth/refresh，第二个线程提交的是已被轮转失效的
         * refreshToken，会被服务端判为会话失效。
         */
        @Volatile
        private var refreshGeneration = 0

        /** 最近一次刷新得到的 access token（与 refreshGeneration 同步更新） */
        @Volatile
        private var refreshedAccessToken: String? = null

        override fun authenticate(route: okhttp3.Route?, response: Response): Request? {
            // 已重试过一次仍 401 → 放弃，避免循环
            if (response.request.header("X-Retried") != null) return null

            // 锁外先读世代号：进入锁后若世代推进，说明等待期间有别的线程完成了刷新
            val generationBeforeWait = refreshGeneration
            val newAccessToken = synchronized(refreshLock) {
                if (refreshGeneration != generationBeforeWait) {
                    // 同一次 401 风暴里已有人刷新成功：直接复用，不再消耗 refreshToken
                    refreshedAccessToken
                } else {
                    performRefresh()
                }
            } ?: return null

            // 关键：重放请求必须显式携带刷新后的新 token。
            // OkHttp 的 authenticator 重试走 RetryAndFollowUpInterceptor，
            // 不会重新执行 addInterceptor 注册的 AuthInterceptor，
            // 若不替换 Authorization，重放请求会带着过期旧 token 再次 401。
            return response.request.newBuilder()
                .header("X-Retried", "1")
                .header("Authorization", "Bearer $newAccessToken")
                .build()
        }

        /** 执行一次同步刷新（必须在 refreshLock 内调用）；失败返回 null 且不推进世代 */
        private fun performRefresh(): String? {
            val refreshToken = tokenStore.refreshAccessTokenBlocking() ?: return null
            // 同步刷新（不复用 Retrofit 接口，避免循环依赖）
            val body = okio.Buffer().writeUtf8("""{"refreshToken":"$refreshToken"}""")
            val req = Request.Builder()
                .url("${serverConfig.serverUrl.value}/api/v1/auth/refresh")
                .header("X-Refresh-Token", refreshToken)
                .post(okhttp3.RequestBody.create("application/json".toMediaType(), body.readByteArray()))
                .build()

            var newAccessToken: String? = null
            refreshClient.newCall(req).execute().use { resp ->
                if (!resp.isSuccessful) return null
                val parsed = json.decodeFromString(
                    RefreshResponse.serializer(),
                    resp.body?.string() ?: return null,
                )
                tokenStore.setAccessToken(parsed.data?.accessToken)
                newAccessToken = parsed.data?.accessToken
                // 响应体含轮转后的 refreshToken（后端已支持）时更新本地
                parsed.data?.refreshToken?.let { new -> tokenStore.storeRefreshTokenBlocking(new) }
            }

            val issued = newAccessToken
            if (issued != null) {
                refreshedAccessToken = issued
                refreshGeneration += 1
            }
            return issued
        }
    }

    // ============================================================
    // Retrofit
    // ============================================================

    /** Retrofit 实例（baseUrl 占位，实际主机由 DynamicHostInterceptor 重写） */
    private val retrofit: Retrofit = Retrofit.Builder()
        .baseUrl("http://localhost:8080/")
        .client(okHttpClient())
        .addConverterFactory(json.asConverterFactory("application/json".toMediaType()))
        .build()

    val authApi: AuthApi by lazy { retrofit.create(AuthApi::class.java) }
    val fileApi: FileApi by lazy { retrofit.create(FileApi::class.java) }
    val shareApi: ShareApi by lazy { retrofit.create(ShareApi::class.java) }
    val uploadApi: UploadApi by lazy { retrofit.create(UploadApi::class.java) }

    /** 构建 OkHttp（拦截器链 + 401 authenticator） */
    private fun okHttpClient(): OkHttpClient = OkHttpClient.Builder()
        .addInterceptor(DynamicHostInterceptor())
        .addInterceptor(AuthInterceptor())
        .authenticator(TokenAuthenticator())
        .connectTimeout(java.time.Duration.ofSeconds(15))
        .readTimeout(java.time.Duration.ofSeconds(60))
        .build()
}

/** /auth/refresh 响应体（Authenticator 内部解析用） */
@kotlinx.serialization.Serializable
internal data class RefreshResponse(
    val code: Int,
    val message: String,
    val `data`: RefreshData?,
) {
    @kotlinx.serialization.Serializable
    data class RefreshData(
        val accessToken: String? = null,
        val refreshToken: String? = null,
    )
}
