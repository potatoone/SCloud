# SCloud Office 协作服务

自研 office（swd / sxl / spt）的**协作编辑后端**：Yjs 协作房间、协作票据验证、编辑席位仲裁、房间快照持久化。独立于主后端（Go）运行的**可选组件**——未配置共享密钥时不启动，前端自动回退单机编辑。

## 运行

```bash
# 依赖（首次）
npm install

# 启动（:8200；SCLOUD_OFFICE_SECRET 必填，缺失即退出）
npm start          # 已内置 --env-file-if-exists=../local-dev/secrets/office.env

# 或显式给环境变量（优先级高于 env 文件里同名项）
SCLOUD_OFFICE_SECRET=<与主后端一致的密钥> npx tsx src/main.ts

# 可选：启用房间快照持久化（SCLOUD_OFFICE_BACKEND 指向主后端）
SCLOUD_OFFICE_BACKEND=http://localhost:8080 SCLOUD_OFFICE_SECRET=<密钥> npx tsx src/main.ts
```

`npm start` / `npm run dev` 会自动加载 `local-dev/secrets/office.env`（**文件不存在时仅告警、不中断**），因此本地无需手工 export；进程环境变量里已有的同名变量优先于文件里的值。`start.bat` 另有一套路径：它先加载 `local-dev/secrets/backend.env`，子窗口继承后 office 也能拿到同样的密钥。完整配置项见 [docs/features/office-suite.md](../docs/features/office-suite.md)。

安全相关的可选环境变量（均有安全默认值，一般无需设置）：

| 变量 | 默认 | 作用 |
|---|---|---|
| `SCLOUD_OFFICE_MAX_ROOMS` | 200 | 房间数上限，超限只拒新房间（路径由客户端提供，无上限可被枚举撑爆内存） |
| `SCLOUD_OFFICE_TICKET_MAX_USES` | 5 | 同一票据 `jti` 有效期内可用次数（1 = 严格一次性；留余量是为覆盖"重连早于续票"的竞态） |
| `SCLOUD_OFFICE_MAX_UPGRADES_PER_MIN` | 120 | 每来源 IP 每分钟握手上限（超限 429） |
| `SCLOUD_OFFICE_TRUST_PROXY` | 0 | 置 1 才采用 `X-Forwarded-For` 最右一跳作为限流来源（反向代理后部署时启用；直连时信任 XFF 会让限流可绕过） |
| `SCLOUD_OFFICE_REVOKE_POLL_MS` | 5000 | 权限撤销轮询间隔（轮询主后端 `/internal/office/revocations`，命中后 4403 断连） |

## 结构

| 文件 | 职责 |
|---|---|
| `src/main.ts` | HTTP + WS 入口：`GET /health`、`WS /collab/<path>?ticket=…`（upgrade 分发） |
| `src/room.ts` | 协作房间：Y.Doc（正文 + 图片资产）、sync/awareness 中继、席位仲裁与生命周期；**不解析文档格式**（swd ↔ Y.Doc 与持久化都在客户端），因此不引用任何前端代码 |
| `src/snapshot.ts` | 房间快照持久化：销毁时写 `encodeStateAsUpdate` 压缩快照到主后端、重建时拉取回填（未配置后端时退化为纯内存） |
| `src/revoke.ts` | 权限撤销：定时拉取撤销标记，命中后以 close code 4403 关闭对应用户连接并拒绝重连 |
| `src/ticket.ts` | 协作票据本地验证（HMAC-SHA256、房间绑定、过期、jti 重放计数） |
| `src/config.ts` | 环境变量（密钥必填、监听端口、可选主后端地址、撤销轮询间隔） |

> 历史：早期版本有 `src/backend.ts`（回调主后端拉取 / 回写容器）。保存改由**客户端直写主后端**
> 后本服务与主后端不再有"内容读写"交互；现存的 HTTP 交互为**房间快照的存取**
> （`/internal/office/snapshot`，X-Office-Secret 鉴权）与**权限撤销轮询**
> （`/internal/office/revocations`）。

## 集成关系

```
前端(doc-editor) ──POST /files/collab-session──> 主后端(Go) ──签发 HMAC 票据（含角色 / 席位）
前端 ──WS /collab/<path>?ticket──> 本服务（纯 Y.Doc 中继）
前端 ──PUT /files/binary──> 主后端（保存，客户端直写）
本服务 ──PUT/GET /internal/office/snapshot──> 主后端（房间销毁写快照 / 重建回填，可选）
本服务 ──GET /internal/office/revocations──> 主后端（每 5s 轮询权限撤销标记）
```

设计、安全模型与已知注意点：[docs/features/office-suite.md](../docs/features/office-suite.md)。

## 测试

多用户协作测试台在 `frontend/tests/collab/`（协议级，不打浏览器）：真实 y-websocket
客户端 + 真实票据，覆盖票据校验、同步、席位 4003、viewer 拒写、断线重连、播种、
快照回填与保存冲突。

```bash
# 需先起后端 :8080 与本服务 :8200
cd ../frontend && pnpm run test:collab
```

细节（账号准备、覆盖范围、已发现的缺陷）见 [docs/testing/collab.md](../docs/testing/collab.md)。
