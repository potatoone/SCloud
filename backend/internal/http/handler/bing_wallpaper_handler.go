// Package handler 的 Bing 每日壁纸 HTTP handler。
//
// bing_wallpaper_handler.go 对应路由:
//   - GET /bing/wallpapers  获取最近 7 天 Bing 壁纸列表（缓存）
//
// 后端代理 Bing API 并缓存结果到 Redis，避免前端跨域问题。
package handler

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"go.uber.org/zap"

	"scloud/internal/cache"
	"scloud/internal/http/response"
	"scloud/internal/pkg/logger"
)

// Bing 壁纸缓存相关常量。
const (
	// bingCacheKey Redis 缓存 key: scloud:bing:wallpapers
	bingCacheKey = "scloud:bing:wallpapers"
	// bingCacheTTL 缓存有效期: 6 小时（Bing 每日更新，6 小时刷新足够）
	bingCacheTTL = 6 * time.Hour
	// bingAPIURL Bing 每日壁纸 API（取近 8 天，保留一天余量）
	bingAPIURL = "https://cn.bing.com/HPImageArchive.aspx?format=js&idx=0&n=8&pid=hp"
	// bingBaseURL Bing 图片基址
	bingBaseURL = "https://cn.bing.com"
	// bingMaxDays 返回给前端的最大天数
	bingMaxDays = 7
	// bingHTTPTimeout 请求 Bing API 超时
	bingHTTPTimeout = 10 * time.Second
)

// bingImage 单张 Bing 壁纸信息。
type bingImage struct {
	URL       string `json:"url"`       // 完整图片 URL
	Copyright string `json:"copyright"` // 版权/描述信息
	Date      string `json:"date"`      // 日期 (yyyyMMdd)
}

// bingWallpaperResp Bing 壁纸列表响应。
type bingWallpaperResp struct {
	Images []bingImage `json:"images"`
}

// BingWallpaperHandler Bing 每日壁纸 HTTP handler。
type BingWallpaperHandler struct {
	redis *cache.Redis
}

// NewBingWallpaperHandler 创建 BingWallpaperHandler 实例。
func NewBingWallpaperHandler(redis *cache.Redis) *BingWallpaperHandler {
	return &BingWallpaperHandler{redis: redis}
}

// GetWallpapers 获取最近 7 天 Bing 壁纸列表。
// GET /bing/wallpapers
//
// 优先读 Redis 缓存；缓存未命中时从 Bing API 抓取并写入缓存。
func (h *BingWallpaperHandler) GetWallpapers(c *gin.Context) {
	ctx := c.Request.Context()

	// 1. 尝试读缓存
	var cached bingWallpaperResp
	if err := h.redis.GetJSON(ctx, bingCacheKey, &cached); err == nil && len(cached.Images) > 0 {
		c.JSON(http.StatusOK, response.OK(cached))
		return
	}

	// 2. 缓存未命中 → 从 Bing API 抓取
	images, err := fetchBingImages(ctx)
	if err != nil {
		logger.Error("bing wallpaper: fetch failed", zap.Error(err))
		c.JSON(http.StatusBadGateway,
			response.Fail(response.ErrCodeDatabaseError, "获取 Bing 壁纸失败"))
		return
	}

	// 限制为 7 天
	if len(images) > bingMaxDays {
		images = images[:bingMaxDays]
	}

	result := bingWallpaperResp{Images: images}

	// 3. 写入缓存（best-effort，失败不影响响应）
	if err := h.redis.SetJSON(ctx, bingCacheKey, result, bingCacheTTL); err != nil {
		logger.Error("bing wallpaper: cache set failed", zap.Error(err))
	}

	c.JSON(http.StatusOK, response.OK(result))
}

// fetchBingImages 从 Bing API 抓取壁纸列表。
func fetchBingImages(ctx context.Context) ([]bingImage, error) {
	reqCtx, cancel := context.WithTimeout(ctx, bingHTTPTimeout)
	defer cancel()

	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, bingAPIURL, nil)
	if err != nil {
		return nil, fmt.Errorf("bing wallpaper: new request: %w", err)
	}
	req.Header.Set("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36")

	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return nil, fmt.Errorf("bing wallpaper: request failed: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("bing wallpaper: HTTP %d", resp.StatusCode)
	}

	body, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, fmt.Errorf("bing wallpaper: read body: %w", err)
	}

	// 解析 Bing API 响应
	var raw struct {
		Images []struct {
			URL       string `json:"url"`
			Copyright string `json:"copyright"`
			StartDate string `json:"startdate"`
		} `json:"images"`
	}
	if err := json.Unmarshal(body, &raw); err != nil {
		return nil, fmt.Errorf("bing wallpaper: parse json: %w", err)
	}

	images := make([]bingImage, 0, len(raw.Images))
	for _, img := range raw.Images {
		if img.URL == "" {
			continue
		}
		// img.URL 来自上游响应:必须是 "/" 开头的站内路径,且不含引号、
		// 括号、反斜杠与空白/控制字符 —— 前端会把它拼进 CSS url('...')
		// 与 img src,形态异常的值直接丢弃(纵深防御,不依赖上游可信)。
		if !strings.HasPrefix(img.URL, "/") ||
			strings.ContainsAny(img.URL, "\"'()\\ \t\r\n") {
			continue
		}
		images = append(images, bingImage{
			URL:       bingBaseURL + img.URL,
			Copyright: img.Copyright,
			Date:      img.StartDate,
		})
	}

	if len(images) == 0 {
		return nil, fmt.Errorf("bing wallpaper: no images in response")
	}

	return images, nil
}
