# 移动端（安卓）

源码根：`mobile/`。原生 Kotlin + Jetpack Compose（**非 WebView/Capacitor**；旧 TS 栈残留目录已清理）。

## 技术栈

| 类别 | 选型 |
|---|---|
| 语言/UI | Kotlin 2.0.21 + Jetpack Compose（BOM 2024.10）+ Material 3 |
| 导航 | Navigation Compose（单 Activity，双层 NavHost） |
| 网络 | Retrofit 2.11 + OkHttp 4.12 + kotlinx.serialization |
| 持久化 | DataStore Preferences（token 加密落盘 + 服务器地址） |
| 其他 | Coil 2.7（图片）、Media3 1.4（音视频）、`compileSdk/targetSdk 35`、`minSdk 26` |
| 构建 | Gradle 8.9 / AGP 8.7.3；单模块 `:app` |

## 目录结构

```
mobile/app/src/main/java/com/scloud/mobile/
├── SCloudApp.kt          # Application + 手动 DI 容器（AppContainer）
├── MainActivity.kt       # 单 Activity + 启动会话恢复
├── core/                 # ApiClient / TokenStore / ServerConfig / DownloadManager
│                         # CredentialCipher(Keystore) / NotificationHelper
├── data/
│   ├── api/              # Retrofit 接口（Auth/File/Share/Upload）
│   ├── model/            # DTO（与后端契约及前端冻结类型一致）
│   ├── repo/             # SessionRepository / FileRepository
│   └── upload/           # 分片上传引擎（UploadEngine / FileHasher / UploadNotifier）
└── ui/
    ├── theme/            # M3 主题
    ├── navigation/       # 双层 NavHost（认证流 + 底部导航）
    ├── components/       # 复用组件：ConfirmDialog / FileActionSheet / InputDialog / UploadProgressCard
    └── screens/          # login / lock / files / recent / shares / mine / trash / search / preview
```

## 页面与导航

- 外层：`login`（服务器地址 + 账号密码）→ `lock`（PIN 解锁，仅在服务端 `GET /auth/lock-pin/status` 返回 `hasPin=true` 时作为冷启动/登录后入口）→ `home`；退出登录会清会话并返回 `login`
- 内层（底部 4 页签）：`files`（`?path=` 每层目录一个返回栈）、`recent`、`shares`、`mine`；另有全屏 `trash`、`search`、`preview`
- 预览页经 `savedStateHandle` 传递节点；进程重建导致节点丢失时回退列表
- 已实现预览：图片（Coil）、视频/音频（Media3）、只读文本；PDF 与 Office 预览不支持
- 当前占位（`MineScreen`）：锁屏 PIN 设置、WebDAV 应用密码显示"开发中"，移动端无 WebDAV 客户端

> 完成度以代码为准：`data/upload/` 上传引擎与 recent/shares 页面均已存在实现，README 旧文案可能滞后；产品完成度需自行走查确认。

## 会话设计（与后端契约）

| 环节 | 实现 |
|---|---|
| refresh token 存储 | DataStore + AndroidKeyStore AES-GCM 加密（`enc:v1:` 前缀）；加密不可用则不落盘，access token 仅内存 |
| 续期 | OkHttp `Authenticator`：401 时带 `X-Refresh-Token` 调 `POST /auth/refresh`，互斥锁 + 世代号复用同一次刷新结果（并发 401 只刷一次），`X-Retried` 防循环，重放请求显式换新 Bearer |
| 登录/刷新响应 | 原生客户端（请求无 `Origin`）会在响应体获得 `refreshToken`，用于本地轮转更新（后端契约见 [features/auth.md](../features/auth.md)） |
| 登出 | 携带 `X-Refresh-Token` 调 `/auth/logout` 让服务端吊销会话，再清本地凭证 |
| PIN 解锁 | `POST /auth/unlock`；PIN 为系统级（见 [features/auth.md](../features/auth.md#锁屏-pin)） |

## 上传与下载

- **上传**：分片引擎位于 `data/upload/`（分片大小、SHA-256、断点续传依赖后端 `/upload/*`）；通知进度经 `NotificationHelper`。
- **下载**：`core/DownloadManager.kt` 流式写入——
  - API 29+：MediaStore.Downloads + `IS_PENDING`，免存储权限；
  - API 26–28：Manifest 已声明 `WRITE_EXTERNAL_STORAGE`（`maxSdkVersion=28`），下载前在 `FileActionSheet` 运行时申请；授予则写公共下载目录并登记 MediaStore/FileProvider，拒绝则回退应用私有下载目录；
  - 进度同步到通知与 StateFlow。

## 网络安全配置

- `res/xml/network_security_config.xml`（main 变体）：`base-config cleartextTrafficPermitted="true"`（允许内网明文 HTTP，开发/自建机后端常为 `http://192.168.x.x:8080`），信任系统证书。
- **release 变体已收紧**：`app/src/release/res/xml/network_security_config.xml` 覆写为 `cleartextTrafficPermitted="false"`——对外分发的包不会以明文传输 Bearer access token / refresh token 与分享密码（AGP 资源变体覆盖机制，无需手工改文件）。debug/开发包仍允许明文，仅限可信内网调试使用。

## 构建

1. Android Studio 打开 `mobile/`（自动下载 Gradle 8.9 与依赖）
2. 连接设备/模拟器 → `Run`
3. 登录页填写服务器地址（自动补协议：内网 `http://` / 公网 `https://`）
4. 打包：`Build > Build APK(s)`；命令行 `./gradlew :app:assembleDebug`

## Roadmap（以代码现状为准）

- [x] 会话链路：X-Refresh-Token 续期 + 登出吊销 + token 加密落盘
- [x] 文件浏览（列表/多选/新建/删除）、回收站、搜索、预览基础能力
- [x] 分片上传引擎与通知（`data/upload/`）
- [x] 相册选图（Photo Picker）与任意文件选择器接入
- [x] 图片/音视频/只读文本预览（PDF 与 Office 预览不支持；文本编辑未实现）
- [ ] 最近/分享页完整交互与空态打磨
- [x] 已设置锁屏 PIN 时冷启动进入 `lock` 页（App 内设置/修改 PIN 仍为占位）
- [ ] WebDAV 客户端（仅占位；后端 `/webdav/info` 已存在）
- [ ] 依赖注入评估（Hilt/KSP）
