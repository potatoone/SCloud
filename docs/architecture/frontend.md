# 前端结构

源码根：`frontend/`。Vite 6 + 原生 TypeScript（strict）+ Lit + `@material/web`（Material 3 Web Components）；**无 React/Vue**，路由/状态/i18n 均为自研小库。

## 技术选型

| 类别 | 选型 | 说明 |
|---|---|---|
| 构建 | Vite 6 | `root:'.'`，`/api` 代理到 `:8080`，按函数分包（`md-web` / `vendor`） |
| 语言 | TypeScript 5（strict） | `noUnusedLocals/Parameters` 开启 |
| UI | `@material/web` 2.5 + Lit 3.3 | Material 3 语义色；图标用 remixicon；字体走本地 `@fontsource/roboto` |
| 路由 | 自研 `core/router.ts` | History API，支持 `/files/*path`、`:param` 转正则、页面清理栈 |
| 状态 | 自研 `core/store.ts` | `createStore`/`createPersistedStore`；浅比较去重 + 1s 节流落盘 |
| 上传 | 自研 `lib/upload/*` | 分片 5MB（`lib/upload/constants.ts` 固定，不读取后端 `upload.chunk_size`）、SHA-256 哈希、并发 3、重试 3 次；下载分片为 2MB（OPFS/内存合并属于下载），勿混淆 |
| i18n | 自研 `i18n/` | zh-CN / en-US 两套 locale JSON |
| 安全 | CSP（`index.html` 用 `{{CSP}}` 占位，`vite.config.ts` 构建期注入） | `default-src 'self'`；`object-src 'none'`；`connect-src` 按部署动态拼装（含公开 URL 与 office 的 ws/http 源）；另有 `style-src 'unsafe-inline'`、`img-src data: blob: https:`、`frame-src 'self' https:` |

## 目录结构

| 路径 | 职责 |
|---|---|
| `src/main.ts` | 入口：初始化 i18n/主题 → 安装 mock（如启用）→ 注册路由 → 路由守卫 → 启动锁屏/会话恢复 |
| `src/core/` | `router`、`store`、`lifecycle`、`auto-lock`、`api`/`auth-api`/`files-api`（领域 API 组装） |
| `src/lib/` | `api/*`（HTTP client 与各资源 API）、`upload/*`、`office/*`（自研 office 模型/容器/导入导出/公式）、`codemirror.ts`、`panel-layer.ts`、`pixel-snap.ts`、`css-safe.ts`、`utils`、`env`、`mock-mode` |
| `src/stores/` | 11 个全局 store：auth/app/file/tree/ui/upload/music/i18n/system-settings/widget/clipboard |
| `src/pages/` | 页面工厂（返回 `HTMLElement`）：`lockscreen`、`desktop`（+widgets）、`files`、`admin/`（**18** 个 `.ts`：16 个已渲染子页含 `admin-files` + `admin-common` + 未被引用的 `admin-widgets`）、`share-view`、`editor` 等 |
| `src/components/` | 可复用组件：`md.ts`/`ui.ts`（组件封装）、`app-shell`、`window-manager`、`theme-panel`、`file/`、`topbar/`、`widgets/`、`office/`（三编辑器与协作）、`upload/`、`share/`、`music/`、`download/` |
| `src/types/` | **冻结契约**：`permission.ts`（权限位）、`api.ts`（ApiResult/ApiError）、`share.ts`、`oauth.ts` |
| `src/styles/` | `app.css` 汇总 `modules/*.css`；字体目录 |
| `tests/`（`frontend/tests/`） | vitest 单测（`tests/unit/*.test.ts`，27 个）、协作回归（`tests/collab/`，10 个）+ Playwright E2E（`tests/e2e/`，3 个 spec：smoke / seed-multitab / ui-data-closure）与 `tests/e2e/api/`（2 个 Node API spec） |

## 路由与页面

| 路由 | 页面 | 说明 |
|---|---|---|
| `/login` `/register` `/setup` `/lockscreen` | 统一渲染锁屏页（按 mode 区分） | 公开页；未登录访问受保护路由会跳 `/login?redirect=`；当前无 OAuth 登录按钮与"忘记密码"入口（`pages/login.ts` 未被路由引用） |
| `/`、`/desktop`、`/files`、`/files/*path` | 桌面 / 文件浏览器 | 路由守卫在已登录但 Shell 未挂载时先 `ensureShell()` |
| `/favorites` `/recent` `/trash` `/shared` `/shared-by-me` `/search` | 收藏/最近/回收站/共享/搜索 | |
| `/granted` | 共享给我（被授予 ACL 的目录汇总） | |
| `/my-team-spaces` | 我的团队空间 | |
| `/profile` | 个人资料（用户信息、改密、锁屏 PIN、应用密码、自动锁屏、语言；**尚未提供 OAuth 绑定 UI**） |
| `/admin`、`/admin/*path` | 管理后台（**16** 个子页，含团队空间） | 见 [features/admin.md](../features/admin.md) |
| `/editor/*path` | 文本/代码编辑器（**CodeMirror 6**）；自研 office 格式由 `components/office/{doc,sheet,slide}` 编辑器按扩展名分发 | |
| `/share/:token` | 分享浏览页（免登录） | |
| `/oauth/success` `/oauth/error` | OAuth 回调结果页 | |

所有页面**懒加载**（`main.ts` 注释明示），路由切换带 `navSeq` 序号丢弃过期渲染，并有页面清理栈（离开时释放定时器/监听）。

## 状态与数据层

- `createStore(initial)`：极简发布订阅 + 浅比较去重；`createPersistedStore(key)` 增加 1s 节流落盘与 `beforeunload/visibilitychange` flush。
- 领域 API（`lib/api/*.ts`）统一走 `lib/api/client.ts`：

| 行为 | 实现 |
|---|---|
| access token | **仅内存**（不落 localStorage），401 时自动刷新 |
| 刷新去重 | 模块级 `refreshPromise` + 失败退避 400ms 重试一次；失败跳登录（公开页不跳） |
| 超时 | 默认 30s，`AbortSignal.any` 合并业务 signal |
| 响应解包 | `{code,message,data}`；`code!==0` 抛 `ApiError`；204→undefined；非 JSON 抛带 httpStatus 的错误 |
| 直连回退 | 仅 DEV 且同源代理模式下，网络级失败（非 AbortError）直连 `:8080` 重试一次 |
| 分片下载 | 单请求 2MB、重试 2 次；优先 OPFS 边下边写，回退内存合并（上传为固定 5MB 分片、重试 3 次，无 OPFS） |

## 主题、壁纸与 i18n

- 主题：Material 3 语义色，支持深浅色与自定义主色；设置持久化在 `ui-store`/`system-settings-store`。
- 壁纸：内置为**纯色壁纸**（`SOLID_WALLPAPERS`，`lib/wallpaper.ts`；原 `public/img/1.png`、`2.png` 图片已移除）；Bing 每日壁纸经**后端代理** `/bing/wallpapers`（服务端缓存 6h，返回近 7 天）。
  - 已知注意点：Bing 壁纸在后端不可用时**不直连第三方图源**，回退纯色壁纸（避免内网部署向外部站点泄露请求）。
- i18n：`t(key, params)`；locale JSON 约 **82KB**/语言（`src/i18n/locales/{zh-CN,en-US}.json`）；切换即时生效。

## 构建与开发

| 命令 | 行为 |
|---|---|

| `pnpm dev` | Vite dev server `:3000`（`host:true` 允许内网访问） |
| `pnpm build` | `pnpm run check && vite build` → `dist/`（sourcemap 关闭）。`check` = `type-check` + `type-check:node` + `lint` + `check:i18n` + `check:arch` + `test`，即构建前跑完整门禁 |
| `pnpm preview` / `pnpm start` | 本地预览 `dist/` |
| `pnpm test` / `pnpm test:coverage` | vitest（jsdom） |
| `pnpm lint` | eslint（`eslint --max-warnings 0 src tests vite.config.ts vitest.config.ts vitest.collab.config.ts`，flat config `eslint.config.js`）。当前 **0 error / 0 warning**；`--max-warnings 0` 意味着**任何 warning 都会让命令失败**（CI 门禁） |

## CSS 架构

源码根：`frontend/src/styles/`。采用纯 CSS + CSS 自定义属性（无 Sass/Less），分模块组织。

### 设计令牌体系

| 层级 | 文件 | 职责 |
|---|---|---|
| M3 色板 | `_theme.css` | `--md-sys-color-*` Material 3 语义色（light/dark 双版本） |
| SCloud 刻度 | `_theme.css` | `--scloud-space-*` / `--scloud-radius-*` / `--scloud-text-*` / `--scloud-icon-*` / `--scloud-shadow-*` |

所有组件样式只引用 token，不直接写颜色/尺寸值。明暗模式由 `:root.dark` 切换，零额外成本。

### 文件组织

```
styles/
├── app.css                ← 入口，汇总以下所有模块（四层顺序）
├── remixicon.css          ← 图标字体
└── modules/
    ├── _theme.css         ← L1: 设计令牌（M3 色板 + SCloud 刻度）
    ├── _base.css          ← L2: 全局重置、滚动条、文字选中
    ├── _utility.css       ← L3: 工具类（.flex, .gap-4）、empty-state
    ├── _layout.css        ← L3: 文件管理器主区域布局
    ├── _form.css          ← L3: 表单基元
    ├── _misc.css          ← L3: 选中态徽章、响应式、explorer-root
    ├── _admin.css         ← L4: 管理后台（自绘控件替代 Material Web）
    ├── _components.css    ← L4: 面包屑、顶部栏、面板动画
    ├── _window-manager.css ← L4: 窗口管理器
    ├── _music-player.css  ← L4: 音乐播放器
    ├── ...                ← L4: 其他组件（按字母序）
    ├── _print.css         ← L5: 全局打印适配
    └── _motion.css        ← L5: prefers-reduced-motion 降级（必须末尾）
```

### CSS 约束摘要

> 完整规范见 [开发约定](../development/conventions.md#前端样式规范)。

- **禁止裸值**：颜色/圆角/阴影/间距一律走 token
- **禁止 rgba()**：优先使用 `color-mix()` 或 `--scloud-scrim`
- **TS 内联样式分类约束**：静态外观走 class；内联禁止写死颜色字面量、px 字号/圆角，以及 `cssText` 里的颜色字面量（三条 lint 规则强制，`--max-warnings 0`）；取 token 变量、运行时数据驱动的内联允许；布局类静态值走 `.w-full` / `.flex-1` 工具类或组件样式（现状见 [conventions](../development/conventions.md#5-typescript-中的样式约束)）
- **间距用 gap**：父容器 `gap` 统一间距，子元素不写 margin
- **间距归零**：`.admin-page > *` 等容器内子元素 margin 强制清零
- **动效降级**：`prefers-reduced-motion` 时全部动画降级
- **打印适配**：全局隐藏 chrome，表格补边框，卡片去阴影

## 桌面浮层：贴边、圆角与模糊

桌面 shell 的浮动面板**挂载在 `document.body`**（脱离状态栏胶囊的 `overflow`/`transform` 限制），定位与形变动画由各组件 JS 计算（`theme-panel.ts`、`topbar/{app-menu,user-menu}.ts`、`upload/upload-ball.ts`、`music/panel-position.ts`、`widgets/calendar-widget.ts`）。CSS 只负责外观，其中**贴边、圆角、模糊**三件事有固定做法，改动前请读完本节。

### 层级与"边框带"

| 元素 | 职责 |
|---|---|
| `.scloud-shell` | shell 根；框架模式下它的背景即"边框带" |
| `.app-content` | 内容区；框架模式下四周边距 `--scloud-edge-margin`(8px)，并用 `overflow: clip` + `clip-path: inset(0 round var(--scloud-radius-xl))` 裁出屏幕圆角 |
| `.scloud-topbar` | 状态栏，停靠四边之一（`ui.topbarPos` → `:root[data-topbar-pos]`） |

`--scloud-edge-margin`（8px）同时是状态栏内边距、窗口层边距与框架边框宽度 —— 三者对齐是"贴合"的前提。

### 定位基准（三件事必须一致）

1. **右对齐基准**取状态栏"胶囊段"右缘（`容器.parentElement`，即 `.scloud-topbar-right`），统一写法 `Math.max(8, R - panelWidth)`；不要用 `innerWidth - edge-margin` 间接推算（状态栏内边距一变就错位）。
2. **贴合边越过 1 物理像素**（`cover = 1 / devicePixelRatio`）盖住边界抗锯齿；竖排停靠时底边用 `bottom` 直接锚定，不要用 `top + offsetHeight` 累积误差。
3. **收尾两步**：`lib/pixel-snap.ts` 的 `snapPanelEdges(panel)`（四边吸附到设备像素网格）→ `snapPanelToTopbar(panel)`（按停靠方向把贴合边对齐状态栏边缘并越过 1 物理像素）。顺序不可颠倒：网格吸附会重新算出 0.xpx 的缝。

### 边框模式下的圆角：交给"浮层面板层"

贴边浮层的角压在 `.app-content` 的圆角上，处理办法与窗口贴边**完全一致** —— 弧线只由一处产生：

| | 窗口 | 浮层 |
|---|---|---|
| 挂载点 | `.scloud-window-layer`（在 `.app-content` 内） | `.scloud-panel-layer`（`lib/panel-layer.ts`：`position: fixed; inset: 0`，与视口等大） |
| 贴边角 | `border-radius: 0`（`.maximized/.snapped`） | 贴边那一角在面板自身取直角（`_components.css` 的按停靠方向矩阵） |
| 弧线来源 | `.app-content` 的 `clip-path` | `.scloud-panel-layer` 的 `clip-path`（与内容区同一形状） |

```css
/* _components.css —— 层的形状与 .app-content 的边距一致；选择器用 <html> 上的
   data-framed / data-topbar-pos（层挂在 body 上，shell 的 .scloud-framed 选不到） */
:root[data-framed][data-topbar-pos="top"] .scloud-panel-layer {
  clip-path: inset(var(--scloud-top-bar-height) var(--scloud-edge-margin) var(--scloud-edge-margin) var(--scloud-edge-margin) round var(--scloud-radius-xl));
}
:root[data-framed][data-topbar-pos="top"] :is(.scloud-theme-panel, .scloud-user-panel, .scloud-upload-panel) {
  border-radius: var(--scloud-radius-xl) 0 var(--scloud-radius-xl) var(--scloud-radius-xl); /* 右上为贴边角 */
}
```

- 层为什么是 `position: fixed; inset: 0`：它会成为面板 fixed 定位的包含块，而它的 padding box 与视口完全重合，各面板 JS 里按视口算出的 `left/top` 不需要任何换算。直接挂进 `.app-content` 不行 —— 内容区有四周边距且带 `clip-path`，会让所有坐标整体偏移。
- **不要**让浮层自己裁贴边圆角（`clip-path` 或 `border-radius`）：弧线会在面板内部再产生一次，与边框弧线各自抗锯齿，就是那条"毛边 / 被强行附加的圆角"。
- **不要**把贴边那一角改成直角又不裁剪：浮层层级高于 shell，直角会抹平边框圆角（表现为"盖住边框"）。
- 不在矩阵里的：音乐面板（四边留距）、日历面板（通常落在内容区中部）；它们在层内，越出内容区的部分（例如音乐面板顶部那 4px）同样被层裁掉，与窗口被内容区裁剪同一口径。
- 天气卡片整列贴左边框（右停靠时贴右边框），因此上下两角都取直角；它的定位比内容区外扩 1px，那一像素由层裁掉。

### 模糊模式（`ui.topbarBlur` → `:root.scloud-blur`）

- **开模糊时这些浮层跟着一起变毛玻璃**：半透明度与配方和 chrome 拉齐（`color-mix(… 85%)` + `blur(24px) saturate(1.3)`）；天气卡片的内层 `.scloud-weather-panels` 与 `weather-active` 场景色同步半透明，否则会把外壳的模糊盖掉。
- 贴边那一角的弧线由 `.scloud-panel-layer` 裁出（与窗口同一路径），浮层自己不带贴边圆角，所以**毛玻璃与干净的弧线可以同时拿到**，不会再出现那条毛边。若某处仍见到一条细线，那通常是面板底色（`surface-container-low`）与边框带（`surface`）本身的色差，属于配色取舍而不是渲染问题。
- 模糊只作用在 chrome：状态栏胶囊 / 球 / 图标按钮、边框带、右键菜单、窗口内 UI；配方统一 `blur(24px) saturate(1.3)`（`_components.css` + `_blur.css`）。
- `backdrop-filter` 的**采样范围受元素自身边界限制**（越靠边样本越少、被 clamp，见 `src/pages/desktop/wallpaper.ts:446` 的注释）。需要大面积玻璃效果时用"外扩伪元素承担模糊"，而不是直接放在元素上；先例见 `_lockscreen.css` 的 `.lockscreen-centered-card::before`。

### 浮层底色

统一不透明 `var(--md-sys-color-surface-container-low)`（M3 elevation-1）：主题 / 用户 / 启动器 / 上传 / 日历面板，以及天气卡片 `.scloud-weather-card`。它比边框带的 `surface` 高一档，既能区分层级又不突兀；半透明只出现在模糊模式（chrome 与这些浮层一起）。音乐面板用自己的 `--music-surface`（默认同 token，可被封面染色）；天气卡片的内层 `.scloud-weather-panels` 作为二级卡片保持 `surface-container`。

### 已知注意点（以下做法均已被证伪，不要重试）

| 做法 | 结果 |
|---|---|
| 让浮层自己 `clip-path` / `border-radius` 裁出贴边圆角 | 弧线在面板内部再产生一次，与边框弧线各自抗锯齿，沿弧线出现发虚的亮线（"被强行附加的圆角"）。现已改为 `.scloud-panel-layer` 统一裁 |
| 把贴边那一角改成直角又不裁剪 | 抹平边框圆角（浮层层级在 shell 之上，表现为"盖住边框"） |
| 给贴边浮层加半透明背景 + `backdrop-filter` | 与上面那条同因：弧线若由浮层自己产生就会发虚。弧线交给层之后，毛玻璃可以正常使用（见上一小节） |
| 用 `clip-path: inset(<cover> …)` 裁掉贴合边的越界量 | 弧线上出现亚像素缝（面板弧线缩进内容区弧线之内） |
| 把 `backdrop-filter` 直接放在带圆角/裁剪的元素上 | 模糊的边缘（采样 clamp / 边缘复制）落在弧线处，边缘发虚（大面积玻璃用外扩伪元素承担模糊，先例见 `_lockscreen.css`） |

## Mock 与演示数据（两个独立开关）

1. **接口 Mock**：`VITE_MOCK=1`（写在 `frontend/.env.local`）→ `main.ts` 在首次请求前 `installMock()`，monkey-patch `window.fetch` 返回假数据（含演示账号 `admin/admin`）；未匹配的请求放行真实网络并打印告警。**不要在生产构建启用**。
2. **演示内容开关**：`window.__SCLOUD_MOCK__ = true` 或 `localStorage['scloud:mock']='1'` → 仅用于注入演示用内容，默认关闭。

## 前端约定

- **类型冻结契约**：`types/permission.ts`（Read=1/Write=2/Delete=4/Share=8/Upload=16/Download=32）、`types/api.ts` 等与后端 DTO/权限位一一对应，改动需双侧同步。
- **XSS 约定**：用户数据一律走 DOM API（`textContent`/`createElement`），全仓无 `innerHTML` 拼接用户数据；`escapeHtml()`（`lib/utils.ts`）仅用于元素内容上下文，**不可用于属性值**（不转义引号）。
- 组件文件 `kebab-case.ts`，导出 `createXxxPage()/createXxx()` 工厂函数；页面不直接 `fetch`，只经 `lib/api/*`。
- CSP 由 `index.html` 的 `{{CSP}}` 占位 + `vite.config.ts` 构建期注入（`connect-src` 随公开 URL 与 office 端点动态生成）；后端 `internal/http/server.go` 另下发一份 CSP 响应头，含 `frame-ancestors 'self'`（可由 `SCLOUD_CSP_FRAME_ANCESTORS` 覆盖）。
- **样式约定**：详细的 CSS 架构与开发规范见 [开发约定](../development/conventions.md#前端样式规范）。

## 已知注意点

- `pnpm lint` 可用且**阻断 warning**（0 error / 0 warning，见上表；`scloud/no-hardcoded-ui-text` 规则对部分文件覆盖不全，仍有少量硬编码中文属于已知缺口）；`@playwright/test` 已在 devDependencies，E2E 用 `pnpm test:e2e:ui`（配置在 `tests/e2e/playwright.config.ts`，`channel: 'chrome'` 复用系统 Chrome，不下载浏览器），`tests/e2e` 含 `smoke.spec.ts`、`seed-multitab.spec.ts`、`ui-data-closure.spec.ts` 与 `api/*.mjs`（`pnpm test:e2e` 是 API 运行器，不是 Playwright）。
- 协作链路的回归网目前是 `frontend/tests/collab/`（**10** 个用例文件 + `helpers/harness.ts`，保存路径打 `/files/binary`），改动自研文档保存逻辑后应优先跑这一套。
- `dist/` 属本地构建产物（已被忽略），勿手工编辑或直接分发未重建的旧产物。
- 根目录的 `.env.local` 不会被 Vite 读取（envDir 为 `frontend/`）。
