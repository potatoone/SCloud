# 协作测试（协议级多用户）

swd / sxl / spt 三种自研格式的在线协作测试台。**不打浏览器**：用真实的
`y-websocket` 客户端连 office 服务、真实票据走主后端，在 Node 里断言同步内容、
席位、拒写与保存冲突。确定性强、可重复执行（本套件连续多轮全绿，约 12s；用例数随文件增长，以 `frontend/tests/collab/` 现状为准）。

## 运行

```bash
# 前置：后端 :8080 与 office :8200 已启动（start.bat，且已配置 SCLOUD_OFFICE_SECRET）
cd frontend
npx vitest run --config vitest.collab.config.ts
```

配套的编解码单测（`codec.test.ts`）**不需要服务端**，可单独跑：

```bash
cd frontend && npx vitest run --config vitest.collab.config.ts tests/collab/codec.test.ts
```

## 测试账号

需要三个账号：`collab_a` / `collab_b`（协作双方）与 `collab_c`（**必须是普通用户**）。

```bash
cd backend
.\bin\scloud.exe create-admin --username collab_a --password CollabTest1A
.\bin\scloud.exe create-admin --username collab_b --password CollabTest2B
.\bin\scloud.exe create-admin --username collab_c --password CollabTest3C
# collab_c 必须降级为普通用户：permission_service.go 的 Check 对 admin 直接放行(绕过全部 ACL)，
# 管理员之间协作测不出 403 / viewer 场景
curl -X PATCH .../api/v1/admin/users/<collab_c 的 id> -d '{"role":"user"}'
```

地址与账号可用环境变量覆盖：`SCLOUD_API_PREFIX`（**含 `/api/v1` 全前缀**；`SCLOUD_API_BASE` 是 API E2E harness 用的基址，两者语义不同、不可互换）、`SCLOUD_OFFICE_HEALTH`、
`SCLOUD_TEST_USER_A/B/C` 与 `SCLOUD_TEST_PASS_A/B/C`。

## 覆盖范围

| 分组 | 用例 | 断言要点 |
|---|---|---|
| 票据 | 6 | 三格式可签发（ws 地址带 `/collab`）；`.txt` / 目录拒绝；无授权非管理员 403；篡改签名拒连；跨房间重放拒连；只读授权 → `viewer`，授写后 → `editor` |
| 实时同步 | 7 | **swd** 正文 XmlFragment 双向追加；**sxl** 改不同格互不覆盖、公式原文不破、两端并发合并、新增工作表；**spt** 改不同页互不覆盖、图片资产二进制随 Y.Map 同步、加页/删页后页序一致 |
| 席位与只读 | 3 | 席位满拒连 **4003**；viewer 不占席且其写入被服务端丢弃（在场 editor + 事后新加入 editor 双重复核）；三客户端并发收敛 |
| 断线重连 | 1 | B 掉线期间 A 的改动在 B 重连后送达 |
| 播种 | 2 | 后加入者采用房间态（工作表不翻倍）；`meta.seeded` 两端一致 |
| 播种仲裁（K23） | 4 | **并发申请恰好一个 granted / 一个 denied**（不再是"碰巧没撞上"）；只有赢家播种、另一端收到且仅一份；租约期内第三个客户端拿不到权；播种者断开后租约立即释放；**viewer 拿不到播种权**；**租约 TTL 到期自动释放**（默认 skip，见下）（`seed-arbitration.test.ts`） |
| 保存管线 | 3 | 打包容器回写并下载校验；乐观锁冲突 **3005** 与刷新基准后重试；无写权限者不能覆盖 |
| 编解码单测 | 16 | 往返保真、单元格/按页合并粒度、同格并发收敛、差分最小化、增删结构自洽 |

## 本套件发现过的真实缺陷

| 缺陷 | 位置 | 症状 |
|---|---|---|
| `isCollabExt` 未归一化前导点 | `backend/internal/http/handler/office_handler.go` | 上传时 `ext` 存为 `.swd/.sxl/.spt`（`path.Ext` 带点），白名单按不带点比较 → **三种格式的协作票据永远签不出来**，前端静默回退单机，且无任何错误日志 |
| 服务端未补发 syncStep2 | `office/src/room.ts` | 客户端只在收到 step2 时才置 `synced`；房间在快照回填完成前丢弃客户端 step1，只补发 step1 → 客户端永远等不到 step2 → 4s 超时后回退单机。配置 `SCLOUD_OFFICE_BACKEND`（`start.bat` 默认注入）时为常态 |

## 写这类用例的两个陷阱

1. **必须 `disableBc: true`**：y-websocket 默认启用 `lib0/broadcastchannel`，
   在 Node 里退化为**进程内**通道 —— 同一进程的两个客户端会绕过服务端直接互同步。
   不禁用则测的不是服务端（曾因此误判"viewer 写入泄漏"）。
2. **文件名要带运行标识**：房间在最后一人断开后仍保留约 30s 且跨进程不消失，
   固定文件名会让上一轮的房间状态污染下一轮断言。

## 在 CI 里跑

`.github/workflows/ci.yml` 的 `collab` job 会**真的**起一套栈：postgres + redis 走
service container，本地编译 backend 并 `migrate up`，起 office，再跑 `pnpm test:collab`。
它是全仓唯一跑真实协议的门禁（票据签发、viewer 拒写、席位仲裁、快照回填、播种仲裁 K23），
抓到过的缺陷（`isCollabExt` 未归一化、服务端未补发 syncStep2）都是单测与 tsc 测不出来的。

编排上几个**不写就必挂**的点：

| 项 | 为什么 |
|---|---|
| 后端与 office 共用 `SCLOUD_OFFICE_SECRET` | 票据是后端签发、office 校验的，密钥不同 → 全员 401，症状却像"连接失败" |
| `collab_c` 必须降级为普通用户 | permission 层对 admin 全放行，管理员之间协作测不出 403 / viewer |
| `SCLOUD_OFFICE_MAX_UPGRADES_PER_MIN` 调高（CI 用 2000） | 整套用例一分钟内开的 WS 数超过默认 120 → 随机的 `close code=-1`，极易被误读成产品缺陷 |
| `VITE_DIRECT_API_URL` | `swd-poison` import 的是**生产** `startCollab`，靠它让 `client.ts` 走绝对地址，否则 node 里加载期访问 `window` 直接崩 |
| 关掉 `INDEXER/SCANNER/STATS` | CI 里没有 Meilisearch 与独立 daemon |

三条用例的"跳过"语义是刻意的：

- `loop-edit.test.ts` 未设 `SCLOUD_TEST_TARGET_PATH` 时 `describe.skipIf` —— 它是**人在场**
  的交互式用例（连一个已存在、已共享的文件），缺目标就该 skip 而不是抛错，否则一条需要
  人工准备的用例会让整个套件变红、淹没真正的回归信号。
- `seed-arbitration.test.ts` 的"租约 TTL 到期自动释放"未设 `SCLOUD_TEST_SEED_TTL=1` 时
  `it.runIf` 跳过 —— 它要**实等 31s**（租约 TTL 30s），每次跑都付这个代价不值当。
  它守的是 K23 最毒的一条性质：拿到权的一端若崩溃/卡住既不断开也不播种，租约不会自己
  消失 → 后续所有人一律被拒 → 房间永远空着。排查"房间空了"类问题时务必开它跑一次：
  ```
  SCLOUD_TEST_SEED_TTL=1 npx vitest run --config vitest.collab.config.ts tests/collab/seed-arbitration.test.ts
  ```
- 生产代码里两处 `typeof window/document === 'undefined'` 守卫（`core/store.ts` 的
  `installFlushListeners`、`components/md.ts` 的模块级 DOM 补做）也是为此加的：
  没有 DOM 时那些副作用本就无事可做，不该让"import 生产模块"直接 ReferenceError。

**一次性探针不进 CI**：作者本地 `_e2e/` 目录下的按轮次验证脚本（round3–round9）硬编码了
本地账号与口令，起栈脚本依赖 `local-dev/runtime/pgsql`、`local-dev/runtime/redis` 等 Windows 路径，
目录里还混着 `.log`/`.png` 产物，因此整体不入库（`.gitignore` 覆盖）。要变成门禁得先把稳定用例迁到
`frontend/tests/e2e/` 并用接口建号（而不是依赖预置的本地账号）。
