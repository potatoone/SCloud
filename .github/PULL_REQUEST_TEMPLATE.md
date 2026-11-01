# Pull Request

## 变更类型

- [ ] `feat` 新功能
- [ ] `fix` 缺陷修复
- [ ] `docs` 文档
- [ ] `refactor` 重构（不改变外部行为）
- [ ] `test` 测试
- [ ] `chore` 构建 / 依赖 / 杂项

## 关联 Issue

Closes #（issue 编号；无关联 issue 请说明动机）

## 变更说明

（做了什么、为什么；涉及接口 / 配置 / 行为变化时列出契约差异）

## 自检清单

> 与 CI 门禁一致（见 `.github/workflows/ci.yml`），请按改动范围勾选：

- [ ] 后端：`gofmt -l .` / `go build ./...` / `go vet ./...` / `go test ./... -count=1`
- [ ] 前端：`tsc --noEmit` / `vitest run` / `eslint --max-warnings 0`
- [ ] office：`tsc --noEmit`
- [ ] 新增行为已带测试（权限 / 上传 / 认证类改动必须）
- [ ] 接口变更已同步 `docs/api/README.md` 与 `backend/api/openapi.yaml`
- [ ] 配置变更已同步 `defaults.go` → `config.go` → `config.yaml` → `.env.example`（若涉密）→ `docs/getting-started/configuration.md`
- [ ] 行为变化已记录 `docs/CHANGELOG.md`
- [ ] 无密钥 / 凭据 / 本机路径 / 大文件入库；源码保持 UTF-8 无 BOM

## 风险与回滚

（影响面、是否需要迁移 / 重启、出问题时的回滚方式；无风险写"无"）
