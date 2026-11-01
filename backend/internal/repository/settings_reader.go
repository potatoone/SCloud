// Package repository 的轻量设置读取工具。
//
// settings_reader.go 提供独立进程(scanner/stats/indexer)从 sc_settings KV 表
// 读取配置值的能力,无需依赖完整的 SettingService。
package repository

import (
	"context"
	"encoding/json"
	"strconv"

	"gorm.io/gorm"

	"scloud/internal/models"
)

// SettingsReader 从 sc_settings KV 表读取配置值。
// 独立进程使用,不依赖 SettingService 的缓存与 ETag 机制。
type SettingsReader struct {
	db *gorm.DB
}

// NewSettingsReader 创建设置读取器。
func NewSettingsReader(db *gorm.DB) *SettingsReader {
	return &SettingsReader{db: db}
}

// GetString 读取字符串类型设置,不存在时返回 def。
func (r *SettingsReader) GetString(ctx context.Context, key, def string) string {
	var s models.Setting
	if err := txFrom(ctx, r.db).Where(map[string]any{"key": key}).First(&s).Error; err != nil {
		return def
	}
	var val string
	if err := json.Unmarshal(s.Value, &val); err != nil {
		return string(s.Value)
	}
	return val
}

// GetInt 读取整数类型设置,不存在或解析失败时返回 def。
func (r *SettingsReader) GetInt(ctx context.Context, key string, def int) int {
	str := r.GetString(ctx, key, "")
	if str == "" {
		return def
	}
	n, err := strconv.Atoi(str)
	if err != nil {
		return def
	}
	return n
}

// GetBool 读取布尔类型设置,不存在或解析失败时返回 def。
func (r *SettingsReader) GetBool(ctx context.Context, key string, def bool) bool {
	str := r.GetString(ctx, key, "")
	if str == "" {
		return def
	}
	b, err := strconv.ParseBool(str)
	if err != nil {
		return def
	}
	return b
}

// BatchGet 批量读取设置,返回 map[key]value。
// 不存在的 key 使用对应 def 值。
func (r *SettingsReader) BatchGet(ctx context.Context, keys map[string]string) map[string]string {
	result := make(map[string]string, len(keys))
	for key, def := range keys {
		result[key] = r.GetString(ctx, key, def)
	}
	return result
}
