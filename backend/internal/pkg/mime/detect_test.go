package mime

import (
	"bytes"
	"testing"
)

// MIME-001: PNG 图片
func TestDetect_PNG(t *testing.T) {
	data := []byte{0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00}
	if got := Detect(data); got != "image/png" {
		t.Errorf("Detect PNG: got %q, want %q", got, "image/png")
	}
}

// MIME-002: JPEG 图片
func TestDetect_JPEG(t *testing.T) {
	data := []byte{0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10}
	if got := Detect(data); got != "image/jpeg" {
		t.Errorf("Detect JPEG: got %q, want %q", got, "image/jpeg")
	}
}

// MIME-003: GIF87a
func TestDetect_GIF87(t *testing.T) {
	data := []byte{'G', 'I', 'F', '8', '7', 'a', 0x00, 0x00}
	if got := Detect(data); got != "image/gif" {
		t.Errorf("Detect GIF87a: got %q, want %q", got, "image/gif")
	}
}

// MIME-004: GIF89a
func TestDetect_GIF89(t *testing.T) {
	data := []byte{'G', 'I', 'F', '8', '9', 'a', 0x00, 0x00}
	if got := Detect(data); got != "image/gif" {
		t.Errorf("Detect GIF89a: got %q, want %q", got, "image/gif")
	}
}

// MIME-005: BMP 图片
func TestDetect_BMP(t *testing.T) {
	data := []byte{'B', 'M', 0x00, 0x00, 0x00, 0x00}
	if got := Detect(data); got != "image/bmp" {
		t.Errorf("Detect BMP: got %q, want %q", got, "image/bmp")
	}
}

// MIME-006: PDF 文档
func TestDetect_PDF(t *testing.T) {
	data := []byte("%PDF-1.4\n")
	if got := Detect(data); got != "application/pdf" {
		t.Errorf("Detect PDF: got %q, want %q", got, "application/pdf")
	}
}

// MIME-007: ZIP 压缩包
func TestDetect_ZIP(t *testing.T) {
	data := []byte{'P', 'K', 0x03, 0x04, 0x00, 0x00, 0x00}
	if got := Detect(data); got != "application/zip" {
		t.Errorf("Detect ZIP: got %q, want %q", got, "application/zip")
	}
}

// MIME-008: GZIP 压缩包
func TestDetect_GZIP(t *testing.T) {
	data := []byte{0x1F, 0x8B, 0x08, 0x00, 0x00, 0x00}
	if got := Detect(data); got != "application/gzip" {
		t.Errorf("Detect GZIP: got %q, want %q", got, "application/gzip")
	}
}

// MIME-009: RAR 压缩包
func TestDetect_RAR(t *testing.T) {
	data := []byte{'R', 'a', 'r', '!', 0x1A, 0x07, 0x00, 0x00}
	if got := Detect(data); got != "application/x-rar-compressed" {
		t.Errorf("Detect RAR: got %q, want %q", got, "application/x-rar-compressed")
	}
}

// MIME-010: 7Z 压缩包
func TestDetect_7Z(t *testing.T) {
	data := []byte{0x37, 0x7A, 0xBC, 0xAF, 0x27, 0x1C, 0x00, 0x00}
	if got := Detect(data); got != "application/x-7z-compressed" {
		t.Errorf("Detect 7Z: got %q, want %q", got, "application/x-7z-compressed")
	}
}

// MIME-011: MP3 (ID3 tag)
func TestDetect_MP3_ID3(t *testing.T) {
	data := []byte{'I', 'D', '3', 0x03, 0x00, 0x00}
	if got := Detect(data); got != "audio/mpeg" {
		t.Errorf("Detect MP3 ID3: got %q, want %q", got, "audio/mpeg")
	}
}

// MIME-012: FLAC 音频
func TestDetect_FLAC(t *testing.T) {
	data := []byte{'f', 'L', 'a', 'C', 0x00, 0x00}
	if got := Detect(data); got != "audio/flac" {
		t.Errorf("Detect FLAC: got %q, want %q", got, "audio/flac")
	}
}

// MIME-013: OGG 音频
func TestDetect_OGG(t *testing.T) {
	data := []byte{'O', 'g', 'g', 'S', 0x00, 0x00}
	if got := Detect(data); got != "audio/ogg" {
		t.Errorf("Detect OGG: got %q, want %q", got, "audio/ogg")
	}
}

// MIME-014: MP4 视频
func TestDetect_MP4(t *testing.T) {
	data := []byte{0x00, 0x00, 0x00, 0x20, 'f', 't', 'y', 'p', 0x00, 0x00}
	if got := Detect(data); got != "video/mp4" {
		t.Errorf("Detect MP4: got %q, want %q", got, "video/mp4")
	}
}

// MIME-015: WebM 视频
func TestDetect_WebM(t *testing.T) {
	data := []byte{0x1A, 0x45, 0xDF, 0xA3, 0x00, 0x00}
	if got := Detect(data); got != "video/webm" {
		t.Errorf("Detect WebM: got %q, want %q", got, "video/webm")
	}
}

// MIME-016: WAV 音频 (RIFF)
func TestDetect_WAV(t *testing.T) {
	data := []byte{'R', 'I', 'F', 'F', 0x00, 0x00, 0x00, 0x00, 'W', 'A', 'V', 'E'}
	if got := Detect(data); got != "audio/wav" {
		t.Errorf("Detect WAV: got %q, want %q", got, "audio/wav")
	}
}

// MIME-017: WEBP 图片 (RIFF)
func TestDetect_WEBP(t *testing.T) {
	data := []byte{'R', 'I', 'F', 'F', 0x00, 0x00, 0x00, 0x00, 'W', 'E', 'B', 'P'}
	if got := Detect(data); got != "image/webp" {
		t.Errorf("Detect WEBP: got %q, want %q", got, "image/webp")
	}
}

// MIME-018: AVI 视频 (RIFF)
func TestDetect_AVI(t *testing.T) {
	data := []byte{'R', 'I', 'F', 'F', 0x00, 0x00, 0x00, 0x00, 'A', 'V', 'I', ' '}
	if got := Detect(data); got != "video/x-msvideo" {
		t.Errorf("Detect AVI: got %q, want %q", got, "video/x-msvideo")
	}
}

// MIME-019: SVG 图片
func TestDetect_SVG(t *testing.T) {
	data := []byte("<?xml version=\"1.0\"?><svg xmlns=\"http://www.w3.org/2000/svg\"></svg>")
	if got := Detect(data); got != "image/svg+xml" {
		t.Errorf("Detect SVG: got %q, want %q", got, "image/svg+xml")
	}
}

// MIME-020: XML 文档
func TestDetect_XML(t *testing.T) {
	data := []byte("<?xml version=\"1.0\" encoding=\"UTF-8\"?><root></root>")
	if got := Detect(data); got != "application/xml" {
		t.Errorf("Detect XML: got %q, want %q", got, "application/xml")
	}
}

// MIME-021: JSON 数据
func TestDetect_JSON(t *testing.T) {
	data := []byte(`{"key":"value"}`)
	if got := Detect(data); got != "application/json" {
		t.Errorf("Detect JSON: got %q, want %q", got, "application/json")
	}
}

// MIME-022: 纯文本
func TestDetect_PlainText(t *testing.T) {
	data := []byte("Hello, World!")
	if got := Detect(data); got != "text/plain; charset=utf-8" {
		t.Errorf("Detect plain text: got %q, want %q", got, "text/plain; charset=utf-8")
	}
}

// MIME-023: 未知二进制
func TestDetect_Unknown(t *testing.T) {
	data := []byte{0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0A}
	if got := Detect(data); got != DefaultMIME {
		t.Errorf("Detect unknown: got %q, want %q", got, DefaultMIME)
	}
}

// MIME-024: 空数据
func TestDetect_Empty(t *testing.T) {
	data := []byte{}
	if got := Detect(data); got != DefaultMIME {
		t.Errorf("Detect empty: got %q, want %q", got, DefaultMIME)
	}
}

// MIME-025: DetectReader 不影响后续读取
func TestDetectReader_SeekBack(t *testing.T) {
	content := "test content for reader"
	r := bytes.NewReader([]byte(content))

	mimeType, err := DetectReader(r)
	if err != nil {
		t.Fatalf("DetectReader failed: %v", err)
	}

	// 验证 Seek 回 0 后可正常读取
	buf := make([]byte, len(content))
	n, err := r.Read(buf)
	if err != nil {
		t.Fatalf("Read after DetectReader failed: %v", err)
	}
	if n != len(content) {
		t.Errorf("Read length: got %d, want %d", n, len(content))
	}
	if string(buf) != content {
		t.Errorf("Read content mismatch: got %q, want %q", string(buf), content)
	}
	_ = mimeType // 类型已在前面的测试中验证
}

// MIME-026: 含 NULL 字节的二进制
func TestIsText_BinaryWithNull(t *testing.T) {
	data := []byte{'h', 'e', 'l', 'l', 'o', 0x00, 'w', 'o', 'r', 'l', 'd'}
	if isText(data) {
		t.Error("isText should return false for binary with NULL byte")
	}
}

// MIME-027: UTF-8 文本
func TestIsText_UTF8(t *testing.T) {
	// "Hello 世界" in UTF-8
	data := []byte("Hello 世界，这是一个测试")
	if !isText(data) {
		t.Error("isText should return true for UTF-8 text")
	}
}
