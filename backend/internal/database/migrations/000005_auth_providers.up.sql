-- 认证提供商配置表
CREATE TABLE IF NOT EXISTS sc_auth_providers (
    id          VARCHAR(32) PRIMARY KEY,
    type        VARCHAR(16) NOT NULL,           -- email | sms | oauth
    name        VARCHAR(64) NOT NULL,
    enabled     BOOLEAN DEFAULT FALSE,
    config      TEXT NOT NULL,                   -- JSON, 敏感字段 AES-GCM 加密
    sort_order  INTEGER DEFAULT 0,
    created_at  TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at  TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_auth_providers_type ON sc_auth_providers(type);
CREATE INDEX IF NOT EXISTS idx_auth_providers_enabled ON sc_auth_providers(enabled);
