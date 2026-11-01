// Package service 的认证授权服务 —— 锁屏 PIN(设置 / 校验 / 防暴力枚举)。

package service

import (
	"fmt"
	"regexp"
	"scloud/internal/http/response"
)

// pinPattern 合法 PIN 格式:4-8 位数字。
var pinPattern = regexp.MustCompile(`^\d{4,8}$`)

// ValidatePIN 校验 PIN 格式。
func ValidatePIN(pin string) bool {
	return pinPattern.MatchString(pin)
}

// SetLockPIN 设置锁屏 PIN(写入 settings KV 哈希)。
// 需要 SettingService 接口注入(通过 AuthService.settingSvc 字段)。
func (s *AuthService) SetLockPIN(pin string, settingSvc SettingService) error {
	if !ValidatePIN(pin) {
		return response.NewApiError(response.ErrCodeParamInvalid, "PIN 必须为 4-8 位数字")
	}

	// bcrypt 哈希 PIN
	hashed, err := hashPassword(pin)
	if err != nil {
		return fmt.Errorf("auth: hash pin failed: %w", err)
	}

	// 通过 SettingService 写入 KV
	if err := settingSvc.Set("LOCKSCREEN_PIN", hashed); err != nil {
		return fmt.Errorf("auth: save lock pin failed: %w", err)
	}
	return nil
}

// ============================================================================
// 应用密码(WebDAV 用)
// ============================================================================
