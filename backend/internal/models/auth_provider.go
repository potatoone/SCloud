package models

import (
	"time"

	"gorm.io/datatypes"
)

// AuthProvider 对应 sc_auth_providers 表，存储认证提供商配置。
//
// 类型：
//   - email: SMTP 邮件发送
//   - sms:   短信验证码
//   - oauth: 第三方 OAuth/OIDC 登录
//
// Config 为 JSON 字段，按 type 有不同结构：
//
//	email:  { smtp_host, smtp_port, smtp_user, smtp_password_enc, smtp_from, smtp_tls, smtp_ssl, sender_name }
//	sms:    { provider, access_key, secret_key_enc, sign_name, template_code }
//	oauth:  { client_id, client_secret_enc, redirect_uri, auth_url, token_url, user_info_url, scopes[], map_field }
//
// 敏感字段（*_enc）使用 AES-GCM 加密后以 Base64 存储。
type AuthProvider struct {
	ID        string         `gorm:"column:id;size:32;primaryKey"`
	Type      string         `gorm:"column:type;size:16;not null"` // email | sms | oauth
	Name      string         `gorm:"column:name;size:64;not null"`
	Enabled   bool           `gorm:"column:enabled;default:false"`
	Config    datatypes.JSON `gorm:"column:config;type:jsonb;not null"`
	SortOrder int            `gorm:"column:sort_order;default:0"`
	CreatedAt time.Time      `gorm:"column:created_at;autoCreateTime"`
	UpdatedAt time.Time      `gorm:"column:updated_at;autoUpdateTime"`
}

// TableName 指定表名为 sc_auth_providers。
func (AuthProvider) TableName() string {
	return "sc_auth_providers"
}
