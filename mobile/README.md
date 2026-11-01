# SCloud Mobile — Android 原生客户端

SCloud 的安卓客户端，采用 **Google 官方原生技术栈**：

| 类别 | 选型 |
|------|------|
| 语言 | Kotlin 2.0 |
| UI | Jetpack Compose + Material 3（与 Web 端同一套 M3 语义色） |
| 导航 | Navigation Compose（单 Activity，双层 NavHost） |
| 网络 | Retrofit 2 + OkHttp 4 + kotlinx.serialization |
| 持久化 | DataStore Preferences（token / 服务器地址） |
| 架构 | 手动 DI 容器（AppContainer），框架阶段不引入 Hilt |

## 目录结构

```
mobile/
├── build.gradle.kts            # 工程根：插件版本（AGP 8.7.3 / Kotlin 2.0.21）
├── settings.gradle.kts         # 模块注册（单模块 :app）
├── gradle/wrapper/             # Gradle 8.9 wrapper
└── app/
    ├── build.gradle.kts        # Compose BOM / Retrofit / DataStore / Coil 依赖
    └── src/main/
        ├── AndroidManifest.xml # 单 Activity + 网络权限 + 明文流量配置
        ├── res/                # 主题/图标/网络安全配置
        └── java/com/scloud/mobile/
            ├── SCloudApp.kt        # Application + 手动 DI 容器
            ├── MainActivity.kt     # Compose 入口 + 启动会话恢复
            ├── core/               # ServerConfig（服务器地址）/ TokenStore / ApiClient
            ├── data/
            │   ├── model/          # DTO（与后端契约及前端冻结类型一致）
            │   ├── api/            # Retrofit 接口（Auth/File/Share/Upload）
            │   ├── upload/         # 分片上传引擎（UploadEngine / FileHasher / UploadNotifier）
            │   └── repo/           # SessionRepository / FileRepository
            └── ui/
                ├── theme/          # M3 主题（Color/Theme/Type）
                ├── navigation/     # 双层 NavHost（认证流 + 底部导航）
                └── screens/        # login / lock / files / recent / shares / mine
```

## 页面与导航

| 路由 | 页面 | 状态 |
|------|------|------|
| `login` | 登录（服务器地址 + 账号密码） | ✅ 可用 |
| `lock` | PIN 解锁（`POST /auth/unlock`） | ✅ 可用 |
| `home` | 主壳：底部 4 页签 | ✅ 可用 |
| ├ `tab/files` | 文件浏览（`?path=` 每层目录一个返回栈） | ✅ 列表/多选/新建/删除可用 |
| ├ `tab/recent` | 最近访问 | 已实现（待完善） |
| ├ `tab/shares` | 我的分享 | 已实现（待完善） |
| └ `tab/mine` | 我的（信息/配额/退出） | ✅ 部分 |

另有全屏页：`tab/trash`（回收站）、`tab/search`（搜索）、`preview`（预览）——基础实现已存在，完成度以走查为准。

- 文件浏览：单击目录进入（返回键逐级回退），长按进入多选（删除），FAB 新建文件夹
- 服务器地址首次必填：`ServerConfig.normalize` 自动补协议（内网 http / 公网 https）

## 会话设计（与后端的配合项）

后端 refresh token 经 **httpOnly cookie** 下发，原生 App 不持 cookie，
因此客户端按以下方式对接（`core/ApiClient.kt` 已实现）：

1. **`X-Refresh-Token` 请求头**：refresh token 存 DataStore，刷新时随头携带
2. **轮转更新**：`/auth/refresh` 响应体含 `refreshToken`（后端已落地），据此更新本地
3. **401 自动续期**：OkHttp Authenticator；并发 401 时**只刷新一次**，其余请求等待并复用同一次刷新的结果（复用共享的刷新专用 client，且不重复消耗会轮转的 refreshToken）

后端配合项（已落地，契约见 `docs/features/auth.md` 与 `backend/api/openapi.yaml`）：

- [x] `POST /auth/refresh` 支持从 `X-Refresh-Token` 头读取（请求体 `refreshToken` 为兜底通道）
- [x] `POST /auth/login` / `auth/register` / `auth/refresh` 响应体对原生客户端返回 `refreshToken`
- [x] `POST /auth/logout` 支持 `X-Refresh-Token` 头吊销服务端 session（登出时客户端已携带）
- CORS 白名单无需为 App 添加条目（原生请求无 Origin 头；浏览器请求必带 Origin，不会拿到响应体 refreshToken）

## 构建运行

本机需 **Android Studio（Ladybug+，自带 JDK 17 与 SDK）**：

1. Android Studio → `Open` → 选择 `mobile/` 目录（识别 Gradle 工程）
2. 首次打开自动下载 Gradle 8.9 与依赖
3. 连接设备/模拟器 → `Run` 直接安装调试
4. 命令行打包 APK：`Build > Build App Bundle(s) / APK(s) > Build APK(s)`

服务器地址填内网后端（如 `http://192.168.x.x:8080`）；
`network_security_config.xml` 已放行明文 HTTP，生产启用 HTTPS 后建议收紧。

### 发布签名（release 包）

release 变体在**提供凭据时**才签名（未提供则维持"未签名 release"，不影响开发与 CI）：

1. 生成密钥（一次性，务必另行备份）：
   `keytool -genkeypair -v -keystore release.keystore -alias scloud -keyalg RSA -keysize 2048 -validity 10000`
2. 在 `mobile/keystore.properties` 填入（该文件已在 `.gitignore` 中，**不得入库**）：
   ```properties
   RELEASE_STORE_FILE=release.keystore
   RELEASE_STORE_PASSWORD=…
   RELEASE_KEY_ALIAS=scloud
   RELEASE_KEY_PASSWORD=…
   ```
   （也可用 Gradle 属性传入：`-PRELEASE_STORE_FILE=…` 等）
3. `Build > Generate Signed App Bundle / APK`，或命令行 `./gradlew :app:assembleRelease`。

⚠️ 密钥丢失即无法覆盖安装升级（Android 以签名判定同一应用），请与部署方共同保管。

### 证书固定（可选，部署方按需启用）

release 的 `app/src/release/res/xml/network_security_config.xml` 只信任系统 CA：
设备装入用户级 CA（抓包代理）后即可解密 Bearer token 流量。若你的服务端证书
固定不变，可在该文件内按注释中的模板追加 `<domain-config><pin-set>`，
把信任收窄到自己的证书链（**必须同时固定备用 pin**，否则证书轮换会锁死客户端）。

## Roadmap

- [x] 旧技术栈残留目录清理（`src/`、`android/`、`_legacy_ts/` 已删除）
- [x] 后端 `X-Refresh-Token` 支持落地（原生会话续期强依赖）
- [x] 登出请求携带 `X-Refresh-Token` 头（后端已支持，用于吊销服务端 session）
- [x] 分片上传引擎（`data/upload/`：`/upload/*` + SHA-256 秒传/断点续传）
- [ ] 相册选图（Photo Picker）接入
- [ ] 文件在线预览完善（Coil 图片 / Media3 视频音频 / 文本编辑）
- [ ] 最近/分享/回收站/搜索页打磨（基础实现已存在）
- [ ] 锁屏 PIN 自动触发（`POST /auth/lock-pin` + 生命周期监听）
- [ ] ViewBinding 免除（已全 Compose）；考虑引入 Hilt 与 KSP
