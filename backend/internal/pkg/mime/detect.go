// Package mime 基于文件头 magic number 探测 MIME 类型,不依赖文件扩展名。
// 支持常见图片、音视频、文档、压缩包等格式。
package mime

import (
	"bytes"
	"errors"
	"io"
)

// 预定义错误。
var (
	// ErrInsufficientData 输入数据不足以判断类型。
	ErrInsufficientData = errors.New("mime: insufficient data for detection")
)

// 默认 MIME 类型(无法识别时使用)。
const (
	DefaultMIME = "application/octet-stream"

	// detectHeaderSize 读取文件头部最大字节数,覆盖所有已知 magic number。
	detectHeaderSize = 512
)

// magicNumber 定义一条 magic number 匹配规则。
type magicNumber struct {
	offset int    // 偏移量(从文件头开始的字节数)
	bytes  []byte // 期望的字节序列
	mime   string // 匹配成功时返回的 MIME 类型
}

// magicNumbers 按优先级排列的 magic number 规则列表。
// RIFF 格式(WAV/AVI/WEBP)在 Detect 中单独处理,不在此列表中。
var magicNumbers = []magicNumber{
	// ---- 图片 ----
	{0, []byte{0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A}, "image/png"},
	{0, []byte{0xFF, 0xD8, 0xFF}, "image/jpeg"},
	{0, []byte{'G', 'I', 'F', '8', '7', 'a'}, "image/gif"},
	{0, []byte{'G', 'I', 'F', '8', '9', 'a'}, "image/gif"},
	{0, []byte{'B', 'M'}, "image/bmp"},
	{0, []byte{0x00, 0x00, 0x01, 0x00}, "image/x-icon"},
	{0, []byte{0x00, 0x00, 0x02, 0x00}, "image/x-icon"},
	{0, []byte{0x49, 0x49, 0x2A, 0x00}, "image/tiff"},
	{0, []byte{0x4D, 0x4D, 0x00, 0x2A}, "image/tiff"},

	// ---- 文档 ----
	{0, []byte{'%', 'P', 'D', 'F'}, "application/pdf"},
	{0, []byte{0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1}, "application/msword"}, // OLE2: doc/xls/ppt

	// ---- 压缩包 ----
	{0, []byte{0x37, 0x7A, 0xBC, 0xAF, 0x27, 0x1C}, "application/x-7z-compressed"},
	{0, []byte{'R', 'a', 'r', '!', 0x1A, 0x07}, "application/x-rar-compressed"},
	{0, []byte{0x1F, 0x8B}, "application/gzip"},
	{0, []byte{'P', 'K', 0x03, 0x04}, "application/zip"},
	{0, []byte{'P', 'K', 0x05, 0x06}, "application/zip"}, // 空 zip
	{0, []byte{'P', 'K', 0x07, 0x08}, "application/zip"}, // spanned zip

	// ---- 音频 ----
	{0, []byte{'I', 'D', '3'}, "audio/mpeg"}, // MP3 with ID3 tag
	{0, []byte{0xFF, 0xFB}, "audio/mpeg"},    // MP3 frame sync
	{0, []byte{0xFF, 0xF3}, "audio/mpeg"},    // MP3 layer 3
	{0, []byte{0xFF, 0xF2}, "audio/mpeg"},    // MP3 layer 2
	{0, []byte{'f', 'L', 'a', 'C'}, "audio/flac"},
	{0, []byte{'O', 'g', 'g', 'S'}, "audio/ogg"},

	// ---- 视频 ----
	{4, []byte{'f', 't', 'y', 'p'}, "video/mp4"},      // MP4: offset 4 处为 "ftyp"
	{0, []byte{0x1A, 0x45, 0xDF, 0xA3}, "video/webm"}, // WebM/Matroska
}

// riffSubTypes 定义 RIFF 格式的子类型(通过 offset 8 处的 4 字节区分)。
var riffSubTypes = map[string]string{
	"WAVE": "audio/wav",
	"AVI ": "video/x-msvideo",
	"WEBP": "image/webp",
}

// Detect 基于文件头 magic number 探测 MIME 类型。
// data 应至少包含文件头部若干字节(建议 >= 512 字节,见 detectHeaderSize)。
// 无法识别时返回 DefaultMIME("application/octet-stream")。
func Detect(data []byte) string {
	// ---- RIFF 子类型精确匹配(WAVE / AVI / WEBP) ----
	if len(data) >= 12 && bytes.Equal(data[0:4], []byte{'R', 'I', 'F', 'F'}) {
		if mime, ok := riffSubTypes[string(data[8:12])]; ok {
			return mime
		}
		// RIFF 但子类型未知
		return DefaultMIME
	}

	// ---- 按规则列表匹配 ----
	for _, mn := range magicNumbers {
		if matchMagic(data, mn) {
			return mn.mime
		}
	}

	// ---- SVG / XML 检测 ----
	if mime := detectXML(data); mime != "" {
		return mime
	}

	// ---- JSON 检测 ----
	if mime := detectJSON(data); mime != "" {
		return mime
	}

	// ---- 纯文本检测 ----
	if isText(data) {
		return "text/plain; charset=utf-8"
	}

	return DefaultMIME
}

// matchMagic 检查 data 是否在指定 offset 处匹配 magic number。
func matchMagic(data []byte, mn magicNumber) bool {
	if len(data) < mn.offset+len(mn.bytes) {
		return false
	}
	return bytes.Equal(data[mn.offset:mn.offset+len(mn.bytes)], mn.bytes)
}

// detectXML 检测 XML / SVG 文件。
func detectXML(data []byte) string {
	trimmed := bytes.TrimLeft(data, " \t\r\n")
	if bytes.HasPrefix(trimmed, []byte("<?xml")) {
		// 进一步检测 SVG
		end := len(data)
		if end > 512 {
			end = 512
		}
		if bytes.Contains(data[:end], []byte("<svg")) {
			return "image/svg+xml"
		}
		return "application/xml"
	}
	if bytes.HasPrefix(trimmed, []byte("<svg")) {
		return "image/svg+xml"
	}
	return ""
}

// detectJSON 检测 JSON 文件(以 { 或 [ 开头)。
func detectJSON(data []byte) string {
	trimmed := bytes.TrimLeft(data, " \t\r\n")
	if len(trimmed) == 0 {
		return ""
	}
	if trimmed[0] == '{' || trimmed[0] == '[' {
		return "application/json"
	}
	return ""
}

// isText 检测数据是否为可打印文本(UTF-8 / ASCII)。
// 通过检查是否存在 NULL 字节和是否大部分为可打印字符来判断。
func isText(data []byte) bool {
	if len(data) == 0 {
		return false
	}
	// 存在 NULL 字节,通常为二进制
	if bytes.IndexByte(data, 0) >= 0 {
		return false
	}
	// 统计可打印字符比例
	printable := 0
	for _, b := range data {
		if b == '\n' || b == '\r' || b == '\t' || (b >= 0x20 && b < 0x7F) || b >= 0x80 {
			printable++
		}
	}
	// 90% 以上可打印则认为是文本
	return printable*100 >= len(data)*90
}

// DetectReader 从 io.ReadSeeker 读取头部数据并探测 MIME 类型。
// 读取后会 Seek 回起始位置,不影响后续读取。
func DetectReader(r io.ReadSeeker) (string, error) {
	header := make([]byte, detectHeaderSize)
	n, err := io.ReadFull(r, header)
	if err != nil && !errors.Is(err, io.ErrUnexpectedEOF) && !errors.Is(err, io.EOF) {
		return "", err
	}
	if n == 0 {
		return "", ErrInsufficientData
	}

	// Seek 回起始位置
	if _, err := r.Seek(0, io.SeekStart); err != nil {
		return "", err
	}

	return Detect(header[:n]), nil
}
