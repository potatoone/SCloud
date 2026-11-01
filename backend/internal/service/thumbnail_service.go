// Package service 缩略图生成服务。
//
// 本文件实现 ThumbnailService:对图片/视频/PDF 生成缩略图,缓存于
// 存储 .thumbnails/ 目录,首次未命中走异步生成并返回占位图。
//
// - 图片:标准库解码 + EXIF 方向校正 + 区域平均降采样 + PNG 编码。
// - 视频:外部 ffmpeg/ffprobe 抽帧。
// - PDF:外部 pdftoppm 渲染首页。
//
// 跨模块依赖通过 FileNodeService / NodePermissionChecker 接口注入。
package service

import (
	"bufio"
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/gif"
	"image/jpeg"
	"image/png"
	"io"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"sync"

	"go.uber.org/zap"

	"scloud/internal/config"
	"scloud/internal/http/response"
	"scloud/internal/models"
	"scloud/internal/pkg/logger"
	"scloud/internal/pkg/thumbkey"
)

// maxImageThumbSize 图片缩略图读入内存的上限(50MB),防止 OOM。
const maxImageThumbSize = 50 * 1024 * 1024

// maxImagePixels 图片解码预检的像素上限(8000x8000)。
// 解码前用 image.DecodeConfig 读取头部宽高,超出上限直接拒绝,
// 避免超大像素图片解码时分配 W×H×4 字节内存导致 OOM。
const maxImagePixels = 8000 * 8000

// maxVideoTempCopy 视频抽帧落盘临时文件的大小上限(2GB)。
// 超过上限的视频不生成缩略图,防止远端存储拷贝耗时过长且占满临时盘。
const maxVideoTempCopy = int64(2) << 30

// audioCoverInitialRead 音频封面首次读取的字节数(512KB)。
// ID3v2/FLAC 元数据头部通常远小于此值,只读头部即可定位封面,
// 避免为提取封面读入整个音频文件。
const audioCoverInitialRead = 512 * 1024

// audioCoverMaxRead 音频封面按需扩读的上限(16MB)。
const audioCoverMaxRead = 16 * 1024 * 1024

// 缩略图生成的进程内"进行中"标记,避免重复并发生成同一 key。
var thumbInProgress sync.Map

// errNoThumbnail 表示该文件类型无可用缩略图。
var errNoThumbnail = response.NewApiError(response.ErrCodeNotFound, "该文件类型无可用缩略图")

// placeholderPNG 1x1 透明占位 PNG(首次异步生成未完成时返回)。
var placeholderPNG []byte

func init() {
	var buf bytes.Buffer
	_ = png.Encode(&buf, image.NewNRGBA(image.Rect(0, 0, 1, 1)))
	placeholderPNG = buf.Bytes()
}

// ThumbnailResult 缩略图结果。
type ThumbnailResult struct {
	Reader      io.ReadCloser // 缩略图字节流(PNG)
	ContentType string        // Content-Type(image/png)
	FromCache   bool          // 是否命中缓存
	Placeholder bool          // 是否为占位图(异步生成中)
}

// 缩略图请求短边的允许区间。
//
// 为什么必须设上界:size 直接来自 ?size= 查询参数,并原样交给 ffmpeg
// (`scale=%d:%d`)与 pdftoppm(`-scale-to`)。无上界时一个已登录用户请求
// size=200000 就是一次超高分辨率渲染 —— 内存/CPU 打满,且会在 .thumbnails/
// 落下一份超大 PNG;每个不同的 size 还各自产生一份缓存(基数无界)。
//
// 这里取钳制(clamp)而不是量化到固定档位:量化会改变既有调用方拿到的像素尺寸
// (前端按 `Math.max(128, 图标尺寸*2)` 取值),钳制只拦住越界请求,行为更可预期。
const (
	thumbSizeMin = 32
	thumbSizeMax = 1024
)

// normalizeThumbSize 归一化请求的短边像素:<=0 取配置默认值,越界钳到允许区间。
func (s *ThumbnailService) normalizeThumbSize(size int) int {
	if size <= 0 {
		size = s.cfg.ThumbSize
	}
	if size <= 0 {
		size = 256
	}
	if size < thumbSizeMin {
		return thumbSizeMin
	}
	if size > thumbSizeMax {
		logger.Warn("缩略图: 请求尺寸超出上限,已钳制",
			zap.Int("requested", size), zap.Int("clamped", thumbSizeMax))
		return thumbSizeMax
	}
	return size
}

// ThumbnailService 缩略图生成服务。
type ThumbnailService struct {
	files FileNodeService
	perms NodePermissionChecker
	cfg   config.PreviewConfig
}

// NewThumbnailService 构造缩略图服务。
func NewThumbnailService(files FileNodeService, perms NodePermissionChecker, cfg config.PreviewConfig) *ThumbnailService {
	return &ThumbnailService{files: files, perms: perms, cfg: cfg}
}

// Thumbnail 获取/生成缩略图。
//   - path 文件路径;size 短边像素(<=0 用配置默认值,越界钳到 [thumbSizeMin, thumbSizeMax]);
//     userID 当前用户。
//
// 缓存命中直接返回;图片同步生成;视频/PDF 异步生成并返回占位图。
func (s *ThumbnailService) Thumbnail(ctx context.Context, path string, size int, userID int64) (*ThumbnailResult, error) {
	node, err := s.files.GetNodeByPath(ctx, path)
	if err != nil {
		return nil, err
	}
	if node.IsDir {
		return nil, errNoThumbnail
	}
	if err := s.perms.Check(ctx, userID, node, PermRead); err != nil {
		return nil, err
	}
	size = s.normalizeThumbSize(size)

	key := thumbKey(node, size)

	// 1. 缓存命中 → 直接输出。
	if rc, ok, err := s.files.GetThumbnailCache(ctx, key); err != nil {
		return nil, err
	} else if ok {
		return &ThumbnailResult{Reader: rc, ContentType: "image/png", FromCache: true}, nil
	}

	viewer := viewerOf(node)

	// 2. 图片:同步生成(快)。
	if viewer == ViewerImage {
		data, err := s.generateImageThumb(ctx, node, size)
		if err != nil {
			return nil, err
		}
		// 写缓存(失败不阻断返回)。
		_ = s.cacheThumbnail(ctx, key, data)
		return &ThumbnailResult{Reader: io.NopCloser(bytes.NewReader(data)), ContentType: "image/png"}, nil
	}

	// 3. 音频:同步提取内嵌专辑封面(快)。
	if viewer == ViewerAudio {
		data, err := s.generateAudioThumb(ctx, node, size)
		if err != nil {
			// 无内嵌封面(或封面无法解码)→ 返回并缓存 1x1 占位图,而非 404:
			//   - 前端以 blob.size<=100 判定"无封面"并回退默认图标,
			//     与视频/PDF 异步生成期间的占位行为保持一致,避免控制台 404 噪音;
			//   - 写入缓存后,后续请求直接命中,避免每次重复整文件读取(提取封面需读全文件)。
			if errors.Is(err, errNoThumbnail) {
				_ = s.cacheThumbnail(ctx, key, placeholderPNG)
				return placeholderResult(), nil
			}
			return nil, err
		}
		_ = s.cacheThumbnail(ctx, key, data)
		return &ThumbnailResult{Reader: io.NopCloser(bytes.NewReader(data)), ContentType: "image/png"}, nil
	}

	// 4. 视频/PDF:异步生成,首次返回占位。
	if viewer == ViewerVideo || viewer == ViewerPDF {
		if _, loaded := thumbInProgress.LoadOrStore(key, struct{}{}); loaded {
			// 已在生成 → 返回占位。
			return placeholderResult(), nil
		}
		go s.generateThumbAsync(path, node, size, viewer, key)
		return placeholderResult(), nil
	}

	return nil, errNoThumbnail
}

// generateThumbAsync 异步生成视频/PDF 缩略图并写入缓存。
func (s *ThumbnailService) generateThumbAsync(path string, node *models.Node, size int, viewer, key string) {
	defer thumbInProgress.Delete(key)

	ctx := context.Background()
	var (
		data []byte
		err  error
	)
	if viewer == ViewerVideo {
		data, err = s.generateVideoThumb(ctx, node, size)
	} else {
		data, err = s.generatePDFThumb(ctx, node, size)
	}
	if err != nil {
		logger.Warn("缩略图异步生成失败",
			zap.String("path", path),
			zap.String("viewer", viewer),
			zap.Error(err))
		return
	}
	if err := s.cacheThumbnail(ctx, key, data); err != nil {
		logger.Warn("缩略图缓存写入失败",
			zap.String("path", path),
			zap.Error(err))
	}
}

// cacheThumbnail 将缩略图字节写入存储缓存。
func (s *ThumbnailService) cacheThumbnail(ctx context.Context, key string, data []byte) error {
	return s.files.PutThumbnailCache(ctx, key, bytes.NewReader(data), int64(len(data)))
}

// placeholderResult 返回 1x1 透明占位 PNG。
func placeholderResult() *ThumbnailResult {
	return &ThumbnailResult{
		Reader:      io.NopCloser(bytes.NewReader(placeholderPNG)),
		ContentType: "image/png",
		Placeholder: true,
	}
}

// thumbKey 构造缩略图缓存 key:.thumbnails/<sha256>_<size>.png。
//
// 键格式由 internal/pkg/thumbkey 统一提供:异步生成方
// (tasks/tasks/thumbnail_task.go)与回收方(scanner 的 BlobGC)必须与读取方
// 使用同一实现 —— 三份拷贝一旦漂移,回收方会把仍在读取的缓存当孤儿删除。
func thumbKey(node *models.Node, size int) string {
	return thumbkey.Key(node, size)
}

// ============================================================================
// 图片缩略图:解码 + EXIF 方向校正 + 区域平均降采样 + PNG 编码
// ============================================================================

// generateImageThumb 读取图片内容,生成 size 短边的 PNG 缩略图。
func (s *ThumbnailService) generateImageThumb(ctx context.Context, node *models.Node, size int) ([]byte, error) {
	r, _, _, err := s.files.OpenContent(ctx, node)
	if err != nil {
		return nil, err
	}
	defer r.Close()

	// 限制读入内存大小,防止超大图片 OOM。
	data, err := io.ReadAll(io.LimitReader(r, maxImageThumbSize+1))
	if err != nil {
		return nil, fmt.Errorf("缩略图: 读取图片失败: %w", err)
	}
	if int64(len(data)) > maxImageThumbSize {
		return nil, response.NewApiError(response.ErrCodeFileTooLarge, "图片过大,无法生成缩略图")
	}

	// 像素预检:解码前用 DecodeConfig 只读头部宽高,
	// 拒绝超大像素图片,避免解码阶段分配 W×H×4 内存导致 OOM。
	if err := checkImagePixels(data); err != nil {
		return nil, err
	}

	img, err := decodeImage(data)
	if err != nil {
		return nil, response.NewApiError(response.ErrCodeNotFound, "该图片格式不支持缩略图")
	}

	// EXIF 方向校正。
	img = applyOrientation(img, exifOrientation(data))

	// 降采样到目标短边。
	thumb := resizeDownscale(img, size)

	var buf bytes.Buffer
	if err := png.Encode(&buf, thumb); err != nil {
		return nil, fmt.Errorf("缩略图: PNG 编码失败: %w", err)
	}
	return buf.Bytes(), nil
}

// decodeImage 依次尝试 png/jpeg/gif 解码。
func decodeImage(data []byte) (image.Image, error) {
	readers := []func(io.Reader) (image.Image, error){
		png.Decode,
		jpeg.Decode,
		gif.Decode,
	}
	for _, dec := range readers {
		if img, err := dec(bytes.NewReader(data)); err == nil {
			return img, nil
		}
	}
	return nil, image.ErrFormat
}

// checkImagePixels 用 image.DecodeConfig 只读图片头部,校验宽×高像素数是否超限。
// 超限返回 FileTooLarge 错误,不触发完整解码。
func checkImagePixels(data []byte) error {
	cfgReaders := []func(io.Reader) (image.Config, error){
		png.DecodeConfig,
		jpeg.DecodeConfig,
		gif.DecodeConfig,
	}
	for _, dec := range cfgReaders {
		cfg, err := dec(bytes.NewReader(data))
		if err != nil {
			continue
		}
		if cfg.Width > 0 && cfg.Height > 0 && cfg.Width*cfg.Height > maxImagePixels {
			return response.NewApiError(response.ErrCodeFileTooLarge,
				fmt.Sprintf("图片像素过大(%dx%d),无法生成缩略图", cfg.Width, cfg.Height))
		}
		return nil
	}
	return nil // 格式未识别时交给后续完整解码报错
}

// resizeDownscale 区域平均降采样:保持宽高比,最长边缩到 maxEdge,不放大。
func resizeDownscale(src image.Image, maxEdge int) image.Image {
	b := src.Bounds()
	w, h := b.Dx(), b.Dy()
	if w == 0 || h == 0 {
		return src
	}
	scale := float64(maxEdge) / float64(max(w, h))
	if scale >= 1 {
		// 不放大,直接返回。
		return src
	}
	tw := max(1, int(float64(w)*scale))
	th := max(1, int(float64(h)*scale))
	dst := image.NewNRGBA(image.Rect(0, 0, tw, th))

	bx := float64(w) / float64(tw)
	by := float64(h) / float64(th)
	for y := 0; y < th; y++ {
		y0 := int(float64(y) * by)
		y1 := int(float64(y+1) * by)
		if y1 <= y0 {
			y1 = y0 + 1
		}
		if y1 > h {
			y1 = h
		}
		for x := 0; x < tw; x++ {
			x0 := int(float64(x) * bx)
			x1 := int(float64(x+1) * bx)
			if x1 <= x0 {
				x1 = x0 + 1
			}
			if x1 > w {
				x1 = w
			}
			var rs, gs, bs, as, n uint64
			for sy := y0; sy < y1; sy++ {
				for sx := x0; sx < x1; sx++ {
					r, g, bl, a := src.At(b.Min.X+sx, b.Min.Y+sy).RGBA()
					rs += uint64(r)
					gs += uint64(g)
					bs += uint64(bl)
					as += uint64(a)
					n++
				}
			}
			if n == 0 {
				n = 1
			}
			dst.SetNRGBA(x, y, color.NRGBA{
				R: uint8(rs / n >> 8),
				G: uint8(gs / n >> 8),
				B: uint8(bs / n >> 8),
				A: uint8(as / n >> 8),
			})
		}
	}
	return dst
}

// ============================================================================
// EXIF 方向解析与变换(仅 JPEG)
// ============================================================================

// exifOrientation 从 JPEG 数据解析 EXIF Orientation(1-8);非 JPEG 或无 EXIF 返回 1。
func exifOrientation(data []byte) int {
	if len(data) < 4 || data[0] != 0xFF || data[1] != 0xD8 {
		return 1 // 非 JPEG
	}
	pos := 2
	for pos+4 <= len(data) {
		if data[pos] != 0xFF {
			return 1
		}
		marker := data[pos+1]
		// SOS:其后为压缩图像数据,不再有 EXIF 段。
		if marker == 0xDA {
			return 1
		}
		// 无长度的独立标记(RSTn / TEM / SOI / EOI)。
		if marker == 0x01 || marker == 0xD8 || marker == 0xD9 || (marker >= 0xD0 && marker <= 0xD7) {
			pos += 2
			continue
		}
		segLen := int(data[pos+2])<<8 | int(data[pos+3])
		if segLen < 2 {
			return 1
		}
		contentStart := pos + 4
		contentLen := segLen - 2
		if contentStart+contentLen > len(data) {
			return 1
		}
		if marker == 0xE1 { // APP1
			content := data[contentStart : contentStart+contentLen]
			if o := parseExifAPP1(content); o > 0 {
				return o
			}
		}
		pos = contentStart + contentLen
	}
	return 1
}

// parseExifAPP1 解析 APP1 段:形如 "Exif\x00\x00" + TIFF。
func parseExifAPP1(content []byte) int {
	if len(content) >= 6 && bytes.Equal(content[:6], []byte{'E', 'x', 'i', 'f', 0x00, 0x00}) {
		return parseTIFF(content[6:])
	}
	return parseTIFF(content) // 兼容裸 TIFF。
}

// parseTIFF 解析 TIFF 头 + IFD0,返回 Orientation 标签(0x0112)的值。
func parseTIFF(tiff []byte) int {
	if len(tiff) < 8 {
		return 0
	}
	var bo binary.ByteOrder
	switch {
	case bytes.Equal(tiff[:2], []byte{'I', 'I'}):
		bo = binary.LittleEndian
	case bytes.Equal(tiff[:2], []byte{'M', 'M'}):
		bo = binary.BigEndian
	default:
		return 0
	}
	ifd0Off := int(bo.Uint32(tiff[4:8]))
	if ifd0Off+2 > len(tiff) {
		return 0
	}
	ifd := tiff[ifd0Off:]
	count := int(bo.Uint16(ifd[:2]))
	entries := ifd[2:]
	for i := 0; i < count; i++ {
		off := i * 12
		if off+12 > len(entries) {
			break
		}
		tag := bo.Uint16(entries[off : off+2])
		if tag == 0x0112 { // Orientation
			val := int(bo.Uint16(entries[off+8 : off+10]))
			if val >= 1 && val <= 8 {
				return val
			}
			return 1
		}
	}
	return 0
}

// applyOrientation 按 EXIF Orientation 对图像做方向校正。
func applyOrientation(img image.Image, orient int) image.Image {
	src := imgToNRGBA(img)
	w, h := src.Bounds().Dx(), src.Bounds().Dy()
	switch orient {
	case 2: // 水平翻转
		return flipH(src, w, h)
	case 3: // 旋转 180
		return rotate180(src, w, h)
	case 4: // 垂直翻转
		return flipV(src, w, h)
	case 5: // 转置(水平翻转 + 90 顺)
		return rotate90(flipH(src, w, h), h, w)
	case 6: // 90 顺时针
		return rotate90(src, w, h)
	case 7: // 转置反(垂直翻转 + 90 顺)
		return rotate90(flipV(src, w, h), h, w)
	case 8: // 90 逆时针
		return rotate270(src, w, h)
	default:
		return src
	}
}

// imgToNRGBA 将任意图像拷贝为起点 (0,0) 的 NRGBA。
func imgToNRGBA(src image.Image) *image.NRGBA {
	b := src.Bounds()
	dst := image.NewNRGBA(image.Rect(0, 0, b.Dx(), b.Dy()))
	for y := 0; y < b.Dy(); y++ {
		for x := 0; x < b.Dx(); x++ {
			dst.SetNRGBA(x, y, color.NRGBAModel.Convert(src.At(b.Min.X+x, b.Min.Y+y)).(color.NRGBA))
		}
	}
	return dst
}

func flipH(src *image.NRGBA, w, h int) *image.NRGBA {
	dst := image.NewNRGBA(image.Rect(0, 0, w, h))
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			dst.SetNRGBA(x, y, src.NRGBAAt(w-1-x, y))
		}
	}
	return dst
}

func flipV(src *image.NRGBA, w, h int) *image.NRGBA {
	dst := image.NewNRGBA(image.Rect(0, 0, w, h))
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			dst.SetNRGBA(x, y, src.NRGBAAt(x, h-1-y))
		}
	}
	return dst
}

func rotate180(src *image.NRGBA, w, h int) *image.NRGBA {
	dst := image.NewNRGBA(image.Rect(0, 0, w, h))
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			dst.SetNRGBA(x, y, src.NRGBAAt(w-1-x, h-1-y))
		}
	}
	return dst
}

// rotate90 顺时针 90:dst(dx,dy)=src(dy, w-1-dx),输出宽 h、高 w。
func rotate90(src *image.NRGBA, w, h int) *image.NRGBA {
	dst := image.NewNRGBA(image.Rect(0, 0, h, w))
	for dx := 0; dx < h; dx++ {
		for dy := 0; dy < w; dy++ {
			dst.SetNRGBA(dx, dy, src.NRGBAAt(dy, w-1-dx))
		}
	}
	return dst
}

// rotate270 逆时针 90(=270 顺):dst(dx,dy)=src(w-1-dy, dx),输出宽 h、高 w。
func rotate270(src *image.NRGBA, w, h int) *image.NRGBA {
	dst := image.NewNRGBA(image.Rect(0, 0, h, w))
	for dx := 0; dx < h; dx++ {
		for dy := 0; dy < w; dy++ {
			dst.SetNRGBA(dx, dy, src.NRGBAAt(w-1-dy, dx))
		}
	}
	return dst
}

// ============================================================================
// 视频缩略图:ffmpeg 抽帧
// ============================================================================

// generateVideoThumb 用 ffmpeg 在视频中间时刻抽取一帧,生成 PNG 缩略图。
// 需要 ffmpeg / ffprobe 可执行文件。
func (s *ThumbnailService) generateVideoThumb(ctx context.Context, node *models.Node, size int) ([]byte, error) {
	if _, err := exec.LookPath("ffmpeg"); err != nil {
		return nil, errors.New("缩略图: 生成视频缩略图需要 ffmpeg")
	}

	// 视频需落盘以支持 seek,先拷贝到临时文件。
	// 注:storage 抽象(FileNodeService.OpenContent)不暴露本地真实路径,
	// 即使 local 后端也无法直接用存储路径喂给 ffmpeg,因此统一走临时文件。
	r, _, _, err := s.files.OpenContent(ctx, node)
	if err != nil {
		return nil, err
	}
	defer r.Close()
	tmp, err := os.CreateTemp("", "scloud-video-*.bin")
	if err != nil {
		return nil, err
	}
	defer os.Remove(tmp.Name())
	// 限制落盘大小,防止远端超大视频占满临时盘。
	if _, err := io.Copy(tmp, io.LimitReader(r, maxVideoTempCopy+1)); err != nil {
		tmp.Close()
		return nil, fmt.Errorf("缩略图: 写临时视频失败: %w", err)
	}
	tmp.Close()
	if st, statErr := os.Stat(tmp.Name()); statErr == nil && st.Size() > maxVideoTempCopy {
		return nil, fmt.Errorf("缩略图: 视频超过 %dMB 上限,不生成缩略图", maxVideoTempCopy>>20)
	}

	pos := probeDuration(tmp.Name()) / 2
	if pos <= 0 {
		pos = 1
	}

	// ffmpeg -ss <pos> -i <input> -frames:v 1 -vf scale -f image2pipe -vcodec png pipe:1
	cmd := exec.CommandContext(ctx, "ffmpeg",
		"-hide_banner", "-loglevel", "error",
		"-ss", strconv.FormatFloat(pos, 'f', -1, 64),
		"-i", tmp.Name(),
		"-frames:v", "1",
		"-vf", fmt.Sprintf("scale=%d:%d:force_original_aspect_ratio=decrease", size, size),
		"-f", "image2pipe", "-vcodec", "png", "pipe:1")
	var out bytes.Buffer
	cmd.Stdout = &out
	cmd.Stderr = io.Discard
	if err := cmd.Run(); err != nil {
		return nil, fmt.Errorf("缩略图: ffmpeg 抽帧失败: %w", err)
	}
	if out.Len() == 0 {
		return nil, errors.New("缩略图: ffmpeg 输出为空")
	}
	return out.Bytes(), nil
}

// probeDuration 用 ffprobe 获取视频时长(秒);失败返回 0。
func probeDuration(path string) float64 {
	if _, err := exec.LookPath("ffprobe"); err != nil {
		return 0
	}
	out, err := exec.Command("ffprobe",
		"-v", "error",
		"-show_entries", "format=duration",
		"-of", "default=noprint_wrappers=1:nokey=1",
		path).Output()
	if err != nil {
		return 0
	}
	f, err := strconv.ParseFloat(strings.TrimSpace(string(out)), 64)
	if err != nil {
		return 0
	}
	return f
}

// ============================================================================
// PDF 缩略图:pdftoppm 渲染首页
// ============================================================================

// generatePDFThumb 用 pdftoppm 渲染 PDF 首页为 PNG 缩略图。
// 需要 pdftoppm(poppler-utils)可执行文件。
func (s *ThumbnailService) generatePDFThumb(ctx context.Context, node *models.Node, size int) ([]byte, error) {
	if _, err := exec.LookPath("pdftoppm"); err != nil {
		return nil, errors.New("缩略图: 生成 PDF 缩略图需要 pdftoppm(poppler-utils)")
	}

	r, _, _, err := s.files.OpenContent(ctx, node)
	if err != nil {
		return nil, err
	}
	defer r.Close()
	tmp, err := os.CreateTemp("", "scloud-pdf-*.pdf")
	if err != nil {
		return nil, err
	}
	defer os.Remove(tmp.Name())
	if _, err := io.Copy(tmp, r); err != nil {
		tmp.Close()
		return nil, fmt.Errorf("缩略图: 写临时 PDF 失败: %w", err)
	}
	tmp.Close()

	outDir, err := os.MkdirTemp("", "scloud-pdfthumb-*")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(outDir)

	cmd := exec.CommandContext(ctx, "pdftoppm",
		"-png", "-f", "1", "-l", "1",
		"-scale-to", strconv.Itoa(size),
		tmp.Name(), outDir+string(os.PathSeparator)+"page")
	if err := cmd.Run(); err != nil {
		return nil, fmt.Errorf("缩略图: pdftoppm 渲染失败: %w", err)
	}
	entries, _ := os.ReadDir(outDir)
	if len(entries) == 0 {
		return nil, errors.New("缩略图: pdftoppm 无输出")
	}
	f, err := os.Open(outDir + string(os.PathSeparator) + entries[0].Name())
	if err != nil {
		return nil, err
	}
	defer f.Close()
	data, err := io.ReadAll(f)
	if err != nil {
		return nil, fmt.Errorf("缩略图: 读取 PDF 缩略图失败: %w", err)
	}
	return data, nil
}

// ============================================================================
// 音频封面:MP3 ID3v2 APIC / FLAC PICTURE 嵌入图片提取
// ============================================================================

// generateAudioThumb 从音频文件中提取内嵌专辑封面(同步生成,快)。
// 支持 MP3(ID3v2 APIC 帧)和 FLAC(PICTURE 元数据块)。
func (s *ThumbnailService) generateAudioThumb(ctx context.Context, node *models.Node, size int) ([]byte, error) {
	r, _, _, err := s.files.OpenContent(ctx, node)
	if err != nil {
		return nil, err
	}
	defer r.Close()

	// 只读头部即可定位封面:首次读 512KB,按元数据声明长度按需扩读,
	// 上限 audioCoverMaxRead(16MB),避免为提取封面读入整个音频文件。
	br := bufio.NewReader(r)
	var data []byte
	{
		buf := make([]byte, 0, audioCoverInitialRead)
		chunk := make([]byte, 64*1024)
		for len(buf) < audioCoverMaxRead {
			need := audioCoverNeededSize(buf)
			if len(buf) >= need {
				break // 头部声明的元数据区已全部读入
			}
			n, err := br.Read(chunk)
			if n > 0 {
				buf = append(buf, chunk[:n]...)
			}
			if err != nil {
				break // EOF 或读错误:以已读内容尝试提取
			}
		}
		data = buf
	}

	// 按 MIME / 扩展名选择提取方式。
	mime := nodeMime(node)
	ext := nodeExt(node)

	var cover []byte
	switch {
	case mime == "audio/flac" || ext == "flac":
		cover = extractFLACPicture(data)
	case mime == "audio/mpeg" || ext == "mp3":
		cover = extractID3APIC(data)
	default:
		// 通用:先试 ID3v2,再试 FLAC。
		cover = extractID3APIC(data)
		if cover == nil {
			cover = extractFLACPicture(data)
		}
	}

	if cover == nil {
		return nil, errNoThumbnail
	}

	// 解码封面图片 → 降采样 → PNG 编码(复用图片缩略图管线)。
	// 封面同样做像素预检,防止异常超大封面解码 OOM。
	if err := checkImagePixels(cover); err != nil {
		return nil, errNoThumbnail
	}
	img, err := decodeImage(cover)
	if err != nil {
		return nil, errNoThumbnail
	}

	img = applyOrientation(img, exifOrientation(cover))
	thumb := resizeDownscale(img, size)

	var buf bytes.Buffer
	if err := png.Encode(&buf, thumb); err != nil {
		return nil, fmt.Errorf("缩略图: 音频封面 PNG 编码失败: %w", err)
	}
	return buf.Bytes(), nil
}

// audioCoverNeededSize 根据音频头部元数据计算封面定位所需的最小字节数。
// ID3v2: 10 字节头 + tag 声明大小;FLAC: 累加元数据块直到 PICTURE 块末尾;
// 无法判定(其他格式)时返回 math.MaxInt,表示读满上限后再尝试提取。
func audioCoverNeededSize(data []byte) int {
	switch {
	case len(data) >= 10 && bytes.Equal(data[:3], []byte("ID3")):
		size := int(data[6]&0x7F)<<21 | int(data[7]&0x7F)<<14 | int(data[8]&0x7F)<<7 | int(data[9]&0x7F)
		if size <= 0 || size > audioCoverMaxRead {
			return audioCoverMaxRead
		}
		return 10 + size
	case len(data) >= 8 && bytes.Equal(data[:4], []byte("fLaC")):
		pos := 4
		for pos+4 <= len(data) {
			isLast := data[pos]&0x80 != 0
			blockType := data[pos] & 0x7F
			blockLen := int(data[pos+1])<<16 | int(data[pos+2])<<8 | int(data[pos+3])
			end := pos + 4 + blockLen
			if blockType == 6 { // PICTURE
				return end
			}
			if isLast {
				return len(data) // 无 PICTURE 块,已读内容足够判定
			}
			pos = end
		}
		return audioCoverMaxRead
	default:
		return audioCoverMaxRead
	}
}

// extractID3APIC 从 MP3 文件数据中提取 ID3v2 APIC(附属图片)帧。
// 支持 ID3v2.2(PIC)和 ID3v2.3/2.4(APIC)格式。
func extractID3APIC(data []byte) []byte {
	// ID3v2 头:"ID3" + 版本(2字节) + 标志(1字节) + 大小(4字节 syncsafe)。
	if len(data) < 10 || !bytes.Equal(data[:3], []byte("ID3")) {
		return nil
	}
	version := int(data[3]) // 2=v2.2, 3=v2.3, 4=v2.4

	// syncsafe integer:每字节只用低 7 位。
	size := int(data[6]&0x7F)<<21 | int(data[7]&0x7F)<<14 | int(data[8]&0x7F)<<7 | int(data[9]&0x7F)
	if size <= 0 || 10+size > len(data) {
		return nil
	}

	frameData := data[10 : 10+size]
	frameIDLen := 3
	if version >= 3 {
		frameIDLen = 4
	}

	pos := 0
	for pos+frameIDLen+3 <= len(frameData) {
		frameID := string(frameData[pos : pos+frameIDLen])
		var frameSize int
		if version == 2 {
			// v2.2: 3 字节大小(普通整数)。
			frameSize = int(frameData[pos+3])<<16 | int(frameData[pos+4])<<8 | int(frameData[pos+5])
			pos += 6
		} else {
			// v2.3: 4 字节普通整数;v2.4: 4 字节 syncsafe。
			if version == 4 {
				frameSize = int(frameData[pos+4]&0x7F)<<21 | int(frameData[pos+5]&0x7F)<<14 |
					int(frameData[pos+6]&0x7F)<<7 | int(frameData[pos+7]&0x7F)
			} else {
				frameSize = int(frameData[pos+4])<<24 | int(frameData[pos+5])<<16 |
					int(frameData[pos+6])<<8 | int(frameData[pos+7])
			}
			pos += 10 // 4 ID + 4 size + 2 flags
		}

		if frameSize <= 0 || pos+frameSize > len(frameData) {
			break
		}

		// v2.2: PIC;v2.3/2.4: APIC。
		isPIC := (version == 2 && frameID == "PIC") || (version >= 3 && frameID == "APIC")
		if isPIC {
			return parseAPICFrame(frameData[pos:pos+frameSize], version)
		}

		pos += frameSize
	}
	return nil
}

// parseAPICFrame 解析 APIC/PIC 帧数据,返回图片字节。
func parseAPICFrame(frame []byte, version int) []byte {
	if len(frame) < 2 {
		return nil
	}
	pos := 1 // 跳过编码方式(1 字节)

	if version == 2 {
		// v2.2 PIC:编码(1) + 图片格式(3) + 图片类型(1) + 描述 + 图片数据。
		pos += 3 + 1
	} else {
		// v2.3/2.4 APIC:编码(1) + MIME(\0 终止) + 图片类型(1) + 描述(\0 终止) + 图片数据。
		mimeEnd := bytes.IndexByte(frame[pos:], 0)
		if mimeEnd < 0 {
			return nil
		}
		pos += mimeEnd + 1 + 1 // MIME + null + picture type
	}

	// 跳过描述(以 \0 终止,编码可能是单字节或 UTF-16)。
	descEnd := bytes.IndexByte(frame[pos:], 0)
	if descEnd < 0 {
		return nil
	}
	pos += descEnd + 1
	// UTF-16 描述:可能有第二个 \0。
	if pos < len(frame) && frame[pos] == 0 {
		pos++
	}

	if pos >= len(frame) {
		return nil
	}
	return frame[pos:]
}

// extractFLACPicture 从 FLAC 文件中提取 PICTURE 元数据块。
// FLAC 流:"fLaC" + 若干元数据块(类型 + 大小 + 数据)。
func extractFLACPicture(data []byte) []byte {
	if len(data) < 8 || !bytes.Equal(data[:4], []byte("fLaC")) {
		return nil
	}
	pos := 4
	for pos+4 <= len(data) {
		blockType := data[pos] & 0x7F // 最高位 isLast 标志
		blockLen := int(data[pos+1])<<16 | int(data[pos+2])<<8 | int(data[pos+3])
		pos += 4
		if blockLen <= 0 || pos+blockLen > len(data) {
			break
		}
		// 类型 6 = PICTURE。
		if blockType == 6 {
			return parseFLACPicture(data[pos : pos+blockLen])
		}
		pos += blockLen
	}
	return nil
}

// parseFLACPicture 解析 FLAC PICTURE 块,返回图片字节。
// 格式:类型(4) + MIME长度(4) + MIME + 描述长度(4) + 描述 + 宽(4) + 高(4) + 色深(4) + 颜色数(4) + 数据长度(4) + 数据。
func parseFLACPicture(block []byte) []byte {
	if len(block) < 32 {
		return nil
	}
	// 跳过 picture type(4)。
	pos := 4
	mimeLen := int(block[pos])<<24 | int(block[pos+1])<<16 | int(block[pos+2])<<8 | int(block[pos+3])
	pos += 4
	if pos+mimeLen > len(block) {
		return nil
	}
	pos += mimeLen // 跳过 MIME
	descLen := int(block[pos])<<24 | int(block[pos+1])<<16 | int(block[pos+2])<<8 | int(block[pos+3])
	pos += 4
	if pos+descLen > len(block) {
		return nil
	}
	pos += descLen // 跳过描述
	pos += 16      // 跳过 宽(4) + 高(4) + 色深(4) + 颜色数(4)
	if pos+4 > len(block) {
		return nil
	}
	dataLen := int(block[pos])<<24 | int(block[pos+1])<<16 | int(block[pos+2])<<8 | int(block[pos+3])
	pos += 4
	if dataLen <= 0 || pos+dataLen > len(block) {
		return nil
	}
	return block[pos : pos+dataLen]
}
