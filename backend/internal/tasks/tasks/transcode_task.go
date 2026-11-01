package tasks

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"time"

	"github.com/hibiken/asynq"
	"go.uber.org/zap"

	"scloud/internal/pkg/logger"
	"scloud/internal/storage"
)

// =============================================================================
// 常量与负载
// =============================================================================

// TranscodeTaskType 媒体转码任务的 asynq 任务类型。
const TranscodeTaskType = "transcode:media"

// TranscodePayload 媒体转码任务的 JSON 负载。
//
// 视频上传后由 service 层投递,转码为 H.264/MP4 适配浏览器播放。
type TranscodePayload struct {
	NodeID      int64  `json:"node_id"`      // 文件节点 ID
	StorageID   string `json:"storage_id"`   // 存储后端 ID
	StoragePath string `json:"storage_path"` // 原始视频在存储中的路径
	Mime        string `json:"mime"`         // 原始视频 MIME 类型(如 video/mp4)
}

// =============================================================================
// Handler
// =============================================================================

// transcodeTimeout 转码任务的超时上限,防止 ffmpeg 挂起占用 asynq worker。
// 入队侧(asynq.Timeout)未配置时的 handler 侧兜底。
const transcodeTimeout = 2 * time.Hour

// TranscodeHandler 媒体转码任务处理器。
//
// 处理流程:
//  1. 幂等检查:若转码输出已存在则直接跳过。
//  2. 读取原始视频到临时文件。
//  3. 调用 ffmpeg 转码为 H.264/MP4(faststart 适配浏览器流式播放)。
//  4. 将转码结果上传到 `.transcoded/` 目录。
//
// 转码为可选功能(config.PreviewConfig.EnableVidTrans),失败不影响上传主流程,
// 由 asynq 内置指数退避自动重试;超过重试次数后记日志。
type TranscodeHandler struct {
	storageMgr storage.Manager
}

// NewTranscodeHandler 创建媒体转码任务处理器。
func NewTranscodeHandler(storageMgr storage.Manager) *TranscodeHandler {
	return &TranscodeHandler{
		storageMgr: storageMgr,
	}
}

// ProcessTask 实现 asynq.Handler 接口,处理媒体转码任务。
func (h *TranscodeHandler) ProcessTask(ctx context.Context, t *asynq.Task) error {
	// 显式 2h 超时:ffmpeg 转码卡死时由 ctx 取消,释放 worker。
	ctx, cancel := context.WithTimeout(ctx, transcodeTimeout)
	defer cancel()

	var p TranscodePayload
	if err := json.Unmarshal(t.Payload(), &p); err != nil {
		return fmt.Errorf("transcode: unmarshal payload: %w", asynq.SkipRetry)
	}

	log := logger.L().With(zap.Int64("node_id", p.NodeID))

	// 获取存储后端。
	store, err := h.storageMgr.Get(p.StorageID)
	if err != nil {
		return fmt.Errorf("transcode: get storage %s: %w", p.StorageID, err)
	}

	// 幂等:检查转码输出是否已存在。
	outPath := transcodeOutputPath(p.NodeID)
	if _, err := store.Stat(ctx, outPath); err == nil {
		log.Debug("transcode: output already exists, skipping")
		return nil
	}

	// 读取原始视频并写入临时文件。
	rc, _, err := store.Get(ctx, p.StoragePath)
	if err != nil {
		return fmt.Errorf("transcode: read original %s: %w", p.StoragePath, err)
	}
	defer rc.Close()

	tmpInput, err := os.CreateTemp("", "scloud-transcode-in-*")
	if err != nil {
		return fmt.Errorf("transcode: create temp input: %w", err)
	}
	defer os.Remove(tmpInput.Name())

	written, err := io.Copy(tmpInput, io.LimitReader(rc, maxMediaTempCopyBytes+1))
	if err != nil {
		tmpInput.Close()
		return fmt.Errorf("transcode: copy input: %w", err)
	}
	tmpInput.Close()
	if written > maxMediaTempCopyBytes {
		return fmt.Errorf("transcode: source too large (limit %d bytes): %w",
			maxMediaTempCopyBytes, asynq.SkipRetry)
	}

	// ffmpeg 转码到临时输出文件。
	tmpOutput := tmpInput.Name() + ".mp4"
	defer os.Remove(tmpOutput)

	cmd := exec.CommandContext(ctx, "ffmpeg",
		"-i", tmpInput.Name(),
		"-c:v", "libx264", // H.264 视频编码
		"-preset", "fast", // 编码速度预设
		"-crf", "23", // 质量(18~28,越小越好)
		"-c:a", "aac", // AAC 音频编码
		"-movflags", "+faststart", // 适配浏览器流式播放
		"-y", tmpOutput,
	)
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("transcode: ffmpeg: %w", err)
	}

	// 将转码结果上传到存储。
	f, err := os.Open(tmpOutput)
	if err != nil {
		return fmt.Errorf("transcode: open output: %w", err)
	}
	defer f.Close()

	stat, err := f.Stat()
	if err != nil {
		return fmt.Errorf("transcode: stat output: %w", err)
	}

	if err := store.Put(ctx, outPath, f, stat.Size(), "video/mp4"); err != nil {
		return fmt.Errorf("transcode: upload output %s: %w", outPath, err)
	}

	log.Info("transcode: completed", zap.Int64("size", stat.Size()))
	return nil
}

// =============================================================================
// 辅助函数
// =============================================================================

// transcodeOutputPath 构造转码输出路径:`.transcoded/<nodeID>.mp4`。
func transcodeOutputPath(nodeID int64) string {
	return fmt.Sprintf(".transcoded/%d.mp4", nodeID)
}
