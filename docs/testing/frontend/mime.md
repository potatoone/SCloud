# lib/mime.ts — MIME 类型映射

> 源文件：`frontend/src/lib/mime.ts`  
> 优先级：**P1**

---

## mime.test.ts

| 用例编号 | 测试函数 | 描述 | 输入 | 预期输出 |
|---|---|---|---|---|
| FM-001 | `getMimeByExt("txt")` | 文本类型 | "txt" | "text/plain" |
| FM-002 | `getMimeByExt("PNG")` | 大写扩展名 | "PNG" | "image/png" |
| FM-003 | `getMimeByExt("mp4")` | 视频类型 | "mp4" | "video/mp4" |
| FM-004 | `getMimeByExt("unknown")` | 未知扩展名 | "xyz" | "application/octet-stream" |
| FM-005 | `getMimeByExt("")` | 空扩展名 | "" | "application/octet-stream" |
| FM-006 | `getMimeByName("photo.jpg")` | 文件名查 MIME | "photo.jpg" | "image/jpeg" |
| FM-007 | `getMimeByName("archive.tar.gz")` | 双扩展名 | "archive.tar.gz" | "application/gzip" |
| FM-008 | `getMimeByName("noext")` | 无扩展名 | "noext" | "application/octet-stream" |
| FM-009 | `getMimeByName(".hidden")` | 隐藏文件 | ".hidden" | "application/octet-stream" |
| FM-010 | `isImage("image/png")` | 图片判断 | "image/png" | true |
| FM-011 | `isImage("text/plain")` | 非图片 | "text/plain" | false |
| FM-012 | `isVideo("video/mp4")` | 视频判断 | "video/mp4" | true |
| FM-013 | `isAudio("audio/mpeg")` | 音频判断 | "audio/mpeg" | true |
| FM-014 | `isPdf("application/pdf")` | PDF 判断 | "application/pdf" | true |
| FM-015 | `isText("text/plain")` | 文本判断 | "text/plain" | true |
| FM-016 | `isText("application/json")` | JSON 归文本 | "application/json" | true |
| FM-017 | `isArchive("application/zip")` | 压缩包判断 | "application/zip" | true |
| FM-018 | `isPreviewable("image/png")` | 可预览判断 | "image/png" | true |
| FM-019 | `isPreviewable("application/octet-stream")` | 不可预览 | "application/octet-stream" | false |
