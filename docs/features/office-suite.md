# Office 套件 — 自研文档格式（swd / sxl / spt）与协作编辑

三个组成部分：

| 部分 | 位置 | 职责 |
|---|---|---|
| 前端编辑器 | `frontend/src/components/office/`（doc/sheet/slide-editor、convert-dialog 等）、`frontend/src/lib/office/`（schema、container、types） | 格式模型、编辑、转换、协作接入 |
| 协作服务 | `office/`（Node，独立进程，默认 :8200） | Yjs 协作房间（**纯中继**：状态缓存 + 增量广播，不解析文档格式）、票据验证、席位仲裁 |
| 协作会话（前端） | `components/office/collab.ts`（swd，ProseMirror 专用）、`collab-model.ts`（sxl / spt 通用）、`collab-codec.ts`（模型 ↔ Y.Doc）、`collab-autosave.ts`（去抖保存）、`collab-status.ts`（在线人数 chip） | 票据 → WS 连接 → 播种 → 差分发布 → 自动保存 |
| 主后端集成 | `internal/http/handler/office_handler.go`、`internal/config/config.go`（OfficeConfig） | 签发协作票据、内部内容端点、office 服务配置 |

> 协作服务是**可选组件**：`office.base_url` 未配置时相关端点返回 503，前端自动回退单机编辑。

## 核心决策

| 决策 | 结论 | 理由 |
|---|---|---|
| 编辑路线 | **自研文档模型**（Google Docs 模式），不走 OOXML 原生编辑 | 对原生 OOXML 做通用编辑且完全保真 = 自研完整 Office 引擎，成本不可行；模型驱动保证「内容完整、Office/WPS 可正常打开」，不承诺样式像素级保真 |
| 原生文件（.docx/.xlsx/.pptx） | 首版仅提供只读预览路线：`.docx` 已支持浏览器端只读预览（docx-preview），`.xlsx` / `.pptx` 原生预览尚未实现（下载兜底） | 编辑必须先转换为自研格式（弹窗提示有损） |
| 转换产物 | **保存为新文件**，默认**保留原始文件**（可勾选不保留） | 原文件即回退路径；转换有损不可逆 |
| 多人编辑 | **CRDT（Yjs）+ 独立 Node 协作服务**（`office/`）；三种格式均已接入，最大同时编辑人数后台可配 | 服务端不理解文档语义、也不解析文档格式——只做状态缓存与增量中继；swd / sxl / spt ↔ Y.Doc 转换与持久化全部在客户端 |
| 公式计算 | 前端**自研公式引擎**（`lib/office/sheet-formula.ts`，约 55 个常用函数：聚合 / 条件统计 / 查找引用 / 逻辑信息 / 数学 / 日期 / 文本），缓存 + 全量失效重算；**存储保留公式原文**，导出 xlsx 同时写公式与缓存求值结果 | Go 侧无成熟公式引擎，不在后端计算；支持跨表与整列/整行引用（如 `Sheet2!A1`、`A:A`、`1:1`） |
| 不支持的特性 | 一律降级：转换时列入「将丢失」清单，预览时以只读形态呈现 | 避免「全量保真」深坑（SmartArt / 宏 / 复杂图表 / 域代码等） |

## 文件格式

| 格式 | 扩展名 | MIME | 对应 |
|---|---|---|---|
| SCloud 文档 | `.swd` | `application/vnd.scloud.swd+json` | Word |
| SCloud 表格 | `.sxl` | `application/vnd.scloud.sxl+json` | Excel |
| SCloud 演示 | `.spt` | `application/vnd.scloud.spt+json` | PowerPoint |

**容器规范（zip）**：

```
manifest.json    # formatVersion、kind(swd|sxl|spt)、createdFrom(原文件路径|null)、
                 # convertedAt、converterVersion、title
content.json     # 文档内容（自研模型，单一真相源）
assets/          # 图片等资源（内容寻址命名：<sha256>.<ext>）
```

- `manifest.formatVersion` 必填：模型演进靠它做迁移；转换器升级时 `converterVersion` 递增。
- 打包/解包（`lib/office/container.ts`）与 schema（`lib/office/schema.ts`）**只存在于前端**：协作服务的 Y.Doc 由客户端填充（下载容器解析后灌入），保存也由客户端打包回写——文档模型单一实现，协作服务与文档格式零耦合（不再跨目录 import 前端源码）。

## 打开方式与四条链路

| 链路 | 说明 | 所需权限 |
|---|---|---|
| ① 预览（原生） | docx → docx-preview 前端渲染；pdf → 浏览器内置查看器；**xlsx / pptx 原生预览未实现**（下载兜底） | `Read` |
| ② 转换（原生 → 自研） | 右键触发；产物为**新文件**（同目录、同基础名） | `Read` + 目录 `Upload` |
| ③ 编辑（自研） | 协作会话内编辑（见下节）；协作不可用时回退单机 | 会话 `Read`；编辑席位需 `Write` |
| ④ 导出（自研 → 原生） | 已实现：`.swd → .docx`、`.sxl → .xlsx`、`.spt → .pptx`（编辑器工具栏触发，前端生成文件） | 读取文件权限 |

## 转换（原生 → 自研）

1. 右键 `.docx/.xlsx/.pptx` → **转换为可编辑格式**（`convert-dialog`）。
2. 弹窗展示关键信息（转换前先做**能力扫描**）：目标格式与产物文件名（默认 `原名.swd`，重名自动加序号）、**将丢失/降级的特性清单**（逐项 + 数量）、**保留原始文件**（默认勾选）、「转换后立即打开」。
3. 确认 → 执行转换 → 成功 toast +（可选）直接打开编辑器。失败不产生任何新文件。

执行位置：全部在前端完成（docx → `docx-import.ts`、xlsx → `xlsx-import.ts`、pptx → `pptx-import.ts`），与编辑器共用模型。

## 协作编辑

### 会话建立

```
前端                          主后端(Go)                    office 服务(Node)
  │ POST /files/collab-session │                              │
  │────────────────────────────>│ 登录态+文件存在+Write 校验      │
  │  { ticket, wsUrl }          │ 读 COLLAB_MAX_EDITORS 签发票据 │
  │ GET /files/download         │                              │
  │ 解析容器 → 填充本地 Y.Doc    │ （服务端空房间等同步，不读文件） │
  │ WS wsUrl/<path>?ticket=…    │                              │ 本地验证票据 → 建房/入房
  │─────────────────────────────────────────────────────────────>│
```

- 票据：`base64url(payload) + "." + base64url(HMAC_SHA256(payload, secret))`，payload 含 `room / uid / uidStr / name / role / maxEditors / exp / jti`，**TTL 15 分钟**，**绑定房间**（防跨文件重放）；office 端本地验证（常量时间比较），无需回调主后端。
- 即时收权：ACL 降权/撤权、账号禁用/改密/踢下线时，主后端写 `scloud:office:revoke:<uid>`（TTL 15min）；office 每 5s 轮询 `GET /api/v1/internal/office/revocations?uids=...`，命中即以 close code 4403 关闭该用户连接，并在撤销窗口内拒绝其重连。`uidStr` 是用户 ID 的字符串副本（雪花 ID 超出 JS 安全整数，`uid` 数字会丢精度）。
- `wsUrl` 由主后端统一下发为带 `/collab` 前缀的地址（`office_handler.go`），避免配置成根地址时所有升级请求 404。

### 房间与同步（服务端 = 纯中继）

- 一个文件路径 = 一个 Room；服务端 Y.Doc 只是**状态缓存**（不解码内容）：创建即空，首个客户端连接时把本地全量状态推给服务端（y-websocket 双向 sync），后续连接从该缓存获得增量。
- 协议：y-protocols 标准 sync / awareness（与 y-websocket 客户端兼容）；服务端不理解文档语义，也不依赖任何前端代码。
- **必须由服务端主动补发 syncStep2**（`room.ts` 的 `sendSyncState`）：y-websocket 客户端
  **只在收到 step2 时**才把 `synced` 置 true。而房间在快照回填完成前会丢弃客户端的
  syncStep1，回填完成后若只补发 step1，客户端永远等不到 step2 → 协作会话建不起来
  （前端表现为 4s sync 超时后**静默回退单机**）。配置了 `SCLOUD_OFFICE_BACKEND` 时
  回填要发一次真实 HTTP，客户端几乎必然落在回填完成之前，因此这不是边缘情况。
- 客户端填充失败（容器下载 / 解析失败）→ 绝不以空文档连接，直接回退单机。
- 协作不可用（未部署 / 编辑席已满 / 首轮 sync 超时）→ 前端回退**单机模式**：下载容器 → 本地编辑 → `PUT /files/binary` 保存（乐观锁，冲突码 3005）。
- 房间空闲（无连接）超时 → 销毁内存态；进程退出直接结束（无 flush，服务端无持久化责任）。

### 保存（客户端直写主后端）

- 编辑端把 Y.Doc 转出正文 + 收集被引用资产 → 打包 swd → `PUT /files/binary`（乐观锁 `baseUpdatedAt`），与单机模式同一条保存管线；主后端走 PutContent 管线（存储写入、元数据、配额差额、缩略图失效）。
- 触发：Y.Doc 变更去抖 4s 自动保存 + 最大等待 15s 强制（防持续编辑无限推迟）；Ctrl+S 立即；编辑器销毁前尽力最终保存。
- 乐观锁冲突（3005）是**多端同时保存的常态**：自动刷新 `baseUpdatedAt` 后约 0.8s 重试（各端内容同源，重试即成功）。
- 资产清理随保存进行：Y.Map 中不再被正文引用的资产即删除（反复插图 / 删图不会无界增长）。
- 保存失败 toast 提示并排程重试，不静默丢弃。

### 席位

- 上限：系统设置 `COLLAB_MAX_EDITORS`（管理后台可配），随票据下发、office 端执行；编辑席满时 office 端直接断开该连接（WS 关闭原因 `editors full`），前端提示后回退单机。注意这与业务错误码 4003（文件过大）无关。
- 角色由**签发时**是否具备 `Write` 决定：有写权限 → `editor`，仅读权限 → `viewer`；**`viewer` 不占编辑席位**（`maxEditors` 只统计 editor）。ACL 收回 `Write` 时，主后端写撤销标记，office 在 **≤5s** 内以 4403 关闭该用户连接并拒绝其重连（票据 15min TTL 兜底）；下次签到自然降为 `viewer`。

### 票据与连接防护

- **票据重放防护**：票据含 `jti`，office 端按 `jti` 记使用次数（默认上限 5 次，`SCLOUD_OFFICE_TICKET_MAX_USES=1` 即严格一次性），超限拒连。留出余量的原因：客户端断线时会立即续票（`attachTicketRefresh`），但 y-websocket 的重连可能先于续票返回而发生；此前完全不校验 `jti`，泄漏的票据可在 TTL 内无限重放。计数是进程内状态（多实例部署时各实例独立计数）。
- **升级限流**：按来源 IP 的固定窗口（默认 120 次/分钟），超限以 429 断开 —— 握手洪泛每条都要做一次 HMAC 校验并创建 ws 对象，不限流可直接打满 CPU/内存。反向代理部署需 `SCLOUD_OFFICE_TRUST_PROXY=1` 才会采用 `X-Forwarded-For` 最右一跳。
- **房间数上限**：`SCLOUD_OFFICE_MAX_ROOMS`；路径由客户端提供，无上限时枚举路径即可让房间对象（Y.Doc + awareness 定时器）无界增长。
- **进程级兜底**：`unhandledRejection` 记录后继续；`uncaughtException` 记录 → 关闭全部房间（4004，客户端立即重连重建） → 尽力等待快照落盘 → 非零码退出（异常后的进程状态不可信，交进程管理器重启）。

## 编辑器能力（当前实现）

| | swd（文档） | sxl（表格） | spt（演示） |
|---|---|---|---|
| 结构 | 段落 / 标题 1-6 / 列表 / 表格（**合并与拆分单元格**、表头行切换、列宽保留）/ 图片 / **分页符**；画布**纸页并排**（工具栏切单页 / 双列，可编辑） | 工作表（增 / 删 / 复制 / 重命名 / 拖拽调序 / **着色 / 隐藏 / 保护**）、行列增删 / 移动 / 隐藏与取消隐藏、自动筛选 | 幻灯片（增 / 删 / 复制 / 拖拽调序）、**组合 / 取消组合** |
| 格式 | 粗 / 斜 / 下划线 / 删除线 / 颜色 / 字号 / 链接 / 对齐、**行距 / 段前后距 / 缩进**、单元格底色与垂直对齐、**图片尺寸（原始 / 适应页宽 / 自定义）** | 粗 / 斜 / 下划线 / 对齐 / 底色 / 字色、**数字格式（常规 / 小数位 0-2 / 千分位 / 百分比 / 货币 / 日期 / 时间 / 文本）**、**字号 / 自动换行 / 垂直对齐** | 文本样式（粗 / 斜 / 颜色 / 字号 / 对齐）、形状填充 / **描边 / 圆角**、页背景色、对象对齐与分布、**旋转 / 翻转** |
| 编辑 | 查找替换、插入表格与行列增删、**合并 / 拆分单元格**、均分各列 / 拖拽列边界调列宽、页面设置、右键菜单、状态栏字数 / 段落统计 | 单元格原地输入、公式栏（名称框 / fx / Σ 自动求和）、公式引用拾取、合并与取消合并、排序、冻结窗格、清除、自适应列宽 / 行高、隐藏 / 取消隐藏行列、筛选、工作表复制、右键菜单、**查找替换（Ctrl+F）** | 文本 / 图片 / 形状块（拖拽移动、缩放、层级、再制、**旋转 / 翻转**）、多选与整组移动、等比缩放、对齐分布、方向键微调、文本块双击重写、右键菜单与缩略图右键 |
| 选区 | — | 单击 / 拖拽框选 / 行列全选 / Shift 扩选，状态栏统计 | 块多选（Ctrl 加选 / Shift 区间 / 框选 / Ctrl+A / Esc），主选中块决定样式菜单当前值 |
| 剪贴板 | 系统剪贴板（ProseMirror） | TSV（Ctrl+C/X/V；公式按 `=f` 复制） | **块级复制 / 剪切 / 粘贴（Ctrl+C/X/V，跨文档，图片资产随行）** |
| 输出 | 导出 docx / 打印 PDF | 导出 xlsx / **打印整表**（使用区域 DOM 表格，跨页） | 导出 pptx / 打印 PDF（逐页） |
| 协作 | ✅（Yjs，正文 XmlFragment + 远端光标） | ✅（Yjs，**单元格粒度**，自动保存） | ✅（Yjs，**按页粒度**，自动保存） |

> **多值功能一律走下拉菜单**（`components/office/office-menu.ts`，三件套共用）：对齐 / 颜色 /
> 字号 / 段落样式 / 列表 / 插入表格 / 表格行列 / 页面与插入 / 层级 / 单元格插入删除移动合并排序清除 /
> 数字格式 / 冻结窗格均为菜单选择 —— 当前生效值打勾（右侧 ✓）、按钮图标或底部色条反映当前值、
> **悬停实时预览**（先还原再应用；点击同样是"先还原再 apply"，保证撤销快照拍到菜单打开前的状态）。
> 条件不满足的项一律置灰而不是静默无反应（如光标不在表格内时的行列操作、选区含合并单元格时的排序）。
> 开关型按钮（粗 / 斜 / 下划线 / 标题）高亮反映当前选区状态。
> 协作模式（swd）下每条事务都会进 `yUndoPlugin` 的撤销栈，因此只给菜单、不给悬停预览。
>
> **右键菜单同样是定位菜单**：sxl（单元格 / 行头 / 列头）、swd（表格内 / 表格外）、spt（块 / 空白处）。
>
> 浮层统一复用项目的**定位菜单** `components/file/context-menu.ts`（锚定定位、视口夹取、
> 点击外部 / Esc 关闭、↑↓ 键盘导航 —— 预览也跟随键盘焦点、出入场动画、全局互斥），不另写弹窗：
> 行式菜单用 `item()`、子菜单用 `submenu()`、剪贴板快捷组用 `commandRow()`，
> 色板 / 表格网格这类自定义面板用 `custom()` + `containerRole('dialog')`（同 date-picker）。
> 为支持这些用法给 `ContextMenu` 加了：`onHover`（悬停/键盘聚焦预览）、`get element()`、
> `reposition()`（**跟随窗口拖拽 / 缩放 / 滚动重新定位**，见 `WINDOW_GEOMETRY_EVENT`）。
> 锚点元素被移除（窗口关闭 / 内容重渲染）时浮层自动关闭，不会留下悬空菜单。

## 代码组织（模块划分）

`sxl` 数据模型原先是单文件 `lib/office/sheet-model.ts`（约 1300 行），按职责拆成四块，
`sheet-model.ts` 只做 barrel 再导出 —— 调用点（编辑器 / xlsx / 单测）无需改动 import：

| 模块 | 内容 |
|---|---|
| `sheet-core.ts` | 类型、A1 记法互转、`cellKey` / `parseCellKey`、值 / 单元格工具（`displayValue`、`insertRefIntoFormula`） |
| `sheet-filter.ts` | 自动筛选纯函数：`filterRange` / `matchFilter` / `computeFilterHiddenRows` / `uniqueFilterValues`，结构变更后的筛选区与条件平移 |
| `sheet-structure.ts` | 行列增删 / 移动 / 合并 / 排序（同步维护 cells、merges、行高列宽、筛选区） |
| `sheet-formula.ts` | 公式求值器（Tokenizer → Parser(AST) → Eval，约 52 个常用函数；`EvalCtx` 由宿主取值） |

依赖方向：`core` ← `filter` / `structure` / `formula`，`filter` 与 `formula` 之间只有一条
`toNumberOrNull` 的引用（filter → formula）。

编辑器侧：`doc-editor.ts` 里模块级的列宽拖拽插件已抽到 `doc-table-resize.ts`
（`tableColResizePlugin`，ProseMirror 插件，自包含）。

**后续建议拆分**（三个编辑器仍是 1700~2900 行的大闭包，耦合了大量闭包内可变状态，
需要一个 context 接口才能安全切分，未在本轮做）：`sheet-editor.ts` 的筛选面板 UI 与
工作表 tabs；`doc-editor.ts` 的查找替换条与块属性 / mark 助手；`slide-editor.ts` 的
缩略图栏与播放层。

## 安全模型

- 票据 = 登录态 + 读权限校验后签发；HMAC-SHA256 签名、绑定房间 + 过期，office 端本地验证。角色由写权限决定：有写权限 → `editor`，仅读权限 → `viewer`（只读进入，不占编辑席位；office 端按票据丢弃 viewer 的写入）。
- 保存由客户端直写主后端（`PUT /files/binary`，走文本编辑同一管线与权限校验）。
- 内部快照端点（`GET/PUT /internal/office/snapshot`）以 `X-Office-Secret` 常量时间比较鉴权（与票据同一密钥 `SCLOUD_OFFICE_SECRET`），且只接受回环/私网来源；快照带内容指纹（sha256，缺省回退 updated_at），文件内容一变即失效，避免重建回填陈旧状态。

## 配置

| 配置 | 位置 | 说明 |
|---|---|---|
| `office.base_url` | 主后端 `config.yaml` | office 服务对外地址（如 `http://localhost:8200`）；空 = 未部署，协作端点 503 |
| `SCLOUD_OFFICE_SECRET` | 双侧环境变量 | 内部共享密钥（票据签名 + 快照端点鉴权），必填，缺失时 office 服务启动即失败 |
| `SCLOUD_OFFICE_BACKEND` | office 环境 | 主后端地址（可选）；配了才启用房间快照持久化，未配则退化为纯内存中继 |
| `PORT` | office 环境 | 监听端口（默认 8200） |
| `SCLOUD_OFFICE_MAX_ROOMS` | office 环境 | 同时存在的房间数上限（默认 200）；超限只拒新房间（1013），已建立会话不受影响 |
| `SCLOUD_OFFICE_TICKET_MAX_USES` | office 环境 | 同一票据（`jti`）在有效期内允许的使用次数（默认 5，1 = 严格一次性，见下"票据与连接防护"） |
| `SCLOUD_OFFICE_MAX_UPGRADES_PER_MIN` | office 环境 | 每来源 IP 每分钟 WS 握手上限（默认 120，超限 429） |
| `SCLOUD_OFFICE_TRUST_PROXY` | office 环境 | 置 `1` 才采用 `X-Forwarded-For` 最右一跳作限流来源；默认关闭（直连部署下 XFF 可伪造） |
| `SCLOUD_OFFICE_REVOKE_POLL_MS` | office 环境 | 权限撤销轮询间隔（默认 5000ms；≤5s 内以 4403 关闭被撤权用户连接） |
| `COLLAB_MAX_EDITORS` | 系统设置（动态） | 编辑席位上限，随票据下发、office 端执行 |

> 协作服务的保存去抖（4s）/ 最大等待（15s）为前端常量（`components/office/collab-autosave.ts`）；office 服务与主后端的 HTTP 交互为房间快照存取（可选）与权限撤销轮询（固定开启）。

## 已知注意点

- 服务端不理解文档语义 → 全文搜索不覆盖文档正文；如需检索，转换时需另存「提取纯文本」旁路数据（未实现）。
- **自研文件无直写保护**：WebDAV / 上传通道可覆盖 `.swd` 等文件，与协作会话保存并发时为最后写入胜出（会话内未感知外部覆盖）。
- **票据期内角色不固定**：ACL 收回 `Write` 时主后端写撤销标记，office 端轮询（≤5s）以 4403 关闭该用户连接并在撤销窗口内拒绝重连；下次进入按当前权限签发为 `viewer`。`viewer` 只读且不占编辑席位。
- 服务端 Y.Doc 为内存态：正常销毁（空闲 / 回收）时把压缩快照写回主后端（`/internal/office/snapshot`，可选），重建时回填——顺带压缩长期编辑累积的墓碑；**未捕获异常退出**会先关闭全部房间并等待快照落盘（见上"进程级兜底"），但 `SIGKILL`/断电等硬杀仍会丢失崩溃前窗口内（≤15s）的增量，恢复靠客户端重连重推全量。
- yjs 增量为二进制，快照体积需关注；超大表格（>5 万单元格）不支持，转换时提示。
- 原生 `.xlsx` / `.pptx` 浏览器内预览未实现（走下载）；`.docx` 只读预览通过 docx-preview 实现。
- sxl 未覆盖：F4 绝对引用切换、条件格式 / 图表 / 数据验证 / 批注 / 透视表；冻结窗格仅编辑态渲染（导出 xlsx 不写冻结），
  公式引擎为自研子集（约 55 个函数）。
- swd 表格：合并 / 拆分单元格已实现；含**其它**合并格的表格再做合并或拆分会被拦截
  （避免产生重叠 span 的非法几何），纵向合并（rowspan>1）的单元格暂不支持拆分。
- swd 分页符：`w:br w:type="page"` / `w:pageBreakBefore` 双向映射；段落版式
  （行距 / 缩进 / 段前后距）双向映射，但 docx 的 `w:firstLine`（首行缩进）与
  `w:lineRule="exact|atLeast"`（固定行距）会退化为整段左缩进 / 倍数行距。
- sxl 数字格式：日期支持 Excel 序列号与 ISO 文本；`numFmt:'text'` 对数值仍按
  general 显示（未做"原样文本"）；`decimal0` 会带千分位逗号（与 Excel `0` 格式略异）。
- sxl 查找替换（Ctrl+F）按**显示值**匹配（公式格匹配公式原文），替换值格时优先把
  结果解析回数字（支持 % / 千分位 / 货币）；保护表下替换会被 `guardWritable` 拦截。
- sxl 工作表保护：`guardWritable` 统一门禁编辑 / 粘贴 / 样式 / 行列增删 / 合并排序 /
  隐藏 / 填充 / 格式刷 / 撤销重做等入口；工作表名称 / 颜色 / 隐藏 / 保护态均入撤销快照，
  改名后 Ctrl+Z 可回退。
- sxl 数字格式 / 样式导入：xlsx 导入映射 numFmt（百分比 / 小数位 / 千分位 / 货币 /
  日期 / 时间 / 文本，识别 `cell.z` 格式串）与字号（pt→px）/ 垂直对齐 / 自动换行；
  日期支持 Excel 序列号（含 1900 假闰日）与 ISO 文本；`numFmt:'text'` 对数值仍按
  general 显示（未做"原样文本"）。
- sxl 自动筛选：条件存在 `sheet.autoFilter`（`ref` 含表头行 + 每列一条条件），
  隐藏口径复用「行高 0」，并在条件里区分 `hiddenRows`（筛选隐藏）与
  `manualHiddenRows`（建筛选时用户已手工隐藏的行）——重算 / 清除筛选都不会把手工隐藏的行露出来。
  值列表按**显示文本**匹配（含 numFmt 后的样子），文本 / 数值条件按原始值匹配；
  列与列之间是 AND，区间首行视为表头。
  xlsx 往返：导出写 `!autofilter.ref` + 隐藏行 `hidden`（SheetJS 社区版只支持 ref），
  导入读回 ref、把区域内已隐藏的行记为"手工隐藏"，**条件本身读不回来**（计入转换丢失清单
  `office.lost.filter`）。结构变更（行列增删 / 移动）会同步平移筛选区与条件列号，被删行 / 列
  的隐藏记录与条件一并丢弃。
- sxl 公式引用拾取（点 / 拖网格取引用）：只在**编辑内容以 `=` 开头**时生效（内联编辑框或公式栏，
  内联优先）——否则点单元格就是"提交编辑 + 换格"（与 Excel 一致）；插入位置是输入框的插入点，
  且会**覆盖紧邻在前的那个引用 token**（连点两格是改引用，不会拼成 `A1B2`）；
  有选中内容时按"替换选区"处理。列头 / 行头给出 `A:A` / `1:1`，横向 / 纵向拖可扩成 `A:C` / `1:3`。
  拾取期间活动格保持在被编辑的那一格（名称框不跟着跳），公式栏作为内联编辑的镜像不再被
  单元格旧值覆盖（`refreshFormulaBar` 在内联编辑中直接返回）。跨表引用（`Sheet2!A1` 及范围）
  与整列 / 整行引用（`A:A`、`1:1`）均已支持；未做：方向键 point 模式（Excel 里按方向键移动引用）。
- swd 画布分页 = **两种模式**（`data-view` 切换，工具栏「双列视图」按钮在两者间切）：
  - `page`（默认，单页）：容器**不分栏**，内容连续向下流，**第二页在第一页下面**、
    纵向滚动；页边界由 `rebuildPages()` 实测内容高度 + 手动分页符算出后在页间叠灰条
    与页码。之所以是"画"出来的：CSS 多栏（`column-fill: auto` + 栏高固定）**只能横向
    分页**，纵向按页高分栏浏览器做不到（Word 靠自己的分页引擎）。
  - `columns`（双列）：真实 CSS 多栏，两页并排、横向滚动。栏宽 = 一页正文宽，栏高 =
    一页正文高；白纸底纹以「页宽 + 页间隙」为周期 `repeat-x` 平铺，横向溢出的后续页
    也有白纸。
  - 两种模式都是**同一个连续 ProseMirror**：编辑 / 查找 / 协作 / 远端光标 / 导出不受影响。
  - 切换时按"视口中心对应的纸带内位置"重锚（`centerAnchor` / `scrollForAnchor`），
    正在看的那一页不会跳走。
  - 缩放补偿必须显式计入居中偏移 `O = (max(视口, 纸带宽×z) - 纸带宽×z) / 2`：纸带装得下
    时居中且**没有滚动**（视口中心对应纸带中点），装不下时靠左有滚动。不计 O 就会在
    "装得下 ↔ 装不下"的临界点附近把内容推偏（缩放"往左跑"）。
  - 单页模式的纸带高度是**内容高度**（不是一页高），`stripLayoutH` 必须随之更新，
    否则缩放补偿按错误高度计算。
  - 多栏几何：栏间距必须取 `gap + padL + padR`（把页边距折进栏间距），否则第 k 页正文
    起点会比第 k 页白纸的左内缩多出一个 `padL`，正文整体右移、与白纸错位；白纸底纹的
    `background-position` 必须是 0（白纸从页左边缘起算，正文由 padding 内缩）。
  - 手动分页符：多栏模式用 `break-after: column`（"下一页"= 下一栏）；单页模式没有分栏，
    由 `rebuildPages` 实测其位置强制提前断页；`@media print` 下统一 `break-after: page`。
  - `.ProseMirror` 不能有 `min-height`：多栏下每个栏片段都会被撑开，空文档首栏溢出。
  - 双列在 100% 缩放下需要 1616px 宽度（A4），窗口不够宽时纸带横向溢出 —— 预期行为，
    想看全两页请自行缩小缩放或点「适应宽度」（按当前可视页数铺满）。
  - 打印时必须收回分栏（`@media print` 里 `column-width: auto` + `padding: 0`），
    否则并排列会被当成多栏分页打印。
- swd 查找条（Ctrl+F）：`installDocFind` 的 `host`/`anchor` 必须**同父**（锚点是
  `bodyRow` 而非 `contentWrap`），否则 `insertBefore` 抛 NotFoundError 且发生在挂载
  中途，整个编辑器打不开。`doc-find.ts` 已加同父校验并降级为插到最前。
- spt 多选：选区是**块对象集合**（`Set<SptBlock>`）而不是数组下标 —— 块在模型里原地修改、
  引用稳定，下标会随增删 / 调层 / 换页漂移。拖拽与缩放期间只改块与元素样式（不整页重渲染），
  松手才 `renderCurrent`；整组缩放的基准是选区包围盒。撤销 / 重做、换页、加删页会清空选区。
- sxl / spt 协作：粒度分别是**单元格**与**整页**（见 `collab-codec.ts`）。单元格粒度下
  两人改不同格必然互不覆盖；同格并发按 CRDT 收敛到一个值。spt 粒度较粗——两人同时改
  **同一页**时后写覆盖先写（该页以 JSON 整体替换），改不同页则互不影响。
  远端模型到达时会**清空本地撤销栈**（快照是旧页内容，撤销会整页回退对方的改动）。
- spt 只读协作（viewer 票据）：写入口在 ctx 边界统一封锁（`slide-readonly.ts` 列出全部
  会改模型的 ctx 方法并替换为 no-op），因此指针拖拽 / 文本编辑 / 样式 / 结构 / 工具栏
  都改不动；选区与快捷键（Ctrl+A / Esc）保留。
- sxl 合并区语义：只有锚点存值（导入时会清掉被覆盖格的值），选区含合并区时禁止排序，
  含合并单元格的表格不允许行列增删（会留下悬空 rowspan/colspan）。
- sxl 隐藏行列的语义是**尺寸 0**（不引入 hidden 字段）：`colWidths[c] = 0` / `rowHeights[r] = 0`，
  导出 xlsx 写 `hidden`、导入读 `hidden`（Excel 同口径）。代价是"取消隐藏恢复的是默认尺寸"，
  隐藏前的自定义尺寸不保留；隐藏列点不到，需选中含它的区间再「取消隐藏列」
  （或直接拖动其边界把它拖出来）。
- swd 表格列宽存在节点 attr `colWidths`（px 数组，null = 等宽）：导入读 `w:tblGrid`、
  导出写 `w:tblGrid` + `w:tblLayout type="fixed"` + 每格 `w:tcW`。渲染受
  `table-layout: fixed; width: 100%` 约束，各列按这个数组的**比例**分配宽度
  （与 Word 的绝对宽度略有差异，但相对列宽一致）。**拖拽列边界可调列宽**（`col-resize` 光标，
  只动相邻两列、两列之和不变）：拖动期间只改 `<colgroup>` 的 style 做预览，松手才发一次事务，
  因此一次拖动 = 一步撤销；表格含合并单元格时用一行无合并的行当几何基准，整表都合并则不支持拖拽。
  异常列宽可用表格菜单的「均分各列」清回等宽。
- 协作编辑的协议细节与已知陷阱见 [testing/collab.md](../testing/collab.md)。
