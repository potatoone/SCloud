# pkg/path — 路径规范化与安全拼接

> 源文件：`internal/pkg/path/normalize.go`  
> 优先级：**P0（安全关键）**

---

## normalize_test.go

| 用例编号 | 测试函数 | 描述 | 输入 | 预期输出 |
|---|---|---|---|---|
| PATH-001 | `TestNormalize_RootPath` | 根路径 | "/" | "/" |
| PATH-002 | `TestNormalize_RelativeToAbsolute` | 相对路径转绝对 | "docs/report.pdf" | "/docs/report.pdf" |
| PATH-003 | `TestNormalize_BackslashToSlash` | 反斜杠统一 | "\\docs\\file.txt" | "/docs/file.txt" |
| PATH-004 | `TestNormalize_DoubleSlashes` | 多余斜杠 | "//docs///file.txt" | "/docs/file.txt" |
| PATH-005 | `TestNormalize_DotSegments` | `.` 段消除 | "/docs/./file.txt" | "/docs/file.txt" |
| PATH-006 | `TestNormalize_DoubleDotTraversal` | `..` 不穿越到根之上 | "/docs/../file.txt" | "/file.txt" |
| PATH-007 | `TestNormalize_TrailingSlash` | 去尾部斜杠 | "/docs/" | "/docs" |
| PATH-008 | `TestNormalize_EmptyString` | 空字符串 | "" | "/" |
| PATH-009 | `TestJoin_MultipleSegments` | 多段拼接 | Join("/docs", "sub", "file.txt") | "/docs/sub/file.txt" |
| PATH-010 | `TestDir_ParentDirectory` | 父目录 | "/docs/sub/file.txt" | "/docs/sub" |
| PATH-011 | `TestDir_RootParent` | 根的父目录 | "/" | "/" |
| PATH-012 | `TestBase_Filename` | 文件名提取 | "/docs/file.txt" | "file.txt" |
| PATH-013 | `TestExt_Extension` | 扩展名提取 | "/docs/file.txt" | ".txt" |
| PATH-014 | `TestSafeJoin_NormalTarget` | 正常拼接 | base="/data", target="sub/file.txt" | "/data/sub/file.txt", nil |
| PATH-015 | `TestSafeZipSlip_DotDot` | 目录穿越攻击 | base="/data", target="../../../etc/passwd" | "", `ErrPathTraversal` |
| PATH-016 | `TestSafeJoin_AbsoluteTarget` | 绝对路径目标 | base="/data", target="/etc/passwd" | "", `ErrPathTraversal` |
| PATH-017 | `TestSafeJoin_TargetEqualsBase` | 目标等于 base | base="/data", target="" | "/data", nil |
| PATH-018 | `TestIsWithin_InsideBase` | 路径在 base 内 | base="/data", target="/data/sub/file" | true |
| PATH-019 | `TestIsWithin_OutsideBase` | 路径在 base 外 | base="/data", target="/etc/passwd" | false |
| PATH-020 | `TestIsWithin_PrefixMatch` | 前缀匹配边界 | base="/app", target="/application/file" | false（不匹配） |

## validate_name_test.go

> 源文件：`internal/pkg/path/validate_name.go`。这是**全仓唯一的名称校验入口**（上传/Mkdir/Rename 共用），
> 此前三份各自为政的校验漏掉了 NUL 与控制字符。

| 用例编号 | 测试函数 | 描述 | 预期 |
|---|---|---|---|
| PATH-021 | `TestValidateName` | 合法名/非法名矩阵 | 拒绝 `/`、`\`、`.`、`..`、空串、NUL、控制字符、超长 |
| PATH-022 | `TestValidateName_NoSilentRewrite` | 不做静默改写 | 非法名返回空串而不是"修正后可用" |
