// Package tasks 定义 SCloud 异步任务的任务类型、负载结构与 Handler。
//
// 每个文件对应一类任务(thumbnail/transcode/virus_scan/cleanup/org_sync),
// 包含 asynq 任务类型常量、JSON 负载结构体、Handler 实现以及幂等/重试逻辑。
//
// Handler 均实现 asynq.Handler 接口(ProcessTask),由 internal/tasks/server.go 注册到 ServeMux。
package tasks

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"image"
	"image/jpeg"
	"io"
	"os"
	"os/exec"
	"strings"
	"time"

	"github.com/hibiken/asynq"
	"go.uber.org/zap"

	"scloud/internal/models"
	"scloud/internal/pkg/logger"
	"scloud/internal/pkg/thumbkey"
	"scloud/internal/storage"

	// 注册标准库图片解码器,使 image.Decode 可识别 JPEG/PNG/GIF;
	// 具名导入同时用于解码前的 DecodeConfig 像素预检(见 checkImageThumbPixels)。
	"image/gif"
	"image/png"
)

// =============================================================================
// 常量与负载
// =============================================================================

// ThumbnailTaskType 缩略图生成任务的 asynq 任务类型。
const ThumbnailTaskType = "thumbnail:generate"

// ThumbnailPayload 缩略图任务的 JSON 负载。
//
// 由 service 层在上传/预览完成时构造,通过 tasks.Client.EnqueueThumbnail 投递。
type ThumbnailPayload struct {
	NodeID      int64  `json:"node_id"`      // 文件节点 ID
	StorageID   string `json:"storage_id"`   // 存储后端 ID
	StoragePath string `json:"storage_path"` // 原图在存储中的路径
	Mime        string `json:"mime"`         // 文件 MIME 类型,决定缩略图生成方式
}

// =============================================================================
// 依赖接口(局部接口,跨模块只走接口)
// =============================================================================

// thumbnailNodeRepo 定义缩略图任务所需的节点仓储接口。
// 仅声明本任务实际调用的方法,具体实现由 repository 层注入。
type thumbnailNodeRepo interface {
	FindByID(ctx context.Context, id int64) (*models.Node, error)
	Update(ctx context.Context, n *models.Node) error
}

// =============================================================================
// Handler
// =============================================================================

// ThumbnailHandler 缩略图生成任务处理器。
//
// 处理流程:
//  1. 幂等检查:若缩略图缓存已存在则直接跳过。
//  2. 读取原图(图片/视频/PDF)。
//  3. 按 MIME 类型生成缩略图(图片 resize / 视频抽帧 / PDF 首页)。
//  4. 写入 `.thumbnails/` 缓存目录。
//
// 失败时返回 error,由 asynq 内置指数退避自动重试。
type ThumbnailHandler struct {
	nodeRepo   thumbnailNodeRepo
	storageMgr storage.Manager
	thumbSize  int // 缩略图短边目标像素,来自 config.PreviewConfig.ThumbSize
}

// NewThumbnailHandler 创建缩略图任务处理器。
//
// 参数:
//   - nodeRepo:   节点仓储(用于查找/更新节点)
//   - storageMgr:  存储管理器(用于读取原图和写入缩略图缓存)
//   - thumbSize:   缩略图短边像素(如 256)
func NewThumbnailHandler(nodeRepo thumbnailNodeRepo, storageMgr storage.Manager, thumbSize int) *ThumbnailHandler {
	if thumbSize <= 0 {
		thumbSize = 256
	}
	return &ThumbnailHandler{
		nodeRepo:   nodeRepo,
		storageMgr: storageMgr,
		thumbSize:  thumbSize,
	}
}

// ProcessTask 实现 asynq.Handler 接口,处理缩略图生成任务。
func (h *ThumbnailHandler) ProcessTask(ctx context.Context, t *asynq.Task) error {
	var p ThumbnailPayload
	if err := json.Unmarshal(t.Payload(), &p); err != nil {
		// payload 格式错误属于永久失败,不重试。
		return fmt.Errorf("thumbnail: unmarshal payload: %w", asynq.SkipRetry)
	}

	log := logger.L().With(
		zap.Int64("node_id", p.NodeID),
		zap.String("storage_id", p.StorageID),
	)

	// 获取存储后端。
	store, err := h.storageMgr.Get(p.StorageID)
	if err != nil {
		return fmt.Errorf("thumbnail: get storage %s: %w", p.StorageID, err)
	}

	// 读取节点并构造缩略图缓存 key。
	// key 格式必须与读取方 thumbnail_service.thumbKey 完全一致
	// (.thumbnails/<sha256>_<size>.png,无 sha 时回退 storage_path/id 哈希)。
	// 旧实现写 .thumbnails/<nodeID>.jpg —— 读取方永远不读,属死数据。
	node, err := h.nodeRepo.FindByID(ctx, p.NodeID)
	if err != nil {
		return fmt.Errorf("thumbnail: find node %d: %w", p.NodeID, err)
	}
	thumbPath := thumbnailCachePath(node, h.thumbSize)
	if _, err := store.Stat(ctx, thumbPath); err == nil {
		// 图片:生成成本低,即使缓存已存在也重新生成并覆盖 ——
		// 历史版本曾把 JPEG 字节写进 .png key(读取方按 PNG 解码会破图),
		// 重算可让脏缓存自愈。视频/PDF 生成成本高(ffmpeg 抽帧/渲染),
		// 命中缓存仍然跳过。
		if !strings.HasPrefix(p.Mime, "image/") {
			log.Debug("thumbnail: cache already exists, skipping")
			return nil
		}
	}

	// 读取原图。
	rc, _, err := store.Get(ctx, p.StoragePath)
	if err != nil {
		return fmt.Errorf("thumbnail: read original %s: %w", p.StoragePath, err)
	}
	defer rc.Close()

	// 按 MIME 类型生成缩略图。
	thumbData, err := h.generateThumbnail(ctx, rc, p.Mime)
	if err != nil {
		return fmt.Errorf("thumbnail: generate for mime %s: %w", p.Mime, err)
	}

	// 写入缩略图缓存(格式与 key 后缀、读取方声明的 Content-Type 一致:PNG)。
	if err := store.Put(ctx, thumbPath, bytes.NewReader(thumbData), int64(len(thumbData)), "image/png"); err != nil {
		return fmt.Errorf("thumbnail: write cache %s: %w", thumbPath, err)
	}

	// 更新节点的 has_thumb 标记(节点已在上方查询)。
	node.HasThumb = true
	if err := h.nodeRepo.Update(ctx, node); err != nil {
		log.Warn("thumbnail: update has_thumb failed", zap.Error(err))
	}

	log.Info("thumbnail: generated successfully", zap.Int("size", len(thumbData)))
	return nil
}

// =============================================================================
// 缩略图生成逻辑(按 MIME 类型分发)
// =============================================================================

// generateThumbnail 根据文件 MIME 类型选择对应的缩略图生成策略。
func (h *ThumbnailHandler) generateThumbnail(ctx context.Context, r io.Reader, mime string) ([]byte, error) {
	switch {
	case strings.HasPrefix(mime, "image/"):
		return h.generateImageThumbnail(r)
	case strings.HasPrefix(mime, "video/"):
		return h.generateVideoThumbnail(ctx, r)
	case mime == "application/pdf":
		return h.generatePDFThumbnail(ctx, r)
	default:
		// unsupported mime 属于永久失败,包装 asynq.SkipRetry 阻止无意义重试。
		return nil, fmt.Errorf("unsupported mime type: %s: %w", mime, asynq.SkipRetry)
	}
}

// maxImageThumbBytes 图片缩略图读入内存的原始数据上限(50MB,与 service 侧一致)。
const maxImageThumbBytes = 50 * 1024 * 1024

// maxImageThumbPixels 解码前的像素上限(8000x8000,与 service 侧一致)。
const maxImageThumbPixels = 8000 * 8000

// generateImageThumbnail 为图片生成缩略图。
//
// 支持标准库可解码的格式(JPEG/PNG/GIF),解码后按最近邻算法缩放,
// 再以 JPEG 质量 85 重新编码。不支持 BMP/WebP/TIFF(需 golang.org/x/image)。
//
// 解码前先做两道预检(与 service 侧 thumbnail_service 同一策略):
//   - 读入内存的原始数据不超过 maxImageThumbBytes;
//   - DecodeConfig 只读头部宽高,像素数不超过 maxImageThumbPixels。
//
// 缺失预检时,一张超大像素图片在解码阶段会分配 W×H×4 字节内存,直接打爆 worker。
func (h *ThumbnailHandler) generateImageThumbnail(r io.Reader) ([]byte, error) {
	// storage.Get 返回的流通常不可 seek,而预检与解码需要读两遍,故一次性读入内存(带上限)
	data, err := io.ReadAll(io.LimitReader(r, maxImageThumbBytes+1))
	if err != nil {
		return nil, fmt.Errorf("read image: %w", err)
	}
	if int64(len(data)) > maxImageThumbBytes {
		return nil, fmt.Errorf("image exceeds %dMB limit: %w", maxImageThumbBytes>>20, asynq.SkipRetry)
	}

	// 像素预检:超限属数据本身问题,永久失败不重试
	if err := checkImageThumbPixels(data); err != nil {
		return nil, err
	}

	img, _, err := image.Decode(bytes.NewReader(data))
	if err != nil {
		return nil, fmt.Errorf("decode image: %w", err)
	}

	thumb := resizeImage(img, h.thumbSize)

	// 必须与读取方/缓存 key 保持同一格式:缓存 key 为 .thumbnails/<hash>_<size>.png
	// 且 thumbnail_service 命中缓存后固定以 Content-Type: image/png 返回。
	// 此前这里用 jpeg.Encode,"JPEG 字节 + .png 名字 + image/png 声明"三者不一致,
	// 任务先写入缓存时浏览器按 PNG 解码失败 → 缩略图破图。
	var buf bytes.Buffer
	if err := png.Encode(&buf, thumb); err != nil {
		return nil, fmt.Errorf("encode png: %w", err)
	}
	return buf.Bytes(), nil
}

// checkImageThumbPixels 用 image.DecodeConfig 只读头部校验像素数上限。
// 格式未识别时返回 nil,交给后续完整解码报错。
func checkImageThumbPixels(data []byte) error {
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
		if cfg.Width > 0 && cfg.Height > 0 && cfg.Width*cfg.Height > maxImageThumbPixels {
			return fmt.Errorf("image pixels too large (%dx%d): %w", cfg.Width, cfg.Height, asynq.SkipRetry)
		}
		return nil
	}
	return nil
}

// videoThumbTimeout 视频抽帧的超时上限,防止 ffmpeg 挂起占用 asynq worker。
const videoThumbTimeout = 2 * time.Hour

// maxMediaTempCopyBytes 媒体处理允许复制到系统临时目录的单文件上限(2 GiB)。
//
// 为什么必须限制:视频抽帧 / PDF 渲染 / 转码都会先把整个对象复制到
// os.TempDir(),此前没有任何上限 —— 任意用户上传大文件即可打满系统盘
// (worker 与服务同机)。超限返回 asynq.SkipRetry:重试不会让文件变小,
// 继续重试只会反复占盘。
const maxMediaTempCopyBytes int64 = 2 << 30

// generateVideoThumbnail 使用 ffmpeg 从视频提取第 1 秒的帧作为缩略图。
// 依赖系统安装 ffmpeg;未安装时任务失败并重试。
// 显式设置 2h 超时(asynq Timeout 未在入队侧配置时的兜底)。
func (h *ThumbnailHandler) generateVideoThumbnail(ctx context.Context, r io.Reader) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, videoThumbTimeout)
	defer cancel()

	tmpFile, err := os.CreateTemp("", "scloud-video-*")
	if err != nil {
		return nil, fmt.Errorf("create temp file: %w", err)
	}
	defer os.Remove(tmpFile.Name())

	written, err := io.Copy(tmpFile, io.LimitReader(r, maxMediaTempCopyBytes+1))
	if err != nil {
		tmpFile.Close()
		return nil, fmt.Errorf("write temp file: %w", err)
	}
	tmpFile.Close()
	if written > maxMediaTempCopyBytes {
		return nil, fmt.Errorf("video too large for thumbnail (limit %d bytes): %w",
			maxMediaTempCopyBytes, asynq.SkipRetry)
	}

	thumbPath := tmpFile.Name() + ".jpg"
	defer os.Remove(thumbPath)

	cmd := exec.CommandContext(ctx, "ffmpeg",
		"-i", tmpFile.Name(),
		"-ss", "00:00:01", // 跳到第 1 秒
		"-vframes", "1", // 只取一帧
		"-vf", fmt.Sprintf("scale=%d:-1", h.thumbSize), // 按短边缩放
		"-y", thumbPath,
	)
	if err := cmd.Run(); err != nil {
		return nil, fmt.Errorf("ffmpeg extract frame: %w", err)
	}

	return os.ReadFile(thumbPath)
}

// generatePDFThumbnail 使用 pdftoppm 渲染 PDF 首页为 JPEG 缩略图。
// 依赖系统安装 poppler-utils(pdftoppm);未安装时任务失败并重试。
func (h *ThumbnailHandler) generatePDFThumbnail(ctx context.Context, r io.Reader) ([]byte, error) {
	tmpFile, err := os.CreateTemp("", "scloud-pdf-*.pdf")
	if err != nil {
		return nil, fmt.Errorf("create temp file: %w", err)
	}
	defer os.Remove(tmpFile.Name())

	written, err := io.Copy(tmpFile, io.LimitReader(r, maxMediaTempCopyBytes+1))
	if err != nil {
		tmpFile.Close()
		return nil, fmt.Errorf("write temp file: %w", err)
	}
	tmpFile.Close()
	if written > maxMediaTempCopyBytes {
		return nil, fmt.Errorf("pdf too large for thumbnail (limit %d bytes): %w",
			maxMediaTempCopyBytes, asynq.SkipRetry)
	}

	outPrefix := strings.TrimSuffix(tmpFile.Name(), ".pdf")
	cmd := exec.CommandContext(ctx, "pdftoppm",
		"-jpeg",       // 输出 JPEG 格式
		"-singlefile", // 不追加页码后缀
		"-r", "72",    // 分辨率 72 DPI
		"-f", "1", "-l", "1", // 只渲染第 1 页
		tmpFile.Name(), outPrefix,
	)
	if err := cmd.Run(); err != nil {
		return nil, fmt.Errorf("pdftoppm render: %w", err)
	}

	thumbPath := outPrefix + ".jpg"
	defer os.Remove(thumbPath)
	return os.ReadFile(thumbPath)
}

// =============================================================================
// 辅助函数
// =============================================================================

// thumbnailCachePath 构造缩略图缓存路径:`.thumbnails/<nodeID>.jpg`。
// thumbnailCachePath 构造缩略图缓存路径,与读取方 thumbnail_service.thumbKey
// 完全一致:.thumbnails/<sha256>_<size>.png。
// 节点无 sha256 时回退为 storage_path / id 的 sha256(与读取方回退逻辑一致)。
// 旧格式 .thumbnails/<nodeID>.jpg 读取方永不读取,已废弃;历史产物由
// 缩略图失效清理/运维脚本统一清理。
func thumbnailCachePath(node *models.Node, size int) string {
	return thumbkey.Key(node, size)
}

// resizeImage 使用最近邻算法将图片缩放到目标短边尺寸,保持宽高比。
// 纯标准库实现,无需 golang.org/x/image 依赖。
// 质量:最近邻算法速度快但边缘略有锯齿,适合缩略图场景。
func resizeImage(src image.Image, targetSize int) image.Image {
	bounds := src.Bounds()
	w, h := bounds.Dx(), bounds.Dy()
	if w == 0 || h == 0 {
		return src
	}

	// 计算目标尺寸,保持宽高比,短边 = targetSize。
	var newW, newH int
	if w >= h {
		newW = targetSize
		newH = h * targetSize / w
	} else {
		newH = targetSize
		newW = w * targetSize / h
	}
	if newW < 1 {
		newW = 1
	}
	if newH < 1 {
		newH = 1
	}

	dst := image.NewRGBA(image.Rect(0, 0, newW, newH))
	for y := 0; y < newH; y++ {
		srcY := bounds.Min.Y + y*h/newH
		for x := 0; x < newW; x++ {
			srcX := bounds.Min.X + x*w/newW
			dst.Set(x, y, src.At(srcX, srcY))
		}
	}
	return dst
}
