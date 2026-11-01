# service/auth_service — 认证服务

> 源文件：`internal/service/auth_service.go`  
> 优先级：**P0（安全关键）**  
> Mock 策略：真实 sqlite（内存）+ 真实 Redis 可选；不依赖外部服务。

> **说明**：本清单早期是设计稿，函数名已按测试代码实际重写。`refresh` 与 `logout` **目前没有单测**（见文末缺口），原清单中的 `TestRefreshToken_Valid` / `TestLogout` 并不存在。

---

## auth_service_test.go

| 用例编号 | 测试函数 | 描述 | 预期 |
|---|---|---|---|
| AUTH-001 | `TestGenerateAccessToken_Claims` | access token 签发包含正确 Claims | 可解析，UserID/Role 正确 |
| AUTH-002 | `TestVerifyAccessToken_Valid` | 有效 token 解析 | Claims 正确 |
| AUTH-003 | `TestVerifyAccessToken_Expired` | 过期 token | 返回错误 |
| AUTH-004 | `TestVerifyAccessToken_InvalidSignature` | 不同密钥签发 | 返回错误 |
| AUTH-005 | `TestHashPassword_Verify` | bcrypt 哈希与校验 | 校验通过 |
| AUTH-006 | `TestVerifyPassword_WrongPassword` | 错误密码 | 校验失败 |
| AUTH-007 | `TestLogin_Success_PasswordCheck` | 正常登录 | 返回 token 对，无 error |
| AUTH-008 | `TestLogin_UserNotFound` | 用户不存在 | 统一"用户名或密码错误" |
| AUTH-009 | `TestLogin_WrongPassword` | 密码错误 | 返回错误并累加失败计数 |
| AUTH-010 | `TestLogin_DisabledUser` | 账号禁用 | 拒绝 |
| AUTH-011 | `TestRegister_PasswordStrengthAndCreate` | 注册：强度校验 + 建号 | 用户创建，密码已哈希 |
| AUTH-012 | `TestRegister_DuplicateUsername` | 用户名重复 | 返回错误 |
| AUTH-013 | `TestRegister_Disabled` | 注册关闭 | 拒绝 |
| AUTH-014 | `TestUnlockOnCorrectPassword_DefaultOff` | 锁定期间正确密码默认不放行 | 仍被锁定 |
| AUTH-015 | `TestLoginLockKeyNormalized` | 锁定键归一化（大小写/IP 格式） | 同一键命中 |
| AUTH-016 | `TestRevokeUserAccessTokens_SameSecondNotRejected` | 吊销与签发同秒 | 不被误判为过期 |
| AUTH-017 | `TestAllowPasswordResetSend_Throttle` | 重置验证码发送节流 | 超频拒绝 |
| AUTH-018 | `TestLoginIPFailureDecay_AndAttemptCap` | per-IP 失败计数衰减 1 次 + 每小时上限 | 衰减与封顶均正确 |
| AUTH-019 | `TestGenerateAppPassword` | 生成应用密码 | 返回明文，DB 存 bcrypt |
| AUTH-020 | `TestValidateAppPassword` | 校验应用密码 | 成功；撤销后失败 |
| AUTH-021 | `TestValidatePasswordStrength` | 密码强度矩阵 | ≥8 位含大小写数字 |
| AUTH-022 | `TestGenerateRandomToken` | 随机 token 生成 | 长度/字符集正确 |

---

## 未覆盖（缺口）

- **refresh 轮转**：`Refresh`（含 30s 宽限别名链 ≤4 跳、IP/UA 指纹一致、重放 3 次吊销）无单测。
- **logout**：会话删除与 cookie 清理无单测。
- OAuth 登录/绑定/解绑链路无单测（state 校验、identity 冲突）。

改动这几条路径时请以手工回归 + `docs/testing/collab.md` 的端到端脚本兜底。
