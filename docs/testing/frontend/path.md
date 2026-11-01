# lib/path.ts — 路径处理

> 源文件：`frontend/src/lib/path.ts`  
> 优先级：**P0**  
> 测试框架：Vitest + jsdom

---

## path.test.ts

| 用例编号 | 测试函数 | 描述 | 输入 | 预期输出 |
|---|---|---|---|---|
| FP-001 | `normalizePath("/")` | 根路径不变 | "/" | "/" |
| FP-002 | `normalizePath("")` | 空字符串 | "" | "/" |
| FP-003 | `normalizePath("docs")` | 相对路径补前缀 | "docs" | "/docs" |
| FP-004 | `normalizePath("/docs/")` | 去尾部斜杠 | "/docs/" | "/docs" |
| FP-005 | `normalizePath("/docs//file")` | 多余斜杠 | "/docs//file" | "/docs/file" |
| FP-006 | `normalizePath("/docs/../file")` | `..` 回退 | "/docs/../file" | "/file" |
| FP-007 | `normalizePath("/docs/./file")` | `.` 忽略 | "/docs/./file" | "/docs/file" |
| FP-008 | `normalizePath("/a/b/../../../")` | 多层回退不超根 | "/a/b/../../../" | "/" |
| FP-009 | `joinPath("/docs", "sub", "f.txt")` | 多段拼接 | 3 段 | "/docs/sub/f.txt" |
| FP-010 | `dirname("/docs/file.txt")` | 父目录 | "/docs/file.txt" | "/docs" |
| FP-011 | `dirname("/")` | 根的父目录 | "/" | "/" |
| FP-012 | `basename("/docs/file.txt")` | 文件名 | "/docs/file.txt" | "file.txt" |
| FP-013 | `basename("/")` | 根 basename | "/" | "" |
| FP-014 | `extname("/docs/file.TXT")` | 扩展名转小写 | "/docs/file.TXT" | "txt" |
| FP-015 | `extname("/docs/file")` | 无扩展名 | "/docs/file" | "" |
| FP-016 | `extname("/docs/.hidden")` | 隐藏文件无扩展 | "/docs/.hidden" | "" |
| FP-017 | `isSubPath("/docs", "/docs/sub/file")` | 子路径 | parent="/docs", child="/docs/sub/file" | true |
| FP-018 | `isSubPath("/docs", "/docs")` | 相等路径 | parent="/docs", child="/docs" | true |
| FP-019 | `isSubPath("/docs", "/docs2")` | 前缀不匹配 | parent="/docs", child="/docs2" | false |
| FP-020 | `isSubPath("/", "/anything")` | 根是所有路径的父 | parent="/", child="/anything" | true |
| FP-021 | `pathToSegments("/docs/file")` | 路径转段 | "/docs/file" | ["docs", "file"] |
| FP-022 | `pathToSegments("/")` | 根转空数组 | "/" | [] |
| FP-023 | `paramsToPath(["docs", "f.txt"])` | 段转路径 | ["docs", "f.txt"] | "/docs/f.txt" |
| FP-024 | `paramsToPath([])` | 空段转根 | [] | "/" |
