# pkg/archive — ZIP 压缩与解压

> 源文件：`internal/pkg/archive/zip.go`  
> 优先级：**P0（安全关键）**  
> Mock 策略：使用 `t.TempDir()` 创建临时文件/目录，测试后自动清理。

---

## zip_test.go

| 用例编号 | 测试函数 | 描述 | 输入 | 预期输出 |
|---|---|---|---|---|
| ZIP-001 | `TestZip_SingleFile` | 压缩单个文件 | 1 个临时文件 | 解压后内容一致 |
| ZIP-002 | `TestZip_Directory` | 压缩目录（递归） | 含子文件的临时目录 | 解压后结构一致 |
| ZIP-003 | `TestZip_MultipleSources` | 多源压缩 | 2 个文件 | 压缩包含 2 个条目 |
| ZIP-004 | `TestZip_EmptySource` | 空源列表 | 无参数 | `ErrEmptySource` |
| ZIP-005 | `TestUnzip_Normal` | 正常解压 | 含 2 文件的 zip | 解压到临时目录，文件内容一致 |
| ZIP-006 | `TestUnzip_NestedDirs` | 嵌套目录解压 | 含子目录的 zip | 目录结构正确创建 |
| ZIP-007 | `TestUnzip_ZipSlip_DotDot` | Zip Slip 攻击（`../`） | 条目名含 `../../etc/passwd` | `ErrZipSlip` |
| ZIP-008 | `TestUnzip_ZipSlip_AbsolutePath` | Zip Slip 攻击（绝对路径） | 条目名 `/etc/passwd` | `ErrZipSlip` |
| ZIP-009 | `TestUnzipReader_FromBytes` | 从字节流解压 | []byte 形式的 zip | 正常解压 |
| ZIP-010 | `TestZip_RoundTrip` | 压缩→解压往返 | 多文件目录 | 所有文件内容一致 |
