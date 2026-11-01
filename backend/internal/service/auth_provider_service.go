// Package service 的认证提供商服务。
//
// auth_provider_service.go 实现:
//   - CRUD 认证提供商(email/sms/oauth)
//   - 敏感字段加密/解密(AES-GCM via masterKey)
//   - 列表返回时脱敏(只标记 HasSecret)
//   - 测试连接(发测试邮件等)
package service

import (
	"context"
	"encoding/json"
	"fmt"
	"net/smtp"
	"strconv"

	"go.uber.org/zap"
	"gorm.io/datatypes"

	"scloud/internal/http/response"
	"scloud/internal/models"
	"scloud/internal/pkg/crypto"
	"scloud/internal/pkg/id"
	"scloud/internal/pkg/logger"
	"scloud/internal/repository"
)

// 敏感字段名(按 type 不同)
var sensitiveFields = map[string][]string{
	"email": {"smtp_password", "smtpPassword"},
	"sms":   {"secret_key", "secretKey", "access_key", "accessKey"},
	"oauth": {"client_secret", "clientSecret"},
}

// AuthProviderDTO 认证提供商 DTO(敏感字段脱敏)。
type AuthProviderDTO struct {
	ID        string                 `json:"id"`
	Type      string                 `json:"type"`
	Name      string                 `json:"name"`
	Enabled   bool                   `json:"enabled"`
	Config    map[string]interface{} `json:"config"`
	HasSecret bool                   `json:"hasSecret"`
	SortOrder int                    `json:"sortOrder"`
}

// AuthProviderService 认证提供商服务接口。
type AuthProviderService interface {
	List(ctx context.Context) ([]*AuthProviderDTO, error)
	Create(ctx context.Context, typ, name string, enabled bool, config map[string]interface{}, sortOrder int) (*AuthProviderDTO, error)
	Update(ctx context.Context, id string, patch map[string]interface{}) (*AuthProviderDTO, error)
	Delete(ctx context.Context, id string) error
	Test(ctx context.Context, id string) (string, error)
	// GetDecryptedConfig 获取解密后的配置(内部使用,不发前端)。
	GetDecryptedConfig(ctx context.Context, id string) (map[string]interface{}, error)
}

type authProviderService struct {
	repo      repository.AuthProviderRepository
	masterKey string
}

func NewAuthProviderService(repo repository.AuthProviderRepository, masterKey string) AuthProviderService {
	return &authProviderService{repo: repo, masterKey: masterKey}
}

func (s *authProviderService) List(ctx context.Context) ([]*AuthProviderDTO, error) {
	items, err := s.repo.List(ctx)
	if err != nil {
		return nil, fmt.Errorf("auth_provider: list failed: %w", err)
	}
	dtos := make([]*AuthProviderDTO, 0, len(items))
	for _, p := range items {
		dtos = append(dtos, s.toDTO(p))
	}
	return dtos, nil
}

func (s *authProviderService) Create(ctx context.Context, typ, name string, enabled bool, config map[string]interface{}, sortOrder int) (*AuthProviderDTO, error) {
	if typ != "email" && typ != "sms" && typ != "oauth" {
		return nil, response.NewApiError(response.ErrCodeParamInvalid, "type 必须是 email/sms/oauth")
	}
	if name == "" {
		return nil, response.NewApiError(response.ErrCodeParamMissing, "name 不能为空")
	}

	// 加密敏感字段(失败直接报错,不落库明文)
	encConfig, err := s.encryptConfig(typ, config)
	if err != nil {
		return nil, err
	}

	snowflake, err := id.Next()
	if err != nil {
		return nil, fmt.Errorf("auth_provider: gen id: %w", err)
	}

	p := &models.AuthProvider{
		ID:        fmt.Sprintf("auth_%d", snowflake),
		Type:      typ,
		Name:      name,
		Enabled:   enabled,
		Config:    datatypes.JSON(mustJSON(encConfig)),
		SortOrder: sortOrder,
	}
	if err := s.repo.Create(ctx, p); err != nil {
		return nil, fmt.Errorf("auth_provider: create: %w", err)
	}
	logger.Info("auth_provider: created", zap.String("id", p.ID), zap.String("type", typ))
	return s.toDTO(p), nil
}

func (s *authProviderService) Update(ctx context.Context, id string, patch map[string]interface{}) (*AuthProviderDTO, error) {
	p, err := s.repo.GetByID(ctx, id)
	if err != nil {
		return nil, response.NewApiError(response.ErrCodeNotFound, "认证提供商不存在")
	}

	// 合并 config
	oldConfig := s.parseConfig(p.Config)
	for k, v := range patch {
		// 敏感字段为空字符串时跳过(不覆盖)
		if s.isSensitiveField(p.Type, k) {
			if str, ok := v.(string); ok && str == "" {
				continue // 保留原密钥
			}
		}
		oldConfig[k] = v
	}

	// 重新加密(失败直接报错,不落库明文)
	encConfig, err := s.encryptConfig(p.Type, oldConfig)
	if err != nil {
		return nil, err
	}
	p.Config = datatypes.JSON(mustJSON(encConfig))

	// 更新非 config 字段
	if name, ok := patch["name"].(string); ok && name != "" {
		p.Name = name
	}
	if enabled, ok := patch["enabled"].(bool); ok {
		p.Enabled = enabled
	}
	if sortOrder, ok := patch["sortOrder"]; ok {
		if n, err := toInt(sortOrder); err == nil {
			p.SortOrder = n
		}
	}

	if err := s.repo.Update(ctx, p); err != nil {
		return nil, fmt.Errorf("auth_provider: update: %w", err)
	}
	return s.toDTO(p), nil
}

func (s *authProviderService) Delete(ctx context.Context, id string) error {
	if err := s.repo.Delete(ctx, id); err != nil {
		return fmt.Errorf("auth_provider: delete: %w", err)
	}
	return nil
}

func (s *authProviderService) Test(ctx context.Context, id string) (string, error) {
	p, err := s.repo.GetByID(ctx, id)
	if err != nil {
		return "", response.NewApiError(response.ErrCodeNotFound, "认证提供商不存在")
	}

	config := s.decryptConfig(p.Type, s.parseConfig(p.Config))

	switch p.Type {
	case "email":
		return s.testEmail(config)
	case "sms":
		return s.testSMS(ctx, config)
	case "oauth":
		return "OAuth 测试: 请尝试在前端登录页点击对应按钮", nil
	}
	return "未知类型", nil
}

func (s *authProviderService) GetDecryptedConfig(ctx context.Context, id string) (map[string]interface{}, error) {
	p, err := s.repo.GetByID(ctx, id)
	if err != nil {
		return nil, err
	}
	return s.decryptConfig(p.Type, s.parseConfig(p.Config)), nil
}

// ============================================================================
// 内部方法
// ============================================================================

func (s *authProviderService) toDTO(p *models.AuthProvider) *AuthProviderDTO {
	config := s.parseConfig(p.Config)
	hasSecret := s.hasSecret(p.Type, config)
	// 脱敏: 清除敏感字段值
	for _, field := range s.sensitiveFieldsFor(p.Type) {
		delete(config, field)
	}
	return &AuthProviderDTO{
		ID:        p.ID,
		Type:      p.Type,
		Name:      p.Name,
		Enabled:   p.Enabled,
		Config:    config,
		HasSecret: hasSecret,
		SortOrder: p.SortOrder,
	}
}

func (s *authProviderService) encryptConfig(typ string, config map[string]interface{}) (map[string]interface{}, error) {
	if s.masterKey == "" {
		return config, nil // 无 masterKey 不加密
	}
	key := []byte(s.masterKey)
	for _, field := range s.sensitiveFieldsFor(typ) {
		if val, ok := config[field]; ok {
			if str, ok := val.(string); ok && str != "" {
				// 安全修复:加密失败直接返回错误,不再静默落库明文
				enc, err := crypto.EncryptString(key, str)
				if err != nil {
					return nil, fmt.Errorf("auth_provider: encrypt field %s: %w", field, err)
				}
				config[field] = enc
			}
		}
	}
	return config, nil
}

func (s *authProviderService) decryptConfig(typ string, config map[string]interface{}) map[string]interface{} {
	if s.masterKey == "" {
		return config
	}
	key := []byte(s.masterKey)
	for _, field := range s.sensitiveFieldsFor(typ) {
		if val, ok := config[field]; ok {
			if str, ok := val.(string); ok && str != "" {
				if dec, err := crypto.DecryptString(key, str); err == nil {
					config[field] = dec
				}
			}
		}
	}
	return config
}

func (s *authProviderService) hasSecret(typ string, config map[string]interface{}) bool {
	for _, field := range s.sensitiveFieldsFor(typ) {
		if val, ok := config[field]; ok {
			if str, ok := val.(string); ok && str != "" {
				return true
			}
		}
	}
	return false
}

func (s *authProviderService) sensitiveFieldsFor(typ string) []string {
	return sensitiveFields[typ]
}

func (s *authProviderService) isSensitiveField(typ, field string) bool {
	for _, f := range s.sensitiveFieldsFor(typ) {
		if f == field {
			return true
		}
	}
	return false
}

func (s *authProviderService) parseConfig(raw datatypes.JSON) map[string]interface{} {
	var m map[string]interface{}
	if err := json.Unmarshal(raw, &m); err != nil {
		return map[string]interface{}{}
	}
	return m
}

func (s *authProviderService) testEmail(config map[string]interface{}) (string, error) {
	host, _ := config["smtpHost"].(string)
	if host == "" {
		host, _ = config["smtp_host"].(string)
	}
	port := toIntDefault(config["smtpPort"], 587)
	if port == 0 {
		port = toIntDefault(config["smtp_port"], 587)
	}
	user, _ := config["smtpUser"].(string)
	if user == "" {
		user, _ = config["smtp_user"].(string)
	}
	pass, _ := config["smtpPassword"].(string)
	if pass == "" {
		pass, _ = config["smtp_password"].(string)
	}
	from, _ := config["smtpFrom"].(string)
	if from == "" {
		from, _ = config["smtp_from"].(string)
	}

	addr := fmt.Sprintf("%s:%d", host, port)
	var auth smtp.Auth
	if user != "" && pass != "" {
		auth = smtp.PlainAuth("", user, pass, host)
	}

	msg := fmt.Sprintf("From: %s\r\nTo: %s\r\nSubject: SCloud 测试邮件\r\n\r\n这是一封来自 SCloud 的测试邮件。", from, from)
	if err := smtp.SendMail(addr, auth, from, []string{from}, []byte(msg)); err != nil {
		return "", response.NewApiError(response.ErrCodeStorageWriteFail, "邮件发送失败: "+err.Error())
	}
	return "测试邮件已发送至 " + from, nil
}

// testSMS 校验 SMS 认证提供商配置并给出连通性测试结论。
//
// 安全说明(SSRF / 凭据外发修复):
//   - 原实现把 `apiUrl` 作为可配置项直接发起 HTTP POST,并把 accessKey/secretKey
//     放进请求体,构成 SSRF + 凭据外发;且各厂商真实签名算法从未实现,
//     所谓"连通性测试"只会发送一个无法通过校验的伪造请求(把密钥交给任意主机)。
//   - 现仅接受明确支持的厂商(aliyun / tencent / huawei),不发起任何外部 HTTP
//     请求,直接返回"暂不支持连通性测试"的明确错误;未知厂商一律拒绝。
func (s *authProviderService) testSMS(_ context.Context, config map[string]interface{}) (string, error) {
	provider, _ := config["provider"].(string)
	if provider == "" {
		provider = "aliyun" // 默认阿里云
	}

	switch provider {
	case "aliyun", "tencent", "huawei":
		// 明确支持的厂商:当前版本尚未实现各厂商的签名算法,
		// 为避免向配置可控的地址发送密钥,这里不发起任何 HTTP 请求。
		return "", response.NewApiError(response.ErrCodeParamInvalid,
			fmt.Sprintf("暂不支持对 %s 的短信连通性测试,请保存配置后在登录流程中验证", provider))
	default:
		return "", response.NewApiError(response.ErrCodeParamInvalid,
			fmt.Sprintf("不支持的 SMS 服务商: %s(仅支持 aliyun/tencent/huawei)", provider))
	}
}

// ============================================================================
// 辅助函数
// ============================================================================

func mustJSON(v interface{}) []byte {
	b, _ := json.Marshal(v)
	return b
}

func toInt(v interface{}) (int, error) {
	switch n := v.(type) {
	case float64:
		return int(n), nil
	case int:
		return n, nil
	case string:
		return strconv.Atoi(n)
	}
	return 0, fmt.Errorf("cannot convert %T to int", v)
}

func toIntDefault(v interface{}, def int) int {
	n, err := toInt(v)
	if err != nil {
		return def
	}
	return n
}
