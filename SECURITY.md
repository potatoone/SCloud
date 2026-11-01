# 安全政策

## 支持的版本

仅最新 minor 版本接收安全修复：

| 版本 | 状态 |
|---|---|
| 2.0.x | 安全修复 |
| < 2.0 | 不再支持，请升级 |

## 私密上报漏洞

**请不要通过 public Issue / Discussion 提交安全漏洞。**

推荐渠道（按优先级）：

1. **GitHub 私密漏洞上报**：仓库页 `Security → Report a vulnerability`（仅维护者可见）。
2. **邮件**：`apotato@foxmail.com`。

我们承诺：

- 48 小时内确认收到并初步分级；
- 7 天内给出评估结论与修复计划（复杂问题会同步进度）；
- 修复发布后，在 [docs/CHANGELOG.md](docs/CHANGELOG.md) 致谢（需先征得上报者同意，可选择匿名）。

## 上报内容

为便于复现与定级，请附上：

- 受影响版本与部署方式（`start.bat` / Docker / 手动构建，数据库类型）；
- 复现步骤或最小 PoC；
- 影响范围评估（如：越权读取、RCE、信息泄露）；
- 你建议的修复方向（如有）。

**上报日志请脱敏**：不得包含真实 token / 会话 ID / 密码 / DSN / `SCLOUD_STORAGE_MASTER_KEY`。

## 部署方自查清单

- 生产**必须**启用 HTTPS（详见 [docs/getting-started/deployment.md](docs/getting-started/deployment.md) 与 [docs/operations/security.md](docs/operations/security.md)）。
- 所有密钥经 `SCLOUD_*` 环境变量注入；本地实例存放在 `local-dev/secrets/{backend,office}.env`（由 `start.bat` 加载，整个 `local-dev/` 已被 `.gitignore` 覆盖），`keystore.properties` 等同理，**不得**入库或外发。
- 首次启动后及时修改默认管理员口令，按需关闭注册。
- 关注 [docs/operations/known-issues.md](docs/operations/known-issues.md) 中的已知问题与修复状态。

## 安全设计要点

- 认证：JWT + httpOnly cookie refresh 轮转；登录失败统一锁定（含防恶意锁定通道，管理员可解锁）。
- 权限：角色 + 用户组 + 目录级 ACL，就近收窄、默认拒绝。
- 存储：可插拔后端（local / S3 / WebDAV），凭证经主密钥加密；内容寻址去重。
- 日志：敏感字段只记 sha256 指纹，密码 / 密钥 / DSN 不入日志。
