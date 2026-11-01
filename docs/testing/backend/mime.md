# pkg/mime — MIME 类型探测

> 源文件：`internal/pkg/mime/detect.go`  
> 优先级：**P1**

---

## detect_test.go

| 用例编号 | 测试函数 | 描述 | 输入 | 预期输出 |
|---|---|---|---|---|
| MIME-001 | `TestDetect_PNG` | PNG 图片 | `\x89PNG\r\n\x1a\n...` | "image/png" |
| MIME-002 | `TestDetect_JPEG` | JPEG 图片 | `\xFF\xD8\xFF...` | "image/jpeg" |
| MIME-003 | `TestDetect_GIF87` | GIF87a | `GIF87a...` | "image/gif" |
| MIME-004 | `TestDetect_GIF89` | GIF89a | `GIF89a...` | "image/gif" |
| MIME-005 | `TestDetect_BMP` | BMP 图片 | `BM...` | "image/bmp" |
| MIME-006 | `TestDetect_PDF` | PDF 文档 | `%PDF-1.4...` | "application/pdf" |
| MIME-007 | `TestDetect_ZIP` | ZIP 压缩包 | `PK\x03\x04...` | "application/zip" |
| MIME-008 | `TestDetect_GZIP` | GZIP 压缩包 | `\x1F\x8B...` | "application/gzip" |
| MIME-009 | `TestDetect_RAR` | RAR 压缩包 | `Rar!\x1A\x07...` | "application/x-rar-compressed" |
| MIME-010 | `TestDetect_7Z` | 7Z 压缩包 | `\x37\x7A\xBC\xAF\x27\x1C...` | "application/x-7z-compressed" |
| MIME-011 | `TestDetect_MP3_ID3` | MP3 (ID3 tag) | `ID3...` | "audio/mpeg" |
| MIME-012 | `TestDetect_FLAC` | FLAC 音频 | `fLaC...` | "audio/flac" |
| MIME-013 | `TestDetect_OGG` | OGG 音频 | `OggS...` | "audio/ogg" |
| MIME-014 | `TestDetect_MP4` | MP4 视频 | `\x00\x00\x00\x20ftyp...` | "video/mp4" |
| MIME-015 | `TestDetect_WebM` | WebM 视频 | `\x1A\x45\xDF\xA3...` | "video/webm" |
| MIME-016 | `TestDetect_WAV` | WAV 音频 (RIFF) | `RIFF....WAVE` | "audio/wav" |
| MIME-017 | `TestDetect_WEBP` | WEBP 图片 (RIFF) | `RIFF....WEBP` | "image/webp" |
| MIME-018 | `TestDetect_AVI` | AVI 视频 (RIFF) | `RIFF....AVI ` | "video/x-msvideo" |
| MIME-019 | `TestDetect_SVG` | SVG 图片 | `<?xml...<svg...` | "image/svg+xml" |
| MIME-020 | `TestDetect_XML` | XML 文档 | `<?xml version="1.0"...` | "application/xml" |
| MIME-021 | `TestDetect_JSON` | JSON 数据 | `{"key":"value"}` | "application/json" |
| MIME-022 | `TestDetect_PlainText` | 纯文本 | `Hello, World!` | "text/plain; charset=utf-8" |
| MIME-023 | `TestDetect_Unknown` | 未知二进制 | 随机二进制字节 | "application/octet-stream" |
| MIME-024 | `TestDetect_Empty` | 空数据 | [] | "application/octet-stream" |
| MIME-025 | `TestDetectReader_SeekBack` | DetectReader 不影响后续读取 | bytes.Reader | Seek 回 0，后续可正常读 |
| MIME-026 | `TestIsText_BinaryWithNull` | 含 NULL 字节的二进制 | 含 0x00 的字节 | isText 返回 false |
| MIME-027 | `TestIsText_UTF8` | UTF-8 文本 | 含多字节 UTF-8 字符 | isText 返回 true |
