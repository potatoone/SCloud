/*
 * SCloud Android — app 模块。
 *
 * 技术栈（Google 官方推荐组合）：
 * - Kotlin 2.0 + Jetpack Compose (BOM) + Material 3
 * - Navigation Compose（单 Activity 导航）
 * - Retrofit 2 + OkHttp 4 + kotlinx.serialization（REST）
 * - DataStore Preferences（token / 服务器地址持久化）
 * - Coil（缩略图加载）
 */
plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.plugin.compose")
    id("org.jetbrains.kotlin.plugin.serialization")
}

/**
 * release 签名凭据（R8 P3-6）。
 *
 * 此前完全没有 signingConfigs：release 产物既无法安装也无法分发给用户，
 * 只能靠 debug 包，而 debug 包用的是公共测试密钥（任何人可伪造更新）。
 *
 * 凭据来源（优先级从高到低）：
 *   1. mobile/keystore.properties（**不入库**，随部署环境各自保管）；
 *   2. Gradle 属性（-PRELEASE_STORE_FILE=... 或 ~/.gradle/gradle.properties）。
 *
 * 缺省行为：没有 RELEASE_STORE_FILE 时保持"不签名"而不是让构建失败 ——
 * 这样 develop/CI 上普通 `assembleRelease` 仍可跑通，发布方只需补上凭据文件。
 * 生成密钥：keytool -genkeypair -v -keystore release.keystore -alias scloud \
 *   -keyalg RSA -keysize 2048 -validity 10000
 */
val keystoreProps = java.util.Properties().apply {
    val file = rootProject.file("keystore.properties")
    if (file.exists()) file.inputStream().use { load(it) }
}

fun signingProp(key: String): String? =
    keystoreProps.getProperty(key) ?: (project.findProperty(key) as String?)

android {
    namespace = "com.scloud.mobile"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.scloud.mobile"
        minSdk = 26
        targetSdk = 35
        versionCode = 1
        versionName = "1.0.0"
    }

    signingConfigs {
        create("release") {
            // 只有提供了 keystore 路径才填充，避免 missing keystore 让整个配置阶段失败
            signingProp("RELEASE_STORE_FILE")?.let { storePath ->
                storeFile = rootProject.file(storePath)
                storePassword = signingProp("RELEASE_STORE_PASSWORD")
                keyAlias = signingProp("RELEASE_KEY_ALIAS")
                keyPassword = signingProp("RELEASE_KEY_PASSWORD")
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro",
            )
            // 有凭据才绑定签名；没有则维持"未签名 release"（见文件头说明）
            if (signingProp("RELEASE_STORE_FILE") != null) {
                signingConfig = signingConfigs.getByName("release")
            }
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions {
        jvmTarget = "17"
    }
    buildFeatures {
        compose = true
    }
}

dependencies {
    // ---- Compose BOM（统一 Compose 系列版本） ----
    val composeBom = platform("androidx.compose:compose-bom:2024.10.01")
    implementation(composeBom)
    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.ui:ui-tooling-preview")
    implementation("androidx.compose.material3:material3")
    implementation("androidx.compose.material:material-icons-extensions")
    debugImplementation("androidx.compose.ui:ui-tooling")

    // ---- 基础 / 生命周期 ----
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.activity:activity-compose:1.9.3")
    implementation("androidx.lifecycle:lifecycle-runtime-compose:2.8.6")
    implementation("androidx.lifecycle:lifecycle-viewmodel-compose:2.8.6")

    // ---- 导航 ----
    implementation("androidx.navigation:navigation-compose:2.8.3")

    // ---- 网络层 ----
    implementation("com.squareup.retrofit2:retrofit:2.11.0")
    implementation("com.squareup.retrofit2:converter-kotlinx-serialization:2.11.0")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    implementation("com.squareup.okhttp3:logging-interceptor:4.12.0")
    implementation("org.jetbrains.kotlinx:kotlinx-serialization-json:1.7.3")

    // ---- 持久化 ----
    implementation("androidx.datastore:datastore-preferences:1.1.1")

    // ---- 图片 ----
    implementation("io.coil-kt:coil-compose:2.7.0")

    // ---- 媒体播放（ExoPlayer / Media3，视频与音频预览） ----
    implementation("androidx.media3:media3-exoplayer:1.4.1")
    implementation("androidx.media3:media3-ui:1.4.1")
}
