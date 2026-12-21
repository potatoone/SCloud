# 工程约定

## 语言与注释

- **注释语言为中文**，写在"为什么"而非"是什么"；每个文件头部有 package/用途块注释。
- Go：包名小写、文件 `snake_case.go`、类型 `PascalCase`；导出符号必须有注释。
- TypeScript：组件文件 `kebab-case.ts`（无 JSX），类型 `PascalCase`，变量/函数 `camelCase`；页面导出 `createXxxPage()` 工厂。
- Kotlin：标准 Android 约定；手动 DI（`AppContainer`），未引入 Hilt。

## 分层与依赖（后端）

- `handler → service → repository → models`；内容经 `storage.Manager`；SQL **只存在于** `repository`。
- service 层错误用 `*response.ApiError` 表达（错误码是跨层契约）；handler 层错误**必须**经 `response.RespondError` 收口——内部错误只写日志、对外返回通用文案，**禁止**把 `err.Error()` 直接放进响应体。
- 跨层依赖用"消费方定义接口 + `cmd/scloud/main.go` 内联适配器"桥接（`permCheckerAdapter`、`fileNodeServiceAdapter` 等），不为 DI 修改范围外文件。

## 错误码与响应

- 统一响应体 `{code, message, data}`；`code=0` 成功。
- 错误码区间：1xxx 认证 / 2xxx 权限 / 3xxx 资源 / 4xxx 参数 / 5xxx 服务端（完整表见 [api/README](../api/README.md)）。
- 新增错误码必须：加常量与注释 → 补 `HTTPStatus` 映射 → 同步 API 文档与 openapi.yaml（未映射的码运行时会回退 500 并打 Warn）。

## 日志

- 统一 `internal/pkg/logger`（zap）；生产 `json`、开发 `console`；未初始化时为 no-op，测试无需初始化。
- **脱敏约定**（强制）：
  - token / 会话 ID 只记 sha256 前 12 位指纹（`tokenFingerprint` 模式）；
  - 密码/密钥/DSN 不入日志；配置与 DTO 中的敏感字段只回 `hasXxx` 布尔；
  - 请求日志只记 `URL.Path`，不含 query（票据/分享凭证不落日志）。

## 配置

- 基础设施类（DB/Redis/Storage/Log/TLS/Addr）：只走 `config.yaml`/环境变量，**变更需重启**。
- 业务类：`sc_settings` KV 热更（`SettingService`，缓存 60s + ETag）；独立进程用 `repository.SettingsReader` 直读。
- 新增配置项的清单：`defaults.go` 默认值 → `config.go` 结构体（含注释）→ `config.yaml` 示例 → `.env.example`（若涉密）→ `docs/getting-started/configuration.md`。

## 数据库迁移

- `NNNNNN_name.up.sql` + `.down.sql` 成对；`go:embed` 内嵌；双方言兼容（SQLite 由执行器自动翻译，仍应避免 PG 专属语法）。
- 变更唯一索引/约束时注意软删语义（历史演进见 [data-model](../architecture/data-model.md#节点与存储)）。
- 迁移后同步更新 `docs/architecture/data-model.md`。

## 安全编码要点

- 路径处理一律经 `internal/pkg/path`（Normalize/SafeJoin），禁止手工拼接后直通存储层。
- 用户输入渲染到页面一律走 DOM API（`textContent`/`createElement`）；`escapeHtml` 仅限元素内容上下文，禁止用于属性值。
- 新增外部输入端点必须考虑：权限位校验（默认拒绝）、配额、限流/锁定 scope、错误信息脱敏。
- 密钥只经环境变量注入（`SCLOUD_*`），不写配置文件、不落日志。

## Git 与协作

- 分支：`main`（生产）/ `develop`（集成）/ `feature/*` / `fix/*`。
- Commit：`type(scope): subject`，type ∈ feat/fix/docs/refactor/test/chore。
- 文档与代码同 PR 变更；行为变化（接口契约/配置/部署注意）必须同步 [CHANGELOG.md](../CHANGELOG.md) 记录。

## Windows 开发环境注意

- PowerShell **不支持 `&&`**：用 `;` 分隔或分步执行。
- `start.bat` **未设置 `chcp 65001`**（脚本开头仅 `@echo off/setlocal`）；新建/编辑文件请保持 UTF-8 无 BOM（Go/TS 源码），避免中文在 GBK 控制台显示异常。

## 文档维护

- 结构与索引见 [docs/README.md](../README.md)；改接口/配置/行为时同步对应 feature 文档与 [api/README](../api/README.md)。
- 已知缺口记录在 [operations/known-issues.md](../operations/known-issues.md)，修复后从此处移除并记入 [CHANGELOG.md](../CHANGELOG.md)。

## 前端样式规范

### 1. 设计令牌（Design Tokens）

所有颜色、尺寸、圆角、阴影一律走 CSS 自定义属性（token），**禁止裸值**：

| 类别 | Token 前缀 | 示例 |
|---|---|---|
| 间距 | `--scloud-space-1..8` | `var(--scloud-space-3)` = 12px |
| 圆角 | `--scloud-radius-sm/md/lg/xl/2xl/full` | `var(--scloud-radius-lg)` = 12px |
| 字号 | `--scloud-text-xs/sm/base/md/lg/xl/2xl/3xl/4xl` | `var(--scloud-text-md)` = 14px |
| 图标尺寸 | `--scloud-icon-sm/md/lg/xl/2xl/3xl/4xl` | `var(--scloud-icon-xl)` = 24px |
| 阴影 | `--scloud-shadow-sm/sm-hover/lg/xl/dialog/popover` | `var(--scloud-shadow-lg)` |
| 遮罩 | `--scloud-scrim` | 暗色/浅色自动适配 |

**禁止写法**：

```css
/* ❌ 禁止 */
.example {
  color: #fff;
  border-radius: 8px;
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.18);
  margin-bottom: 12px;
}

/* ✅ 正确 */
.example {
  color: var(--md-sys-color-on-primary);
  border-radius: var(--scloud-radius-md);
  box-shadow: var(--scloud-shadow-popover);
}
```

**例外**：功能性色值（如封面取色混色的白/黑锚点 `#fff`/`#000`）可保留，需注释说明。

### 2. 透明度处理

优先使用 `color-mix(in srgb, var(--md-sys-color-*) X%, transparent)` 或现有 token（如 `--scloud-scrim`），**禁止直接写 `rgba()`**：

```css
/* ❌ 禁止 */
.overlay { background: rgba(0, 0, 0, 0.5); }

/* ✅ 正确 */
.overlay { background: var(--scloud-scrim); }
/* ✅ 或 */
.overlay { background: color-mix(in srgb, var(--md-sys-color-shadow) 25%, transparent); }
```

### 3. 组件尺寸与间距对齐

- 所有间距使用父容器 `gap`，子元素不写 `margin-top/bottom`（见 `_admin.css` 注释）
- 控件高度统一由 `--admin-control-h`（管理后台）或 M3 组件 token 控制
- 圆角取自刻度：4 / 8 / 12 / 16 / 24px，新增圆角先复用现有刻度

### 4. CSS 文件加载顺序

`app.css` 采用五层结构，**低层不能被高层依赖**：

```
Layer 1: Tokens        — _theme.css（设计令牌）
Layer 2: Base          — _base.css（重置 + 全局基础）
Layer 3: Primitives    — _utility.css, _layout.css, _form.css, _misc.css（工具类 / 结构）
Layer 4: Components    — 各组件 & 页面样式（按字母序）
Layer 5: Overrides     — _print.css, _motion.css（必须始终在最末尾）
```

新增 CSS 模块时，按"被谁覆盖 / 覆盖谁"关系放入对应层，并在 `app.css` 注释中登记。

### 5. TypeScript 中的样式约束

**按类别约束，不一刀切**。历史上这里写的是"禁止在 TS 中设置任何样式"，但仓库里存在大量
运行时数据驱动的内联赋值（office 单元格配色、天气图标染色、用户选的壁纸、按缩放计算的尺寸），
这类值本质上不可能用静态 class 表达 —— 一刀切只会让规范失信。

| 情形 | 结论 | 是否 lint 强制 |
|---|---|---|
| 静态外观（颜色/字号/圆角/阴影）能用 class 表达 | **必须走 class 或 token** | 是 |
| 内联写死颜色字面量（`#hex` / `rgb()` / `hsl()`） | **禁止**：绕开 CSS 变量，切主题/换主色时不生效 | 是（`no-restricted-syntax`） |
| 内联写死 px 的字号/圆角/行高/字距 | **禁止**：绕开设计令牌，缩放与无障碍调整跟不上 | 是（`no-restricted-syntax`） |
| `cssText` 纯字符串里的颜色字面量 | **禁止**：同样绕开主题变量 | 是（`no-restricted-syntax`） |
| 内联取 token 变量（`el.style.fontSize = 'var(--scloud-icon-lg)'`） | 允许，但优先改成 class | 否 |
| 运行时数据驱动（文档内容、用户选择、缩放计算） | 允许 | 否 |
| 布局类静态字面量（`width`/`flex`/`minWidth` 等） | **改走工具类或组件样式**：`w-full`（宽度撑满）、`flex-1`（弹性子项，自带 `min-width:0`） | 建议，未 lint |

```typescript
// ❌ 禁止（字面量颜色 / 写死 px）
el.style.color = '#4a90d9';
el.style.fontSize = '18px';

// ✅ 正确
el.classList.add('scloud-titlebar-icon');            // 首选：CSS 承接
el.style.fontSize = 'var(--scloud-icon-md)';         // 次选：token 变量
el.style.color = slide.bg;                            // 允许：运行时数据
```

需要**状态差异**时用 `data-*` + 属性选择器（比内联更利于主题与覆盖顺序）：

```typescript
progressBar.dataset.role = 'task-progress';            // TS 只打标记

[data-role="task-progress"] { margin: 0 var(--scloud-space-2); }  // CSS 承接
```

> 执行现状（三条 lint 规则已进 `eslint.config.js`，`--max-warnings 0`，违规即失败）：
> - 内联颜色字面量、内联 px 字号/圆角、`cssText` 颜色字面量：**全仓已清零**。
> - 布局类静态值：`width:100%` → `.w-full`、`flex:1`（+`min-width:0`）→ `.flex-1`；
>   其余一次性尺寸（对话框宽度档、筛选控件最小宽、注册/分享页卡片尺寸、日期图标定位、
>   媒体预览浮层）已移入对应 CSS 模块，TS 只留 `classList.add(...)`。
> - 仍保留在 TS 里的内联样式只有两类，均为**运行时计算或动态定位**：
>   `context-menu` 测量前的 `left/top = 0`、拖拽幽灵的 `-9999px` 离屏位、日历面板收合时的
>   40px 复位，以及 `cssText` 里约百处一次性布局字符串（`display:flex;gap:...` 这类，
>   颜色已全部走变量）。要给它们建组件样式也可以，但收益低于改动风险，暂按现状。

### 6. 可访问性（a11y）

- **动效降级**：`prefers-reduced-motion: reduce` 时全部动画/过渡降级（见 `_motion.css`）
- **对比度**：文字与背景满足 WCAG AA 4.5:1
- **焦点态**：所有可交互元素有可见的 `:focus-visible` 样式

### 7. 打印适配

全局打印样式见 `_print.css`，要点：
- 强制 `color-scheme: light`（避免深色背景浪费墨水）
- 隐藏导航、按钮、浮动组件、状态栏
- 表格补边框 + `thead` 跨页重复
- 卡片/区块去阴影
- 组件特定打印规则保留在各自文件（如编辑器 `_editor.css`）

### 8. 主题与暗色模式

- 颜色统一使用 `--md-sys-color-*` 语义色，明暗模式由 `:root` / `:root.dark` 自动切换
- 自定义语义色容器（管理后台 `.admin-content`、天气卡片 `.scloud-weather-card`）在容器内覆写变量，明暗主题分别声明
- 新增主题相关 token 时，需同时提供 light 和 dark 版本

### 9. 桌面浮层：贴边 / 圆角 / 模糊

贴屏幕边框的浮动层（启动器 / 主题 / 用户 / 上传 / 日历 / 天气卡片）有四条硬约定：

- **边框模式下贴边弧线由 `.scloud-panel-layer` 裁出**（挂在 `lib/panel-layer.ts`，形状与 `.app-content` 一致，选择器用 `<html>` 上的 `data-framed` / `data-topbar-pos`）；浮层自己只把贴边那一角取直角（`_components.css` 的按停靠方向矩阵）。与窗口贴边同一路径。
- ❌ **不要**让浮层自己 `clip-path` / `border-radius` 裁贴边圆角 —— 弧线会与边框弧线各自抗锯齿，出现发虚的亮线（"被强行附加的圆角"）。
- ❌ **不要**把贴边那一角改成直角又不裁剪 —— 浮层层级高于 shell，会直接抹平边框的圆角。
- 这些浮层**开模糊时一起变毛玻璃**（`color-mix(… 85%)` + `blur(24px) saturate(1.3)`）：弧线既然由层裁出，毛玻璃与干净弧线可以共存（此前两者只能二选一，是浮层自己裁弧线导致的）。
- 底色统一不透明的 `var(--md-sys-color-surface-container-low)`，比边框带的 `surface` 高一档。

定位基准、像素吸附收尾与完整踩坑记录见 [architecture/frontend.md](../architecture/frontend.md#桌面浮层贴边圆角与模糊)。
